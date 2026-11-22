//! The exact `docker run` invocations for the two verifier steps. Shared by the
//! Docker-based adapters and the published re-run command, so the command a
//! person runs locally is the command the runner ran (F-003).

use std::collections::BTreeMap;
use std::future::Future;
use std::time::Duration;

use crate::contract::{CHALLENGE_BUNDLE, JOB_FILE, Job, PinnedImage, SUBMISSION_BUNDLE, machine};
use crate::machines::{InfrastructureError, Step, StepResult};
use crate::output::{self, MACHINE_DIRS};
use crate::process::CmdResult;

pub struct StepDirs<'a> {
    pub in_dir: &'a str,
    pub work_dir: &'a str,
    pub out_dir: &'a str,
}

#[derive(Default)]
pub struct DockerRunOptions<'a> {
    /// Name the container, so it can be inspected (out of memory?) and removed.
    pub container_name: Option<&'a str>,
    /// `--rm`: remove the container when it exits.
    pub remove: bool,
    /// `uid:gid`, so files in the mounted folders belong to the caller (local adapter).
    pub user: Option<&'a str>,
    /// Memory limit in GB; lower than the fixed machine only in tests.
    pub memory_gb: Option<u32>,
    /// CPU limit; lower than the fixed machine only in tests.
    pub vcpus: Option<u32>,
    /// Add [`JAIL_PERMISSIONS`], so the verifier can build its own sandboxes.
    pub jail_permissions: bool,
}

/// What a verifier needs to start bubblewrap jails inside its container (user, mount
/// and pid namespaces, `pivot_root`, a fresh procfs). The Lean verifier runs every
/// piece of prover code in such a jail; only its own trusted code runs outside one.
/// This weakens the container itself, so the runner only grants it where a throwaway
/// VM per run is the real boundary (the AWS adapter) and in the re-run script, never
/// in the local Docker adapter. See `verifiers/lean/README.md` ("Docker flags").
pub const JAIL_PERMISSIONS: [&str; 8] = [
    "--cap-add",
    "SYS_ADMIN",
    "--security-opt",
    "seccomp=unconfined",
    "--security-opt",
    "apparmor=unconfined",
    "--security-opt",
    "systempaths=unconfined",
];

/// Arguments after `docker`. Always passed as an argument list, never through a shell.
pub fn docker_run_args(
    step: Step,
    image: &str,
    dirs: &StepDirs<'_>,
    options: &DockerRunOptions<'_>,
) -> Vec<String> {
    let mut args = vec!["run".to_owned()];
    if options.remove {
        args.push("--rm".into());
    }
    if let Some(name) = options.container_name {
        args.extend(["--name".into(), name.to_owned()]);
    }
    if let Some(user) = options.user {
        args.extend(["--user".into(), user.to_owned()]);
    }
    let memory = format!("{}g", options.memory_gb.unwrap_or(machine::MEMORY_GB));
    args.extend([
        "--cpus".into(),
        options.vcpus.unwrap_or(machine::VCPUS).to_string(),
        "--memory".into(),
        memory.clone(),
        "--memory-swap".into(),
        memory,
        "--pids-limit".into(),
        machine::PIDS_LIMIT.to_string(),
    ]);
    if options.jail_permissions {
        args.extend(JAIL_PERMISSIONS.map(String::from));
    }
    // Both steps run without network: the inputs are already in /in.
    args.extend(["--network".into(), "none".into()]);
    let mount = |from: &str, to: &str| ["-v".to_owned(), format!("{from}:{to}")];
    match step {
        Step::Prepare => {
            args.extend(mount(dirs.in_dir, "/in:ro"));
            args.extend(mount(dirs.work_dir, "/work"));
        }
        Step::Check => args.extend(mount(dirs.work_dir, "/work:ro")),
    }
    args.extend(mount(dirs.out_dir, "/out"));
    args.extend([image.to_owned(), step.as_str().to_owned()]);
    args
}

