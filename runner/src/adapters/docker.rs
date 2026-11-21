//! A machine provider on the local Docker daemon, for development and tests.
//!
//! Isolation is `None`: containers share the host kernel and `prepare` isn't
//! limited to git hosts. It may only run trusted test verifiers; real
//! submissions need a VM adapter (AWS).

use std::collections::{BTreeMap, HashMap};
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::io::AsyncReadExt;
use tokio::process::Command;

use crate::contract::PinnedImage;
use crate::docker_commands::{DockerRunOptions, StepDirs, docker_run_args};
use crate::machines::{
    InfrastructureError, Isolation, Machine, MachineProvider, Step, StepOutput, StepResult,
};

/// Logs larger than this are cut, so a chatty verifier can't fill memory.
const MAX_LOG_BYTES: usize = 1_000_000;

#[derive(Clone)]
pub struct DockerProvider {
    root: PathBuf,
    docker: String,
    cents_per_hour: u64,
    memory_gb: Option<u32>,
    machines: Arc<Mutex<HashMap<String, tempfile::TempDir>>>,
}

impl DockerProvider {
    /// Machine folders go below `root` (e.g. the OS temp folder).
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self {
            root: root.into(),
            docker: "docker".into(),
            cents_per_hour: 0,
            memory_gb: None,
            machines: Arc::default(),
        }
    }

    /// A lower memory limit, for tests only.
    pub fn with_memory_gb(mut self, gb: u32) -> Self {
        self.memory_gb = Some(gb);
        self
    }
}

impl MachineProvider for DockerProvider {
    type Machine = DockerMachine;

    fn name(&self) -> &str {
        "docker-local"
    }

    fn isolation(&self) -> Isolation {
        Isolation::None
    }

    async fn create(&self) -> Result<DockerMachine, InfrastructureError> {
        let infra = |e: std::io::Error| {
            InfrastructureError(format!("could not prepare a local machine folder: {e}"))
        };
        let dir = tempfile::Builder::new()
            .prefix("pxr-")
            .tempdir_in(&self.root)
            .map_err(infra)?;
        for sub in ["in", "work", "out", "out/logs"] {
            std::fs::create_dir_all(dir.path().join(sub)).map_err(infra)?;
        }
        let meta = std::fs::metadata(dir.path()).map_err(infra)?;
        let id = dir
            .path()
            .file_name()
            .expect("temp dirs have names")
            .to_string_lossy()
            .into_owned();
        let machine = DockerMachine {
            id: id.clone(),
            dir: dir.path().to_owned(),
            docker: self.docker.clone(),
            user: format!("{}:{}", meta.uid(), meta.gid()),
            memory_gb: self.memory_gb,
            runner_logs: BTreeMap::new(),
        };
        self.machines.lock().unwrap().insert(id, dir);
        Ok(machine)
    }

    async fn destroy(&self, machine_id: &str) -> Result<(), InfrastructureError> {
        let dir = self.machines.lock().unwrap().remove(machine_id);
        for step in [Step::Prepare, Step::Check] {
            let _ = run(
                &self.docker,
                &["rm", "-f", &format!("{machine_id}-{}", step.as_str())],
                None,
            )
            .await;
        }
        if let Some(dir) = dir {
            dir.close()
                .map_err(|e| InfrastructureError(format!("could not remove {machine_id}: {e}")))?;
        }
        Ok(())
    }

    async fn list_machines(&self) -> Result<Vec<String>, InfrastructureError> {
        let mut ids: Vec<String> = self.machines.lock().unwrap().keys().cloned().collect();
        ids.sort();
        Ok(ids)
    }

    fn max_cost_cents(&self, time_limit: Duration) -> u64 {
        (u128::from(self.cents_per_hour) * time_limit.as_millis()).div_ceil(3_600_000) as u64
    }

    fn cost_cents(&self, duration: Duration) -> u64 {
        self.max_cost_cents(duration)
    }
}

pub struct DockerMachine {
    id: String,
    dir: PathBuf,
    docker: String,
    user: String,
    memory_gb: Option<u32>,
    runner_logs: BTreeMap<String, String>,
}

impl Machine for DockerMachine {
    fn id(&self) -> &str {
        &self.id
    }

