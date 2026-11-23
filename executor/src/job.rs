//! One job: its inputs, its steps, its report.
use crate::api::{Api, Beat, ToUpload};
use crate::contract::{CheckVerdict, Digest, End, Lease, Limit, MadeOutput, Report, StepReport};
use crate::files::{self, Taken};
use crate::images::Images;
use crate::sandbox::{Run, Sandbox};
use anyhow::{Context, Result};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

/// Inputs and outputs, by reference; what steps write; their logs.
const FILES: &str = "files";
const OUT: &str = "out";
const LOGS: &str = "logs";

const MAX_LOG_BYTES: u64 = 5_000_000;
/// With pauses of 1 to 30 seconds, about three minutes.
const REPORT_TRIES: u32 = 10;
const MAX_JSON_BYTES: u64 = 256_000;
const MAX_VERDICT_BYTES: u64 = 64 * 1024;

pub struct Runner<'a> {
    pub api: &'a Api,
    pub images: &'a Images,
    pub sandbox: &'a dyn Sandbox,
    pub work: &'a Path,
    pub heartbeat: Duration,
}

/// Until when the job is paid. The job is killed at that moment, whether or not the Worker can be reached.
struct Paid {
    until: Mutex<Instant>,
    lost: AtomicBool,
    done: AtomicBool,
}

impl Paid {
    fn over(&self) -> bool {
        self.lost.load(Ordering::Relaxed) || Instant::now() >= *self.until.lock().unwrap_or_else(|e| e.into_inner())
    }
}