/// Docker commands other than the steps themselves (inspect, kill, rm, mkdir) never
/// take longer than this.
pub const DOCKER_TIMEOUT: Duration = Duration::from_secs(60);

pub const INSPECT_FORMAT: &str = "{{.State.OOMKilled}} {{.State.StartedAt}}";

/// What `docker inspect` says about a finished container.
pub struct ContainerState {
    pub oom_killed: bool,
    /// False when Docker never started the container's process.
    pub started: bool,
}

impl ContainerState {
    /// From `docker inspect --format INSPECT_FORMAT`. When inspect itself failed, the
    /// container doesn't exist: `docker run` never created it.
    pub fn from_inspect(succeeded: bool, inspect: &str) -> Self {
        if !succeeded {
            return Self {
                oom_killed: false,
                started: false,
            };
        }
        let mut parts = inspect.split_whitespace();
        let oom_killed = parts.next() == Some("true");
        // Docker's zero time means "never started".
        let started = parts.next().is_some_and(|t| !t.starts_with("0001-01-01"));
        Self {
            oom_killed,
            started,
        }
    }

    /// When `docker inspect` couldn't be asked: the step's own exit code counts.
    pub fn unknown() -> Self {
        Self {
            oom_killed: false,
            started: true,
        }
    }

    /// Exit code 125 from `docker run` for a container that never started means
    /// Docker itself failed: our problem, not the verifier's. A verifier that exits
    /// with 125 itself, or an image without the entrypoint (126, 127), is the
    /// verifier's (pen-test Opus M3).
    pub fn docker_failed(&self, run_exit_code: Option<i32>, timed_out: bool) -> bool {
        !timed_out && !self.started && run_exit_code == Some(125)
    }
}

const HEREDOC: &str = "PROOFEXCHANGE_JOB";

/// A shell script that repeats a run on any machine with Docker.
///
/// It needs the challenge's and the submission's snapshots (the platform publishes
/// them with the evidence) as `in/challenge.bundle` and `in/submission.bundle`; it
/// stops if one is missing or isn't the bundle the run used (its `bundleSha256`,
/// pen-test round 5, F1).
/// The job JSON is a single line and the heredoc delimiter is quoted, so the shell
/// expands nothing in it; the image, the hashes and the paths are validated or fixed.
/// Both steps run without network, and with the jail permissions, like on the
/// runner's machines.
pub fn rerun_script(job: &Job) -> String {
    let options = DockerRunOptions {
        remove: true,
        jail_permissions: true,
        ..Default::default()
    };
    let line = |step: Step| {
        let out = format!("\"$PWD/out/{}\"", step.as_str());
        let dirs = StepDirs {
            in_dir: "\"$PWD/in\"",
            work_dir: "\"$PWD/work\"",
            out_dir: &out,
        };
        format!(
            "docker {}",
            docker_run_args(step, job.verifier.image.as_str(), &dirs, &options).join(" ")
        )
    };
    // The runner's machines have machine::VCPUS; a smaller machine repeating the run
    // uses what it has (Docker refuses more), which only makes it slower.
    let line = |step: Step| {
        line(step).replace(
            &format!("--cpus {}", machine::VCPUS),
            "--cpus \"$PXR_CPUS\"",
        )
    };
    let mut script = vec![
        "set -e".to_owned(),
        format!(
            "PXR_CPUS=$(n=$(nproc); [ \"$n\" -lt {0} ] && echo \"$n\" || echo {0})",
            machine::VCPUS
        ),
        format!("mkdir -p {}", MACHINE_DIRS.join(" ")),
        // shasum where there's no sha256sum (macOS).
        "pxr_sha256() { (sha256sum \"$1\" 2>/dev/null || shasum -a 256 \"$1\") | cut -d' ' -f1; }"
            .to_owned(),
    ];
    for (what, file, snapshot) in [
        ("challenge", CHALLENGE_BUNDLE, &job.challenge.snapshot),
        ("submission", SUBMISSION_BUNDLE, &job.submission.snapshot),
    ] {
        script.push(format!(
            "[ -f in/{file} ] || {{ echo \"put the {what}'s snapshot in/{file} here first\" >&2; exit 1; }}"
        ));
        script.push(format!(
            "[ \"$(pxr_sha256 in/{file})\" = {0} ] || {{ echo \"in/{file} isn't the snapshot this run used (sha256 {0})\" >&2; exit 1; }}",
            snapshot.bundle_sha256
        ));
    }
    script.extend([
        format!("cat > in/{JOB_FILE} <<'{HEREDOC}'"),
        job.job_file_json(),
        HEREDOC.to_owned(),
        line(Step::Prepare),
        line(Step::Check),
        "cat out/check/verdict.json".to_owned(),
    ]);
    script.join("\n")
}

