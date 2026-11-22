//! A machine provider on the local Docker daemon, for development and tests.
//!
//! Isolation is `None`: containers share the host kernel. It may only run trusted
//! test verifiers; real submissions need a VM adapter (AWS). Release builds refuse
//! it (main.rs).

use std::collections::{BTreeMap, HashMap};
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::io::AsyncReadExt;
use tokio::process::Command;

use crate::contract::{PinnedImage, machine};
use crate::docker_commands::{
    ContainerState, DOCKER_TIMEOUT, DockerRunOptions, INSPECT_FORMAT, StepDirs, docker_run_args,
};
use crate::machines::{
    InfrastructureError, Isolation, Machine, MachineProvider, Step, StepOutput, StepResult,
    check_input_name,
};
use crate::output::{self, MAX_FILE_BYTES, MAX_LOG_FILE_BYTES, READ_TIMEOUT};

/// Every machine's folder and containers start with this, so a later process can
/// find what an earlier one left behind (pen-test Opus H3).
const PREFIX: &str = "pxr-";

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
            .prefix(PREFIX)
            .tempdir_in(&self.root)
            .map_err(infra)?;
        for sub in ["in", "work"] {
            std::fs::create_dir_all(dir.path().join(sub)).map_err(infra)?;
        }
        for step in [Step::Prepare, Step::Check] {
            std::fs::create_dir_all(dir.path().join(output::out_dir(step)).join("logs"))
                .map_err(infra)?;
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

    /// Works for machines of earlier processes too: they're found by name. The id is
    /// only forgotten once everything is gone (pen-test Opus L3).
    async fn destroy(&self, machine_id: &str) -> Result<(), InfrastructureError> {
        if !is_machine_id(machine_id) {
            return Err(InfrastructureError(format!(
                "not a machine id: {machine_id:?}"
            )));
        }
        for step in [Step::Prepare, Step::Check] {
            let name = format!("{machine_id}-{}", step.as_str());
            let removed = run(&self.docker, &["rm", "-f", &name], DOCKER_TIMEOUT).await;
            if removed.exit_code != Some(0) && !removed.output.contains("No such container") {
                return Err(InfrastructureError(format!(
                    "could not remove container {name}: {}",
                    output::truncate(&removed.output, 500)
                )));
            }
        }
        let dir = self.root.join(machine_id);
        if let Err(e) = std::fs::remove_dir_all(&dir)
            && e.kind() != std::io::ErrorKind::NotFound
        {
            return Err(InfrastructureError(format!(
                "could not remove {machine_id}: {e}"
            )));
        }
        if let Some(tmp) = self.machines.lock().unwrap().remove(machine_id) {
            // Already removed above; don't let the TempDir try again.
            let _ = tmp.keep();
        }
        Ok(())
    }

    /// Machine folders below `root` and containers by name, so machines of a crashed
    /// or restarted process are found too (pen-test Opus H3).
    async fn list_machines(&self) -> Result<Vec<String>, InfrastructureError> {
        let mut ids = std::collections::BTreeSet::new();
        if let Ok(entries) = std::fs::read_dir(&self.root) {
            for entry in entries.flatten() {
                let name = entry.file_name().to_string_lossy().into_owned();
                if is_machine_id(&name) && entry.file_type().is_ok_and(|t| t.is_dir()) {
                    ids.insert(name);
                }
            }
        }
        let listed = run(
            &self.docker,
            &[
                "ps",
                "-a",
                "--filter",
                &format!("name=^{PREFIX}"),
                "--format",
                "{{.Names}}",
            ],
            DOCKER_TIMEOUT,
        )
        .await;
        if listed.exit_code != Some(0) {
            return Err(InfrastructureError(format!(
                "could not list containers: {}",
                output::truncate(&listed.output, 500)
            )));
        }
        for name in listed.output.lines() {
            let id = name
                .strip_suffix("-prepare")
                .or_else(|| name.strip_suffix("-check"))
                .unwrap_or(name);
            if is_machine_id(id) {
                ids.insert(id.to_owned());
            }
        }
        Ok(ids.into_iter().collect())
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

    async fn put_input(&mut self, name: &str, content: &[u8]) -> Result<(), InfrastructureError> {
        check_input_name(name)?;
        tokio::fs::write(self.dir.join("in").join(name), content)
            .await
            .map_err(|e| InfrastructureError(format!("could not write {name}: {e}")))
    }

    /// Nothing to do: the image is local, and the steps run with `--network none`.
    async fn ready(&mut self, _image: &PinnedImage) -> Result<(), InfrastructureError> {
        Ok(())
    }

    async fn run_step(
        &mut self,
        step: Step,
        image: &PinnedImage,
        timeout: Duration,
    ) -> Result<StepResult, InfrastructureError> {
        let name = format!("{}-{}", self.id, step.as_str());
        let (in_dir, work_dir, out_dir) = (
            path(&self.dir, "in"),
            path(&self.dir, "work"),
            path(&self.dir, &output::out_dir(step)),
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
            // At most what this machine has: Docker refuses more (development only).
            vcpus: Some(host_vcpus()),
            remove: false,
            // Shares the host kernel: never weaken the container here (see JAIL_PERMISSIONS).
            jail_permissions: false,
        };
        let args = docker_run_args(step, image.as_str(), &dirs, &options);

        let result = run(
            &self.docker,
            &args.iter().map(String::as_str).collect::<Vec<_>>(),
            timeout,
        )
        .await;
        if result.timed_out {
            let _ = run(&self.docker, &["kill", &name], DOCKER_TIMEOUT).await;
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
            &["inspect", "--format", INSPECT_FORMAT, &name],
            DOCKER_TIMEOUT,
        )
        .await;
        let _ = run(&self.docker, &["rm", "-f", &name], DOCKER_TIMEOUT).await;
        let state = ContainerState::from_inspect(inspect.exit_code == Some(0), &inspect.output);
        // Docker's own failures (exit 125 before the container started) are ours; a
        // verifier that exits 125 itself is the verifier's (pen-test Opus M3).
        if state.docker_failed(result.exit_code, result.timed_out) {
            return Err(InfrastructureError(format!(
                "docker could not run the {} container: {}",
                step.as_str(),
                output::truncate(&result.output, 500)
            )));
        }
        Ok(StepResult {
            exit_code: result.exit_code,
            timed_out: result.timed_out,
            out_of_memory: state.oom_killed,
        })
    }

    async fn read_output(&mut self) -> Result<StepOutput, InfrastructureError> {
        let dir = self.dir.clone();
        let mut logs = self.runner_logs.clone();
        let read = tokio::task::spawn_blocking(move || {
            let out = |step| dir.join(output::out_dir(step));
            let (prepare_logs, check_logs) = (
                out(Step::Prepare).join("logs"),
                out(Step::Check).join("logs"),
            );
            // Both steps' logs share one set of limits, as on AWS.
            output::read_logs(
                &[(&prepare_logs, "prepare"), (&check_logs, "check")],
                &mut logs,
            );
            StepOutput {
                sources_json: output::read_regular(
                    &out(Step::Prepare).join("sources.json"),
                    MAX_FILE_BYTES,
                ),
                verdict_json: output::read_regular(
                    &out(Step::Check).join("verdict.json"),
                    MAX_FILE_BYTES,
                ),
                logs,
            }
        });
        match tokio::time::timeout(READ_TIMEOUT, read).await {
            Ok(Ok(output)) => Ok(output),
            Ok(Err(e)) => Err(InfrastructureError(format!(
                "reading the output failed: {e}"
            ))),
            Err(_) => Err(InfrastructureError("reading the output timed out".into())),
        }
    }
}

/// The fixed machine's vCPUs, or fewer when this machine has fewer cores.
fn host_vcpus() -> u32 {
    let host = std::thread::available_parallelism().map_or(1, |n| n.get());
    machine::VCPUS.min(u32::try_from(host).unwrap_or(u32::MAX))
}

fn is_machine_id(id: &str) -> bool {
    id.strip_prefix(PREFIX).is_some_and(|rest| {
        !rest.is_empty() && rest.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
    })
}

fn path(dir: &Path, sub: &str) -> String {
    dir.join(sub).to_string_lossy().into_owned()
}

struct ProcessResult {
    exit_code: Option<i32>,
    output: String,
    timed_out: bool,
    spawn_error: Option<String>,
}

/// Runs a command without a shell, collecting stdout and stderr (capped).
async fn run(program: &str, args: &[&str], timeout: Duration) -> ProcessResult {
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
    // Keep at most a log's worth of each stream and discard the rest, so a chatty
    // container can't fill the runner's memory, and never stops draining the pipes.
    let collect = async {
        let cap = MAX_LOG_FILE_BYTES;
        let (mut a, mut b) = (Vec::new(), Vec::new());
        let _ = tokio::join!(
            async {
                let _ = (&mut stdout).take(cap).read_to_end(&mut a).await;
                tokio::io::copy(&mut stdout, &mut tokio::io::sink()).await
            },
            async {
                let _ = (&mut stderr).take(cap).read_to_end(&mut b).await;
                tokio::io::copy(&mut stderr, &mut tokio::io::sink()).await
            },
        );
        a.extend(b);
        a
    };
    let waited = async {
        let (output, status) = tokio::join!(collect, child.wait());
        (output, status)
    };
    match tokio::time::timeout(timeout, waited).await {
        Ok((output, status)) => finish(output, status),
        Err(_) => ProcessResult {
            exit_code: None,
            output: String::new(),
            timed_out: true,
            spawn_error: None,
        },
    }
}

fn finish(output: Vec<u8>, status: std::io::Result<std::process::ExitStatus>) -> ProcessResult {
    // Each stream is capped already; the two together stay within twice that.
    let output = String::from_utf8_lossy(&output).into_owned();
    match status {
        Ok(s) => ProcessResult {
            exit_code: s.code(),
            output,
            timed_out: false,
            spawn_error: None,
        },
        Err(e) => ProcessResult {
            exit_code: None,
            output,
            timed_out: false,
            spawn_error: Some(e.to_string()),
        },
    }
}
