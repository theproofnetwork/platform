//! One job: its inputs, its steps, its report.
use crate::api::{Api, Beat, NotTaken, Refused, ToUpload};
use crate::cache::Cache;
use crate::contract::{
    AGAIN, Archive, CheckVerdict, Digest, End, Input, Lease, Limit, MadeOutput, Output, Report, Step, StepReport,
};
use crate::files::{self, Taken};
use crate::images::Images;
use crate::outdir::{self, OutDir};
use crate::sandbox::{Run, Sandbox};
use crate::trees;
use anyhow::{Context, Result};
use std::cell::Cell;
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::panic::AssertUnwindSafe;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

/// Inputs and outputs, by reference; what steps write; their logs.
const FILES: &str = "files";
const OUT: &str = "out";
const LOGS: &str = "logs";
/// Directories, as they are stored.
const PACKED: &str = "packed";

const MAX_LOG_BYTES: u64 = 5_000_000;
/// How long before its quota is used up a step with an archive is told to save it:
/// this, and what packing and storing it may take. Nobody looks any earlier than `LOOK_WITHIN`.
const SAVE_TIME: Duration = Duration::from_secs(90);
const SAVE_BYTES_PER_SECOND: u64 = 30_000_000;
const LOOK_WITHIN: Duration = Duration::from_secs(3600);
/// With pauses of 1 to 30 seconds, about three minutes.
const REPORT_TRIES: u32 = 10;
/// How long a report is tried after the paid time, in heartbeats: 15 minutes.
const REPORT_LATE_BEATS: u32 = 15;
const MAX_JSON_BYTES: u64 = crate::contract::MAX_JSON_BYTES;
const MAX_VERDICT_BYTES: u64 = 64 * 1024;

pub struct Runner<'a> {
    pub api: &'a Api,
    pub images: &'a Images<'a>,
    pub sandbox: &'a dyn Sandbox,
    /// Of directories that steps read.
    pub cache: &'a Cache,
    pub work: &'a Path,
    pub heartbeat: Duration,
}

/// Until when the job is paid. The job is killed at that moment, whether or not the Worker can be reached.
struct Paid {
    until: Mutex<Instant>,
    /// Until when the account could pay, as things are.
    affordable: Mutex<Option<Instant>>,
    lost: AtomicBool,
    done: AtomicBool,
}

impl Paid {
    /// Whether the account can pay only this long from now.
    fn ends_within(&self, time: Duration) -> bool {
        let affordable = *self.affordable.lock().unwrap_or_else(|e| e.into_inner());
        affordable.is_some_and(|end| end <= Instant::now() + time)
    }

    fn over(&self) -> bool {
        self.lost.load(Ordering::Relaxed) || Instant::now() >= *self.until.lock().unwrap_or_else(|e| e.into_inner())
    }
}

