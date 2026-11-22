//! A machine provider on the local Docker daemon, for development and tests.
//!
//! Isolation is `None`: containers share the host kernel. It may only run trusted
//! test verifiers; real submissions need a VM adapter (AWS). Release builds refuse
//! it (main.rs).

use std::collections::BTreeMap;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::time::Duration;

use tokio::process::Command;

use crate::contract::{PinnedImage, machine};
use crate::docker_commands::{
    DOCKER_TIMEOUT, DockerHost, DockerRunOptions, StepDirs, StepRun, container_name,
    run_docker_step,
};
use crate::machines::{
    InfrastructureError, Input, Isolation, Machine, MachineProvider, OutFile, Step, StepResult,
};
use crate::output::{self, MACHINE_DIRS, MAX_FILE_BYTES, MAX_LOG_FILE_BYTES, READ_TIMEOUT};
use crate::process::{CmdResult, run_capped};

// Machine folders and containers are named with `MACHINE_PREFIX`, so a later process
// can find what an earlier one left behind (pen-test Opus H3).
use crate::machines::MACHINE_PREFIX as PREFIX;

/// The local Docker daemon, by argument list (never through a shell).
struct LocalDocker;

impl DockerHost for LocalDocker {
    async fn docker(
        &self,
        args: &[String],
        timeout: Duration,
    ) -> Result<CmdResult, InfrastructureError> {
        let cap = usize::try_from(MAX_LOG_FILE_BYTES).unwrap_or(usize::MAX);
        run_capped(Command::new("docker").args(args), None, Some(timeout), cap)
            .await
            .map_err(|e| InfrastructureError(format!("could not run docker: {e}")))
    }
}

pub struct DockerProvider {
    root: PathBuf,
}

impl DockerProvider {
    /// Machine folders go below `root` (e.g. the OS temp folder).
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self { root: root.into() }
    }
}

impl MachineProvider for DockerProvider {
    type Machine = DockerMachine;

    fn name(&self) -> &'static str {
        "docker-local"
    }

    fn isolation(&self) -> Isolation {
        Isolation::None
    }

    async fn create(&self) -> Result<DockerMachine, InfrastructureError> {
        let infra = |e: std::io::Error| {
            InfrastructureError(format!("could not prepare a local machine folder: {e}"))
        };
        let root = self.root.clone();
        // Off the async runtime: a few folders, created before any container exists.
        let created = tokio::task::spawn_blocking(move || {
            // Kept: `destroy` removes it, also for machines of earlier processes.
            let dir = tempfile::Builder::new()
                .prefix(PREFIX)
                .tempdir_in(root)?
                .keep();
            for sub in MACHINE_DIRS {
                std::fs::create_dir_all(dir.join(sub))?;
            }
            let meta = std::fs::metadata(&dir)?;
            Ok::<_, std::io::Error>((dir, meta))
        })
        .await
        .map_err(|e| {
            InfrastructureError(format!("could not prepare a local machine folder: {e}"))
        })?;
        let (dir, meta) = created.map_err(infra)?;
        let id = dir
            .file_name()
            .expect("temp dirs have names")
            .to_string_lossy()
            .into_owned();
        Ok(DockerMachine {
            id,
            dir,
            user: format!("{}:{}", meta.uid(), meta.gid()),
            runner_logs: BTreeMap::new(),
        })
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
            let name = container_name(machine_id, step);
            let removed = LocalDocker
                .docker(&["rm".into(), "-f".into(), name.clone()], DOCKER_TIMEOUT)
                .await?;
            if removed.exit_code != Some(0) && !removed.output.contains("No such container") {
                return Err(InfrastructureError(format!(
                    "could not remove container {name}: {}",
                    output::truncate(&removed.output, 500)
                )));
            }
        }
        let dir = self.root.join(machine_id);
        if let Err(e) = tokio::fs::remove_dir_all(&dir).await
            && e.kind() != std::io::ErrorKind::NotFound
        {
            return Err(InfrastructureError(format!(
                "could not remove {machine_id}: {e}"
            )));
        }
        Ok(())
    }

    /// The machine folders below `root`, so machines of a crashed or restarted process
    /// are found too (pen-test Opus H3); `destroy` then removes their containers by
    /// name.
    ///
    /// The folder is the ownership record (pen-test N1): it's created before any of
    /// the machine's containers and removed only after them, so every container of
    /// this provider has its folder. Containers named like machines of another root
    /// (another developer's runner, a test run on the same host) aren't touched. So
    /// no runner id is needed here: the root plays that part.
    async fn list_machines(&self) -> Result<Vec<String>, InfrastructureError> {
        let mut ids = std::collections::BTreeSet::new();
        if let Ok(mut entries) = tokio::fs::read_dir(&self.root).await {
            while let Ok(Some(entry)) = entries.next_entry().await {
                let name = entry.file_name().to_string_lossy().into_owned();
                let is_dir = entry.file_type().await.is_ok_and(|t| t.is_dir());
                if is_machine_id(&name) && is_dir {
                    ids.insert(name);
                }
            }
        }
        Ok(ids.into_iter().collect())
    }

    /// Local machines cost nothing.
    fn max_cost_cents(&self, _time_limit: Duration) -> u64 {
        0
    }

    fn cost_cents(&self, _duration: Duration) -> u64 {
        0
    }
}