/// Where `docker` runs for a machine: the local daemon (argv) or the run's VM (over SSH).
pub trait DockerHost: Send + Sync {
    /// `docker <args>`. An error means Docker couldn't be asked at all (our side), not
    /// that the command failed.
    fn docker(
        &self,
        args: &[String],
        timeout: Duration,
    ) -> impl Future<Output = Result<CmdResult, InfrastructureError>> + Send;
}

/// The container of one step of one machine.
pub fn container_name(machine_id: &str, step: Step) -> String {
    format!("{machine_id}-{}", step.as_str())
}

/// One step for `run_docker_step`.
pub struct StepRun<'a> {
    pub machine_id: &'a str,
    pub step: Step,
    pub image: &'a PinnedImage,
    pub dirs: StepDirs<'a>,
    /// Everything but the container name, which `run_docker_step` sets.
    pub options: DockerRunOptions<'a>,
    /// What's left of the run's time limit.
    pub timeout: Duration,
}

/// Runs one verifier step in a named container, the same way on every Docker host:
/// `docker run`, `docker kill` on timeout, the output kept as the runner's log of the
/// step, then `docker inspect` (out of memory? did Docker start it at all?) and
/// `docker rm`.
///
/// After the step, a failure to ask Docker (a connection hiccup on AWS, say) must not
/// turn the step's real result into an infrastructure error: the state is then
/// unknown and the step's own exit code counts.
pub async fn run_docker_step(
    host: &impl DockerHost,
    run: StepRun<'_>,
    runner_logs: &mut BTreeMap<String, String>,
) -> Result<StepResult, InfrastructureError> {
    let name = container_name(run.machine_id, run.step);
    let options = DockerRunOptions {
        container_name: Some(&name),
        ..run.options
    };
    let args = docker_run_args(run.step, run.image.as_str(), &run.dirs, &options);
    let result = host.docker(&args, run.timeout).await?;
    runner_logs.insert(output::runner_log_name(run.step), result.output.clone());
    let docker = |args: &[&str]| args.iter().map(|a| (*a).to_owned()).collect::<Vec<_>>();
    if result.timed_out {
        let _ = host.docker(&docker(&["kill", &name]), DOCKER_TIMEOUT).await;
    }
    let state = match host
        .docker(
            &docker(&["inspect", "--format", INSPECT_FORMAT, &name]),
            DOCKER_TIMEOUT,
        )
        .await
    {
        Ok(r) => ContainerState::from_inspect(r.exit_code == Some(0), &r.output),
        Err(_) => ContainerState::unknown(),
    };
    let _ = host
        .docker(&docker(&["rm", "-f", &name]), DOCKER_TIMEOUT)
        .await;
    // Docker's own failures (exit 125 before the container started) are ours; a
    // verifier that exits 125 itself is the verifier's (pen-test Opus M3).
    if state.docker_failed(result.exit_code, result.timed_out) {
        return Err(InfrastructureError(format!(
            "docker could not run the {} container: {}",
            run.step.as_str(),
            output::truncate(&result.output, 500)
        )));
    }
    Ok(StepResult {
        exit_code: result.exit_code,
        timed_out: result.timed_out,
        out_of_memory: state.oom_killed,
    })
}