    async fn run_step(
        &mut self,
        step: Step,
        image: &PinnedImage,
        job_json: &str,
        timeout: Duration,
    ) -> Result<StepResult, InfrastructureError> {
        if step == Step::Prepare {
            tokio::fs::write(self.dir.join("in/job.json"), job_json)
                .await
                .map_err(|e| InfrastructureError(format!("could not write job.json: {e}")))?;
        }
        let name = format!("{}-{}", self.id, step.as_str());
        let (in_dir, work_dir, out_dir) = (
            path(&self.dir, "in"),
            path(&self.dir, "work"),
            path(&self.dir, "out"),
        );
        let dirs = StepDirs {
            in_dir: &in_dir,
            work_dir: &work_dir,
            out_dir: &out_dir,
        };
        let options = DockerRunOptions {
            container_name: Some(&name),
            user: Some(&self.user),
            memory_gb: self.memory_gb,
            vcpus: None,
            remove: false,
            // Shares the host kernel: never weaken the container here (see JAIL_PERMISSIONS).
            jail_permissions: false,
        };
        let args = docker_run_args(step, image.as_str(), &dirs, &options);

        let result = run(
            &self.docker,
            &args.iter().map(String::as_str).collect::<Vec<_>>(),
            Some(timeout),
        )
        .await;
        if result.timed_out {
            let _ = run(&self.docker, &["kill", &name], None).await;
        }
        self.runner_logs.insert(
            format!("runner/{}.log", step.as_str()),
            result.output.clone(),
        );
        if let Some(error) = result.spawn_error {
            return Err(InfrastructureError(format!(
                "could not start docker: {error}"
            )));
        }
        let inspect = run(
            &self.docker,
            &["inspect", "--format", "{{.State.OOMKilled}}", &name],
            None,
        )
        .await;
        let _ = run(&self.docker, &["rm", "-f", &name], None).await;
        // Exit code 125 means Docker itself couldn't run the container: our problem, not the verifier's.
        if result.exit_code == Some(125) && !result.timed_out {
            return Err(InfrastructureError(format!(
                "docker could not run the {} container: {}",
                step.as_str(),
                cut(&result.output, 500)
            )));
        }
        Ok(StepResult {
            exit_code: result.exit_code,
            timed_out: result.timed_out,
            out_of_memory: inspect.output.trim() == "true",
        })
    }

    async fn read_output(&mut self) -> Result<StepOutput, InfrastructureError> {
        let out = self.dir.join("out");
        let read = |name: &str| {
            std::fs::read_to_string(out.join(name))
                .ok()
                .map(|s| cut(&s, MAX_LOG_BYTES))
        };
        let mut logs = self.runner_logs.clone();
        read_logs(&out.join("logs"), &out.join("logs"), &mut logs);
        Ok(StepOutput {
            sources_json: read("sources.json"),
            verdict_json: read("verdict.json"),
            logs,
        })
    }
}

fn path(dir: &Path, sub: &str) -> String {
    dir.join(sub).to_string_lossy().into_owned()
}

fn read_logs(root: &Path, dir: &Path, logs: &mut BTreeMap<String, String>) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        if kind.is_dir() {
            read_logs(root, &path, logs);
        } else if kind.is_file() {
            let mut buf = Vec::new();
            if let Ok(file) = std::fs::File::open(&path) {
                use std::io::Read;
                let _ = file.take(MAX_LOG_BYTES as u64).read_to_end(&mut buf);
            }
            let name = path
                .strip_prefix(root)
                .unwrap_or(&path)
                .to_string_lossy()
                .into_owned();
            logs.insert(name, String::from_utf8_lossy(&buf).into_owned());
        }
    }
}

fn cut(text: &str, max: usize) -> String {
    if text.len() <= max {
        return text.to_owned();
    }
    let mut end = max;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}\n[truncated]", &text[..end])
}

struct ProcessResult {
    exit_code: Option<i32>,
    output: String,
    timed_out: bool,
    spawn_error: Option<String>,
}

/// Runs a command without a shell, collecting stdout and stderr (capped).
async fn run(program: &str, args: &[&str], timeout: Option<Duration>) -> ProcessResult {
    let child = Command::new(program)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn();
    let mut child = match child {
        Ok(c) => c,
        Err(e) => {
            return ProcessResult {
                exit_code: None,
                output: String::new(),
                timed_out: false,
                spawn_error: Some(e.to_string()),
            };
        }
    };
    let mut stdout = child.stdout.take().expect("piped");
    let mut stderr = child.stderr.take().expect("piped");
    let collect = async {
        let (mut a, mut b) = (Vec::new(), Vec::new());
        let _ = tokio::join!(stdout.read_to_end(&mut a), stderr.read_to_end(&mut b));
        a.extend(b);
        a
    };
    let waited = async {
        let (output, status) = tokio::join!(collect, child.wait());
        (output, status)
    };
    match timeout {
        Some(limit) => match tokio::time::timeout(limit, waited).await {
            Ok((output, status)) => finish(output, status, false),
            Err(_) => ProcessResult {
                exit_code: None,
                output: String::new(),
                timed_out: true,
                spawn_error: None,
            },
        },
        None => {
            let (output, status) = waited.await;
            finish(output, status, false)
        }
    }
}

fn finish(
    output: Vec<u8>,
    status: std::io::Result<std::process::ExitStatus>,
    timed_out: bool,
) -> ProcessResult {
    let text = cut(&String::from_utf8_lossy(&output), MAX_LOG_BYTES);
    match status {
        Ok(s) => ProcessResult {
            exit_code: s.code(),
            output: text,
            timed_out,
            spawn_error: None,
        },
        Err(e) => ProcessResult {
            exit_code: None,
            output: text,
            timed_out,
            spawn_error: Some(e.to_string()),
        },
    }
}
