//! The exact `docker run` invocations for the two verifier steps. Shared by the
//! Docker-based adapters and the published re-run command, so the command a
//! person runs locally is the command the runner ran (F-003).

use crate::contract::{CHALLENGE_BUNDLE, JOB_FILE, Job, SUBMISSION_BUNDLE, machine};
use crate::machines::Step;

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
pub const DOCKER_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(60);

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
        "mkdir -p in work out/prepare out/check".to_owned(),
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