impl Runner<'_> {
    /// Runs a lease to its end. `asked` is when the lease was asked for: paid time counts from there.
    /// An error is this node's failure, which the Worker was told of if it could be.
    pub fn run(&self, lease: &Lease, asked: Instant) -> Result<()> {
        let dir = self.work.join("job");
        let paid = Paid {
            until: Mutex::new(asked + Duration::from_millis(lease.paid_for_ms)),
            affordable: Mutex::new(None),
            lost: AtomicBool::new(false),
            done: AtomicBool::new(false),
        };
        let ended = std::thread::scope(|s| {
            s.spawn(|| self.keep_paid(lease, &paid));
            // Anything that panics is a fault of this node, and must not end it.
            let ended = std::panic::catch_unwind(AssertUnwindSafe(|| {
                clear(&dir)?;
                // Folders of their own, so no name a verifier picks can meet one of ours.
                for folder in [FILES, OUT, LOGS, PACKED] {
                    fs::create_dir_all(dir.join(folder))?;
                }
                self.steps(lease, &dir, &paid, &|| paid.over())
            }))
            .unwrap_or_else(|_| Err(anyhow::anyhow!("a panic")));
            let ended = match ended {
                Err(e) if e.is::<trees::TooLarge>() => Ok(Some(no_room(lease))),
                ended => ended,
            };
            let told = match ended {
                // Not a fault: there is no paid time left to report one in.
                Err(_) if paid.over() => Ok(()),
                Ok(Some(steps)) => match self.tell(lease, &dir, steps, &paid) {
                    Err(e) if e.is::<NotTaken>() => self.give_up(lease, e),
                    told => told,
                },
                Ok(None) => Ok(()),
                Err(e) => self.give_up(lease, e),
            };
            paid.done.store(true, Ordering::Relaxed);
            told
        });
        ended.and(clear(&dir))
    }

    fn give_up(&self, lease: &Lease, why: anyhow::Error) -> Result<()> {
        if let Err(e) = self.api.failed(lease, &why) {
            eprintln!("telling of it: {e:#}");
        }
        Err(why)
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
                Ok(Beat::PaidFor(d, affordable)) => {
                    *paid.until.lock().unwrap_or_else(|e| e.into_inner()) = asked + d;
                    *paid.affordable.lock().unwrap_or_else(|e| e.into_inner()) =
                        affordable.and_then(|a| asked.checked_add(a));
                }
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
    fn steps(
        &self,
        lease: &Lease,
        dir: &Path,
        paid: &Paid,
        stop: &dyn Fn() -> bool,
    ) -> Result<Option<Vec<StepReport>>> {
        lease.check()?;
        // When nothing is missing, nothing is needed either: no inputs, and no room in the cache.
        if let Some(reports) = lease.steps.iter().map(complete).collect() {
            return Ok(Some(reports));
        }
        let job_json = dir.join("job.json");
        fs::write(&job_json, serde_json::to_vec(&lease.params)?)?;
        let mut took = Took::new();
        let mut have: BTreeMap<String, PathBuf> = BTreeMap::new();
        let trees = lease.inputs.values().filter_map(|i| match i {
            Input::Stored { sha256, tree: true, .. } => Some(sha256.as_str()),
            _ => None,
        });
        // For what it writes (`outdir.rs`), for its inputs in the cache and as given to it, for what is
        // taken of what it writes, for that packed, and for its logs.
        let room = ((lease.resources.disk_mb * 33 / 8 + 64) << 20) + lease.steps.len() as u64 * MAX_LOG_BYTES;
        let images: Vec<&str> = lease
            .steps
            .iter()
            .filter_map(|s| crate::images::digest_of(&s.image).ok())
            .collect();
        self.cache
            .make_room(room, &trees.collect::<BTreeSet<_>>(), self.images.unused(&images))?;
        let mut cached = 0;
        took.mark("room");
        for (reference, input) in &lease.inputs {
            let path = dir.join(FILES).join(reference);
            match input {
                Input::Value { value } => fs::write(&path, serde_json::to_vec(value)?)?,
                Input::Stored {
                    url,
                    sha256,
                    tree: false,
                } => self.api.download(url, sha256, &path, stop)?,
                Input::Stored {
                    url,
                    sha256,
                    tree: true,
                } => {
                    // All of them together fit what the job pays for.
                    let used = cached + files::usage(&dir.join(FILES), u64::MAX);
                    let left = (lease.resources.disk_mb << 20).saturating_sub(used);
                    let (path, bytes) = self.cache.get(self.api, url, sha256, left, stop)?;
                    cached += bytes;
                    have.insert(reference.clone(), path);
                    continue;
                }
            }
            have.insert(reference.clone(), path);
        }
        took.mark("inputs");
        let mut reports = Vec::new();
        // Whether a step ran in this lease: what it used is paid for, whatever comes after.
        let mut ran = false;
        for step in &lease.steps {
            if !step.inputs.iter().all(|i| have.contains_key(&i.from)) {
                continue;
            }
            if stop() {
                return Ok(None);
            }
            let growing = step.outputs.iter().find(|o| o.grows);
            if let Some(report) = complete(step) {
                reports.push(report);
                continue;
            }
            let out = dir.join(OUT).join(&step.name);
            let held = OutDir::create(&out, lease.resources.disk_mb).map_err(|e| after_a_step(ran, e))?;
            let out = held.path.clone();
            let added = match growing {
                Some(output) => Some(self.archive(lease, step, output, dir, &held, stop)?),
                None => None,
            };
            took.mark("out");
            let mut inputs: Vec<_> = step
                .inputs
                .iter()
                .map(|i| (i.r#as.clone(), have[&i.from].clone()))
                .collect();
            // What an archive depends on is in its key. Of a fan-out, the job isn't.
            if growing.is_none() || step.item.is_none() {
                inputs.push(("job.json".into(), job_json.clone()));
            }
            if let Some(item) = &step.item {
                let path = dir.join(format!("item-{}.json", step.name));
                fs::write(&path, serde_json::to_vec(item)?)?;
                inputs.push(("item.json".into(), path));
            }
            let run = Run {
                name: step.name.clone(),
                rootfs: self
                    .rootfs(lease, &step.image, stop)
                    .map_err(|e| after_a_step(ran, e))?,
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
            took.mark("image");
            // Packing and storing an archive takes its time, which must still be paid.
            let asked = Cell::new(false);
            let next_look = Cell::new(Instant::now());
            let save = || {
                if growing.is_none()
                    || asked.get()
                    || Instant::now() < next_look.get()
                    || !paid.ends_within(LOOK_WITHIN)
                {
                    return asked.get();
                }
                next_look.set(Instant::now() + Duration::from_secs(10).min(self.heartbeat));
                let kept = growing.map(|o| dir.join(FILES).join(format!("{}.{}", step.name, o.name)));
                let bytes = files::usage(&out, u64::MAX) + kept.map_or(0, |k| files::usage(&k, u64::MAX));
                asked.set(paid.ends_within(SAVE_TIME + Duration::from_secs(bytes / SAVE_BYTES_PER_SECOND)));
                asked.get()
            };
            ran = true;
            let started = Instant::now();
            let Some(mut end) = self.sandbox.run_saving(&run, stop, &save) else {
                return Ok(None);
            };
            let ms = Some(started.elapsed().as_millis() as u64);
            took.mark("run");
            let mut outputs = Vec::new();
            let mut verdict = None;
            // With an archive, a step may stop half way and have it kept.
            let again = growing.is_some() && end == (End::Exited { code: AGAIN });
            if again || end == (End::Exited { code: 0 }) {
                for output in &step.outputs {
                    let reference = format!("{}.{}", step.name, output.name);
                    let to = dir.join(FILES).join(&reference);
                    // What steps made and read fits what the job pays for. The node keeps no room for more.
                    let others = files::usage(&dir.join(FILES), u64::MAX).saturating_sub(files::usage(&to, u64::MAX));
                    let room = (lease.resources.disk_mb << 20).saturating_sub(others);
                    let max_bytes = output.max_bytes.min(room);
                    let too_large = End::Limit {
                        limit: if room < output.max_bytes {
                            Limit::Disk
                        } else {
                            Limit::Output
                        },
                    };
                    if output.tree || output.grows {
                        match made_tree(
                            step,
                            output,
                            max_bytes,
                            &added.clone().unwrap_or_else(|| out.join(&output.name)),
                            &to,
                            &dir.join(PACKED).join(&reference),
                            stop,
                        )? {
                            Made::Missing => {}
                            Made::TooLarge => end = too_large,
                            Made::Ok(made) => {
                                have.insert(reference, to);
                                outputs.push(made);
                            }
                        }
                        continue;
                    }
                    match files::take(&out.join(&output.name), &to, max_bytes, stop)? {
                        Taken::Missing => {}
                        Taken::Refused => end = too_large,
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
                                has: None,
                            });
                        }
                    }
                }
                if step.check {
                    verdict = files::read_small(&out.join("verdict.json"), MAX_VERDICT_BYTES)
                        .and_then(|b| CheckVerdict::parse(&b));
                }
            }
            if end != (End::Exited { code: 0 }) && !(again && end == (End::Exited { code: AGAIN })) {
                // Nothing of a step that didn't end well is used.
                for o in outputs.drain(..) {
                    have.remove(&format!("{}.{}", step.name, o.name));
                }
                verdict = None;
            }
            if end != (End::Exited { code: 0 }) {
                // What was only saved isn't for the steps after it.
                for o in &outputs {
                    have.remove(&format!("{}.{}", step.name, o.name));
                }
                // However it ended: it was told to.
                if asked.get() {
                    end = End::Limit { limit: Limit::Quota };
                }
            }
            drop(held);
            took.mark("outputs");
            reports.push(StepReport {
                step: step.name.clone(),
                end,
                outputs,
                verdict,
                log: None,
                ms,
                took: Some(std::mem::take(&mut took.line)),
            });
        }
        Ok(Some(reports))
    }

    fn rootfs(&self, lease: &Lease, image: &str, stop: &dyn Fn() -> bool) -> Result<PathBuf> {
        let copy = lease.images.get(crate::images::digest_of(image)?);
        self.images
            .rootfs(image, copy.map(|c| (c, self.api)), stop)
            .map_err(crate::cache::no_room_if_full)
    }

    /// A packed directory, unpacked.
    fn tree(
        &self,
        lease: &Lease,
        url: &str,
        sha256: &str,
        dir: &Path,
        to: &Path,
        stop: &dyn Fn() -> bool,
    ) -> Result<()> {
        // All of them together fit what the job pays for.
        let max_bytes = (lease.resources.disk_mb << 20).saturating_sub(files::usage(&dir.join(FILES), u64::MAX));
        let packed = dir.join("download");
        self.api.download(url, sha256, &packed, stop)?;
        trees::unpack(&packed, to, max_bytes, stop)?;
        Ok(fs::remove_file(packed)?)
    }

    /// Puts the archive as it is where the step finds and extends it. The step works on a copy.
    fn archive(
        &self,
        lease: &Lease,
        step: &Step,
        output: &Output,
        dir: &Path,
        out: &OutDir,
        stop: &dyn Fn() -> bool,
    ) -> Result<PathBuf> {
        let base = dir.join(FILES).join(format!("{}.{}", step.name, output.name));
        match &step.archive {
            Some(a) => self.tree(lease, &a.url, &a.sha256, dir, &base, stop)?,
            None => fs::create_dir(&base)?,
        }
        out.grow(&output.name, &base)
    }

    /// Uploads logs and kept outputs, and reports, trying a few times while the lease is paid, and longer when it
    /// isn't: then the Worker couldn't be reached.
    fn tell(&self, lease: &Lease, dir: &Path, mut steps: Vec<StepReport>, paid: &Paid) -> Result<()> {
        let mut files = Vec::new();
        for step in &mut steps {
            for made in &step.outputs {
                let name = format!("{}.{}", step.step, made.name);
                let unchanged = lease
                    .steps
                    .iter()
                    .any(|s| s.name == step.step && s.archive.as_ref().is_some_and(|a| a.sha256 == made.sha256));
                if lease.keep.contains(&name) && !unchanged {
                    let digest = Digest {
                        sha256: made.sha256.clone(),
                        bytes: made.bytes,
                    };
                    files.push(ToUpload {
                        is_log: false,
                        path: stored_at(dir, &name),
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
        let mut report = Report { steps };
        let mut cut = false;
        let mut pause = Duration::from_secs(1).min(self.heartbeat);
        let mut left = REPORT_TRIES;
        let mut give_up = None;
        let lost = || paid.lost.load(Ordering::Relaxed);
        loop {
            let told = (|| {
                if !files.is_empty() {
                    let stop = || lost() || give_up.is_some_and(|at| Instant::now() >= at);
                    self.api.upload(lease, &files, &stop).context("uploads")?;
                }
                self.api.report(lease, &report)
            })();
            let Err(e) = told else { return Ok(()) };
            if lost() || give_up.is_some_and(|at| Instant::now() >= at) {
                return Err(e);
            }
            eprintln!("report: {e:#}");
            if e.is::<NotTaken>() {
                return Err(e);
            }
            if e.is::<Refused>() && !cut {
                // What the steps made can't be told: their fault, like too large an output.
                cut = true;
                files.clear();
                for step in &mut report.steps {
                    *step = unusable(step);
                }
                continue;
            }
            left = left.saturating_sub(1);
            if paid.over() {
                // Nobody pays any more, and the work is done: kept until the Worker can be reached again.
                give_up
                    .get_or_insert(Instant::now() + (self.heartbeat * REPORT_LATE_BEATS).max(Duration::from_secs(3)));
            } else if left == 0 {
                // Trying on would only spend the account's money: from here it isn't paid on.
                paid.done.store(true, Ordering::Relaxed);
            }
            std::thread::sleep(pause);
            pause = (pause * 2).min(Duration::from_secs(30));
        }
    }
}

/// Without anything the step made. How it ended stays, if that wasn't its own doing.
fn unusable(step: &StepReport) -> StepReport {
    let end = match &step.end {
        end @ (End::SandboxError { .. } | End::Limit { limit: Limit::Quota }) => end.clone(),
        _ => End::Limit { limit: Limit::Output },
    };
    StepReport {
        step: step.step.clone(),
        end,
        outputs: Vec::new(),
        verdict: None,
        log: None,
        ms: step.ms,
        took: step.took.clone(),
    }
}

/// Removes what a job left.
fn clear(dir: &Path) -> Result<()> {
    if !dir.exists() {
        return Ok(());
    }
    outdir::sweep(dir);
    Ok(fs::remove_dir_all(dir)?)
}

/// What the node spent its time on around a step: the account pays for that too.
struct Took {
    last: Instant,
    line: String,
}

impl Took {
    fn new() -> Self {
        Self {
            last: Instant::now(),
            line: String::new(),
        }
    }

    fn mark(&mut self, what: &str) {
        self.line += &format!(" {what} {:.1}s", self.last.elapsed().as_secs_f32());
        self.last = Instant::now();
    }
}

enum Made {
    Missing,
    TooLarge,
    Ok(MadeOutput),
}

/// Takes a directory a step wrote: whole, or what is new in an archive.
fn made_tree(
    step: &Step,
    output: &Output,
    max_bytes: u64,
    from: &Path,
    to: &Path,
    packed: &Path,
    stop: &dyn Fn() -> bool,
) -> Result<Made> {
    if !fs::symlink_metadata(from).is_ok_and(|m| m.is_dir()) {
        return Ok(Made::Missing);
    }
    readable(from);
    if !output.grows {
        fs::create_dir(to)?;
    }
    let Some(added) = trees::add(from, to, max_bytes, stop)? else {
        return Ok(Made::TooLarge);
    };
    let has = output
        .grows
        .then(|| wants(step).into_iter().filter(|w| trees::has(to, w)).collect());
    let digest = match &step.archive {
        Some(a) if added == 0 => Digest {
            sha256: a.sha256.clone(),
            bytes: a.bytes,
        },
        _ => trees::pack(to, packed, stop)?,
    };
    if digest.bytes > output.max_bytes {
        return Ok(Made::TooLarge);
    }
    Ok(Made::Ok(MadeOutput {
        name: output.name.clone(),
        sha256: digest.sha256,
        bytes: digest.bytes,
        value: None,
        has,
    }))
}

/// The files an item says its archive should have.
fn wants(step: &Step) -> Vec<String> {
    let item = step.item.as_ref();
    let list = item.and_then(|i| i.get("wants")).and_then(|w| w.as_array());
    list.into_iter()
        .flatten()
        .filter_map(|w| Some(w.as_str()?.to_owned()))
        .collect()
}

/// The reports when the inputs don't fit: of the steps that had all of theirs.
fn no_room(lease: &Lease) -> Vec<StepReport> {
    let has_all = |s: &&Step| s.inputs.iter().all(|i| lease.inputs.contains_key(&i.from));
    let report = |s: &Step| StepReport {
        step: s.name.clone(),
        end: End::Limit { limit: Limit::Disk },
        outputs: Vec::new(),
        verdict: None,
        log: None,
        ms: None,
        took: None,
    };
    lease.steps.iter().filter(has_all).map(report).collect()
}

/// The report of a step whose archive has everything.
fn complete(step: &Step) -> Option<StepReport> {
    let output = step.outputs.iter().find(|o| o.grows)?;
    let archive = step.archive.as_ref().filter(|a| a.complete)?;
    Some(unchanged(step, output, archive))
}

fn unchanged(step: &Step, output: &Output, archive: &Archive) -> StepReport {
    StepReport {
        step: step.name.clone(),
        end: End::Exited { code: 0 },
        outputs: vec![MadeOutput {
            name: output.name.clone(),
            sha256: archive.sha256.clone(),
            bytes: archive.bytes,
            value: None,
            has: Some(wants(step)),
        }],
        verdict: None,
        log: None,
        ms: None,
        took: None,
    }
}

fn stored_at(dir: &Path, reference: &str) -> PathBuf {
    let packed = dir.join(PACKED).join(reference);
    if packed.exists() {
        packed
    } else {
        dir.join(FILES).join(reference)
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
fn readable(dir: &Path) {
    let _ = std::process::Command::new("chmod")
        .args(["-R", "u+rwX"])
        .arg(dir)
        .status();
}

/// `NoRoom` makes a lease free (`/failed`), so only before any of its steps ran. After that it is
/// an ordinary failure of the node, which pays for what ran.
fn after_a_step(ran: bool, e: anyhow::Error) -> anyhow::Error {
    if ran && e.is::<crate::cache::NoRoom>() {
        anyhow::anyhow!("after a step: {e:#}")
    } else {
        e
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn no_room_after_a_step_is_an_ordinary_failure() {
        let no_room = || anyhow::Error::new(crate::cache::NoRoom("0 bytes free".into())).context("an image");
        assert!(after_a_step(false, no_room()).is::<crate::cache::NoRoom>());
        let later = after_a_step(true, no_room());
        assert!(!later.is::<crate::cache::NoRoom>() && later.to_string().contains("no room"));
    }
}