impl Runner<'_> {
    /// Runs a lease to its end. `asked` is when the lease was asked for: paid time counts from there.
    pub fn run(&self, lease: &Lease, asked: Instant) -> Result<()> {
        let dir = self.work.join("job");
        if dir.exists() {
            fs::remove_dir_all(&dir)?;
        }
        // Folders of their own, so no name a verifier picks can meet one of ours.
        for folder in [FILES, OUT, LOGS] {
            fs::create_dir_all(dir.join(folder))?;
        }
        let paid = Paid {
            until: Mutex::new(asked + Duration::from_millis(lease.paid_for_ms)),
            lost: AtomicBool::new(false),
            done: AtomicBool::new(false),
        };
        let ended = std::thread::scope(|s| {
            s.spawn(|| self.keep_paid(lease, &paid));
            let ended = self.steps(lease, &dir, &|| paid.over());
            let told = match ended {
                Ok(Some(steps)) => self.tell(lease, &dir, steps, &paid),
                Ok(None) => Ok(()),
                Err(e) => {
                    eprintln!("job {} failed: {e:#}", lease.job_id);
                    self.api.failed(lease).map(|_| ())
                }
            };
            paid.done.store(true, Ordering::Relaxed);
            told
        });
        fs::remove_dir_all(&dir)?;
        ended
    }

    fn keep_paid(&self, lease: &Lease, paid: &Paid) {
        let mut next = Instant::now() + self.heartbeat;
        while !paid.done.load(Ordering::Relaxed) && !paid.over() {
            std::thread::sleep(Duration::from_millis(20));
            if Instant::now() < next {
                continue;
            }
            next = Instant::now() + self.heartbeat;
            let asked = Instant::now();
            match self.api.heartbeat(lease) {
                Ok(Beat::PaidFor(d)) => *paid.until.lock().unwrap_or_else(|e| e.into_inner()) = asked + d,
                Ok(Beat::Stop) => paid.lost.store(true, Ordering::Relaxed),
                // Runs on until the paid time ends; tries again sooner.
                Err(e) => {
                    eprintln!("heartbeat: {e:#}");
                    next = Instant::now() + self.heartbeat / 6;
                }
            }
        }
    }

    /// `None`: stopped. An error is the node's failure.
    fn steps(&self, lease: &Lease, dir: &Path, stop: &dyn Fn() -> bool) -> Result<Option<Vec<StepReport>>> {
        lease.check()?;
        let job_json = dir.join("job.json");
        fs::write(&job_json, serde_json::to_vec(&lease.params)?)?;
        let mut have: BTreeMap<String, PathBuf> = BTreeMap::new();
        for (reference, input) in &lease.inputs {
            let path = dir.join(FILES).join(reference);
            self.api.download(&input.url, &input.sha256, &path)?;
            have.insert(reference.clone(), path);
        }
        let mut reports = Vec::new();
        for step in &lease.steps {
            if !step.inputs.iter().all(|i| have.contains_key(i)) {
                continue;
            }
            if stop() {
                return Ok(None);
            }
            let out = dir.join(OUT).join(&step.name);
            fs::create_dir(&out)?;
            let mut inputs: Vec<_> = step.inputs.iter().map(|i| (i.clone(), have[i].clone())).collect();
            inputs.push(("job.json".into(), job_json.clone()));
            if let Some(item) = &step.item {
                let path = dir.join(format!("item-{}.json", step.name));
                fs::write(&path, serde_json::to_vec(item)?)?;
                inputs.push(("item.json".into(), path));
            }
            let run = Run {
                name: step.name.clone(),
                rootfs: self.images.rootfs(&step.image)?,
                command: step.command.clone(),
                inputs,
                out: out.clone(),
                log: log_path(dir, &step.name),
                max_log_bytes: MAX_LOG_BYTES,
                limits: step.limits,
                resources: lease.resources,
                network: Default::default(),
                hosts: None,
            };
            let Some(mut end) = self.sandbox.run(&run, stop) else {
                return Ok(None);
            };
            let mut outputs = Vec::new();
            let mut verdict = None;
            if end == (End::Exited { code: 0 }) {
                for output in &step.outputs {
                    let to = dir.join(FILES).join(format!("{}.{}", step.name, output.name));
                    match files::take(&out.join(&output.name), &to, output.max_bytes)? {
                        Taken::Missing => {}
                        Taken::Refused => end = End::Limit { limit: Limit::Output },
                        Taken::Ok { sha256, bytes } => {
                            let name = output.name.clone();
                            let value = output.json.then(|| read_json(&to)).flatten();
                            if output.json && value.is_none() {
                                // Not JSON: the step's fault, and nothing could use it.
                                end = End::Limit { limit: Limit::Output };
                                continue;
                            }
                            have.insert(format!("{}.{name}", step.name), to);
                            outputs.push(MadeOutput {
                                name,
                                sha256,
                                bytes,
                                value,
                            });
                        }
                    }
                }
                if step.check {
                    verdict = files::read_small(&out.join("verdict.json"), MAX_VERDICT_BYTES)
                        .and_then(|b| CheckVerdict::parse(&b));
                }
            }
            if end != (End::Exited { code: 0 }) {
                // Nothing of a step that didn't end well is used.
                for o in outputs.drain(..) {
                    have.remove(&format!("{}.{}", step.name, o.name));
                }
                verdict = None;
            }
            reports.push(StepReport {
                step: step.name.clone(),
                end,
                outputs,
                verdict,
                log: None,
            });
            remove_out(&out);
        }
        Ok(Some(reports))
    }

    /// Uploads logs and kept outputs, and reports, trying a few times while the lease is paid.
    fn tell(&self, lease: &Lease, dir: &Path, mut steps: Vec<StepReport>, paid: &Paid) -> Result<()> {
        let mut files = Vec::new();
        for step in &mut steps {
            for made in &step.outputs {
                let name = format!("{}.{}", step.step, made.name);
                if lease.keep.contains(&name) {
                    let digest = Digest {
                        sha256: made.sha256.clone(),
                        bytes: made.bytes,
                    };
                    files.push(ToUpload {
                        is_log: false,
                        path: dir.join(FILES).join(&name),
                        name,
                        digest,
                    });
                }
            }
            let path = log_path(dir, &step.step);
            let data = fs::read(&path).unwrap_or_default();
            if data.is_empty() {
                continue;
            }
            let digest = Digest {
                sha256: files::sha256_hex(&data),
                bytes: data.len() as u64,
            };
            step.log = Some(digest.clone());
            files.push(ToUpload {
                is_log: true,
                name: step.step.clone(),
                digest,
                path,
            });
        }
        let report = Report { steps };
        let mut pause = Duration::from_secs(1).min(self.heartbeat);
        for left in (0..REPORT_TRIES).rev() {
            let told = (|| {
                if !files.is_empty() {
                    self.api.upload(lease, &files).context("uploads")?;
                }
                self.api.report(lease, &report)
            })();
            match told {
                Ok(_) => return Ok(()),
                Err(e) if paid.over() => return Err(e),
                Err(e) if left == 0 => {
                    // Trying on would only spend the account's money.
                    self.api.failed(lease)?;
                    return Err(e);
                }
                Err(e) => {
                    eprintln!("report: {e:#}");
                    std::thread::sleep(pause);
                    pause = (pause * 2).min(Duration::from_secs(30));
                }
            }
        }
        Ok(())
    }
}

/// Small, and not nested so deep that others choke on it.
fn read_json(path: &Path) -> Option<serde_json::Value> {
    serde_json::from_slice(&files::read_small(path, MAX_JSON_BYTES)?).ok()
}

fn log_path(dir: &Path, step: &str) -> PathBuf {
    dir.join(LOGS).join(step)
}

/// A step's own files may have any mode.
fn remove_out(out: &Path) {
    let _ = std::process::Command::new("chmod")
        .args(["-R", "u+rwX"])
        .arg(out)
        .status();
    let _ = fs::remove_dir_all(out);
}