pub struct DockerMachine {
    id: String,
    dir: PathBuf,
    user: String,
    runner_logs: BTreeMap<String, String>,
}

impl Machine for DockerMachine {
    fn id(&self) -> &str {
        &self.id
    }

    async fn put_input(&mut self, input: Input, content: &[u8]) -> Result<(), InfrastructureError> {
        let name = input.file_name();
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
        let (in_dir, work_dir, out_dir) = (
            path(&self.dir, "in"),
            path(&self.dir, "work"),
            path(&self.dir, &output::out_dir(step)),
        );
        let run = StepRun {
            machine_id: &self.id,
            step,
            image,
            dirs: StepDirs {
                in_dir: &in_dir,
                work_dir: &work_dir,
                out_dir: &out_dir,
            },
            options: DockerRunOptions {
                user: Some(&self.user),
                // At most what this machine has: Docker refuses more (development only).
                vcpus: Some(host_vcpus()),
                // Shares the host kernel: never weaken the container here (see
                // JAIL_PERMISSIONS).
                jail_permissions: false,
                ..Default::default()
            },
            timeout,
        };
        run_docker_step(&LocalDocker, run, &mut self.runner_logs).await
    }

    async fn read_file(&mut self, file: OutFile) -> Result<Option<String>, InfrastructureError> {
        let path = self.dir.join(file.path());
        blocking(move || output::read_regular(&path, MAX_FILE_BYTES)).await
    }

    async fn read_logs(&mut self) -> Result<BTreeMap<String, String>, InfrastructureError> {
        let dir = self.dir.clone();
        let mut logs = self.runner_logs.clone();
        blocking(move || {
            let logs_of = |step| dir.join(output::out_dir(step)).join("logs");
            let (prepare_logs, check_logs) = (logs_of(Step::Prepare), logs_of(Step::Check));
            // Both steps' logs share one set of limits, as on AWS.
            output::read_logs(
                &[(&prepare_logs, "prepare"), (&check_logs, "check")],
                &mut logs,
            );
            logs
        })
        .await
    }
}

/// Reads from the machine's folder off the async runtime, within `READ_TIMEOUT`.
async fn blocking<T: Send + 'static>(
    read: impl FnOnce() -> T + Send + 'static,
) -> Result<T, InfrastructureError> {
    match tokio::time::timeout(READ_TIMEOUT, tokio::task::spawn_blocking(read)).await {
        Ok(Ok(value)) => Ok(value),
        Ok(Err(e)) => Err(InfrastructureError(format!(
            "reading the output failed: {e}"
        ))),
        Err(_) => Err(InfrastructureError("reading the output timed out".into())),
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
