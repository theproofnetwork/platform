//! Runs the F-003 contract for real: the local Docker adapter with the test
//! verifier in verifiers/fake. Skipped (passes without running) where Docker
//! isn't usable.

mod common;

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::OnceLock;
use std::time::Duration;

use common::{job, snapshots};
use proofexchange_runner::adapters::docker::DockerProvider;
use proofexchange_runner::contract::Verdict;
use proofexchange_runner::docker_commands::rerun_script;
use proofexchange_runner::machines::{Machine, MachineProvider};
use proofexchange_runner::output;
use proofexchange_runner::run::{RunOptions, RunResult, run_once};

/// Builds the test verifier once and returns its local image id, or None without Docker.
fn image() -> Option<&'static str> {
    static IMAGE: OnceLock<Option<String>> = OnceLock::new();
    IMAGE
        .get_or_init(|| {
            let docker_ok = Command::new("docker")
                .arg("info")
                .output()
                .map(|o| o.status.success())
                .unwrap_or(false);
            if !docker_ok {
                eprintln!("Docker not usable; skipping the Docker tests");
                return None;
            }
            let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("../verifiers/fake");
            let built = Command::new("docker")
                .args(["build", "-q", "-t", "proofexchange/fake-verifier:test"])
                .arg(&fixture)
                .output()
                .unwrap();
            assert!(
                built.status.success(),
                "building the fake verifier failed: {}",
                String::from_utf8_lossy(&built.stderr)
            );
            let id = Command::new("docker")
                .args([
                    "image",
                    "inspect",
                    "--format",
                    "{{.Id}}",
                    "proofexchange/fake-verifier:test",
                ])
                .output()
                .unwrap();
            Some(String::from_utf8(id.stdout).unwrap().trim().to_owned())
        })
        .as_deref()
}

fn root() -> PathBuf {
    let dir = std::env::temp_dir().join("pxr-runner-tests");
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

async fn run(module: &str, options: RunOptions) -> Option<(RunResult, DockerProvider)> {
    let image = image()?;
    let provider = DockerProvider::new(root());
    let result = run_once(&job(module, image), &provider, &snapshots(), &options)
        .await
        .expect("no infrastructure failure");
    Some((result, provider))
}

#[tokio::test]
async fn f003_docker_passing_and_rejecting_verifiers_give_their_verdicts() {
    let Some((passed, _)) = run("Pass", RunOptions::default()).await else {
        return;
    };
    assert_eq!(
        (passed.verdict, passed.reason.as_str()),
        (Verdict::Passed, "ok")
    );
    let (rejected, _) = run("Reject", RunOptions::default()).await.unwrap();
    assert_eq!(
        (rejected.verdict, rejected.reason.as_str()),
        (Verdict::Rejected, "statement_mismatch")
    );
    assert!(rejected.logs["check/check.log"].contains("checking module Reject"));
}

#[tokio::test]
async fn f003_ac12_docker_broken_verifiers_give_verifier_error() {
    for module in ["Crash", "NoVerdict", "Garbage", "NoSources"] {
        let Some((result, _)) = run(module, RunOptions::default()).await else {
            return;
        };
        assert_eq!(
            (result.verdict, result.reason.as_str()),
            (Verdict::CouldntFinish, "verifier_error"),
            "{module}"
        );
    }
}

#[tokio::test]
async fn f003_ac9_docker_tampered_content_stops_before_check() {
    let Some((result, _)) = run("Tampered", RunOptions::default()).await else {
        return;
    };
    assert_eq!(
        (result.verdict, result.reason.as_str()),
        (Verdict::CouldntFinish, "tampered")
    );
    assert!(
        !result.logs.contains_key("runner/check.log"),
        "check must not have run"
    );
}

#[tokio::test]
async fn f003_ac4_docker_a_check_past_the_time_limit_is_a_timeout() {
    let Some((result, _)) = run(
        "Sleep",
        RunOptions {
            time_limit: Duration::from_secs(5),
        },
    )
    .await
    else {
        return;
    };
    assert_eq!(
        (result.verdict, result.reason.as_str()),
        (Verdict::CouldntFinish, "timeout")
    );
    assert!(result.duration < Duration::from_secs(30));
}

/// Pen-test M1, for real: the container sees the process limit in its cgroup.
#[tokio::test]
async fn f003_docker_steps_run_under_the_process_limit() {
    let Some((result, _)) = run("PidsMax", RunOptions::default()).await else {
        return;
    };
    if result.message.contains("unknown") {
        eprintln!("cgroup v1 host: pids.max not visible inside the container; skipping");
        return;
    }
    assert_eq!(
        result.message,
        format!(
            "pids.max={}",
            proofexchange_runner::contract::machine::PIDS_LIMIT
        )
    );
}

/// The snapshots are already in /in, so prepare runs without network too.
#[tokio::test]
async fn f003_docker_prepare_runs_without_network() {
    let Some((result, _)) = run("PrepareNetProbe", RunOptions::default()).await else {
        return;
    };
    assert_eq!(
        (result.verdict, result.message.as_str()),
        (Verdict::Passed, "no network in prepare")
    );
}

#[tokio::test]
async fn f003_ac3_docker_check_runs_without_network() {
    let Some((result, _)) = run("NetProbe", RunOptions::default()).await else {
        return;
    };
    assert_eq!(
        (result.verdict, result.message.as_str()),
        (Verdict::Passed, "no network in check")
    );
}

#[tokio::test]
async fn f003_ac11_docker_no_machine_folder_or_container_is_left() {
    let Some((result, provider)) = run("Reject", RunOptions::default()).await else {
        return;
    };
    // Other tests run machines in the same folder at the same time: only check this one.
    assert!(
        !provider
            .list_machines()
            .await
            .unwrap()
            .contains(&result.machine_id)
    );
    assert!(!root().join(&result.machine_id).exists());
    let containers = Command::new("docker")
        .args([
            "ps",
            "-a",
            "--filter",
            &format!("name={}", result.machine_id),
            "--format",
            "{{.Names}}",
        ])
        .output()
        .unwrap();
    assert!(
        String::from_utf8(containers.stdout)
            .unwrap()
            .trim()
            .is_empty()
    );
}

#[tokio::test]
async fn f003_ac7_docker_the_rerun_script_reproduces_the_verdict() {
    let Some(image) = image() else { return };
    let (result, _) = run("Reject", RunOptions::default()).await.unwrap();
    let dir = tempfile::tempdir_in(root()).unwrap();
    let script = rerun_script(&job("Reject", image));
    let refusal = || {
        let out = Command::new("bash")
            .args(["-c", &script])
            .current_dir(dir.path())
            .output()
            .unwrap();
        assert!(!out.status.success());
        String::from_utf8_lossy(&out.stderr).into_owned()
    };
    // Without the snapshots the script refuses to start.
    assert!(refusal().contains("challenge's snapshot"));
    std::fs::write(
        dir.path().join("in/challenge.bundle"),
        common::CHALLENGE_BUNDLE,
    )
    .unwrap();
    assert!(refusal().contains("submission's snapshot"));
    // Nor with other bytes than the run used (pen-test round 5, F1).
    std::fs::write(dir.path().join("in/submission.bundle"), "another bundle").unwrap();
    assert!(refusal().contains("isn't the snapshot"));
    // With both (the platform publishes them with the evidence) it reproduces the verdict.
    std::fs::write(
        dir.path().join("in/submission.bundle"),
        common::SUBMISSION_BUNDLE,
    )
    .unwrap();
    let status = Command::new("bash")
        .args(["-c", &script])
        .current_dir(dir.path())
        .output()
        .unwrap();
    assert!(
        status.status.success(),
        "{}",
        String::from_utf8_lossy(&status.stderr)
    );
    let rerun: serde_json::Value = serde_json::from_str(
        &std::fs::read_to_string(dir.path().join("out/check/verdict.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(rerun["verdict"], "rejected");
    assert_eq!(rerun["reason"], result.reason.as_str());
    // The script's containers ran as root: clean their files up from inside a container.
    Command::new("docker")
        .args(["run", "--rm", "--entrypoint", "sh", "-v"])
        .arg(format!("{}:/d", dir.path().display()))
        .args([image, "-c", "rm -rf /d/in /d/work /d/out"])
        .output()
        .unwrap();
}

/// Pen-test Opus H1: a verdict written by `prepare` doesn't count; only `check`'s does.
#[tokio::test]
async fn f003_docker_a_verdict_written_by_prepare_is_ignored() {
    let Some((result, _)) = run("StaleVerdict", RunOptions::default()).await else {
        return;
    };
    assert_eq!(
        (result.verdict, result.reason.as_str()),
        (Verdict::CouldntFinish, "verifier_error")
    );
}

/// Pen-test Opus H1, H2: a verdict behind a symlink, a named pipe or /dev/zero is not
/// read; the run ends promptly as the verifier's error.
#[tokio::test]
async fn f003_docker_verdicts_that_are_not_regular_files_are_refused() {
    for module in ["SymlinkVerdict", "FifoVerdict", "DevZeroVerdict"] {
        let started = std::time::Instant::now();
        let Some((result, _)) = run(module, RunOptions::default()).await else {
            return;
        };
        assert_eq!(
            (result.verdict, result.reason.as_str()),
            (Verdict::CouldntFinish, "verifier_error"),
            "{module}"
        );
        assert!(started.elapsed() < Duration::from_secs(60), "{module}");
    }
}

/// Pen-test Opus M3: a verifier exiting with 125 is the verifier's error, not ours.
#[tokio::test]
async fn f003_docker_a_verifier_exiting_125_is_a_verifier_error() {
    let Some((result, _)) = run("Exit125", RunOptions::default()).await else {
        return;
    };
    assert_eq!(
        (result.verdict, result.reason.as_str()),
        (Verdict::CouldntFinish, "verifier_error")
    );
}

/// Pen-test Opus M5: logs are capped, pipes and symlinks skipped, and the runner's own
/// logs can't be overwritten.
#[tokio::test]
async fn f003_docker_logs_are_capped_and_the_runners_logs_are_its_own() {
    let Some((flood, _)) = run("LogFlood", RunOptions::default()).await else {
        return;
    };
    let verifier: Vec<_> = flood
        .logs
        .keys()
        .filter(|k| !k.starts_with("runner/"))
        .collect();
    assert!(
        verifier.len() <= output::MAX_LOG_FILES,
        "{}",
        verifier.len()
    );
    let total: usize = flood.logs.values().map(String::len).sum();
    assert!(total as u64 <= output::MAX_LOG_TOTAL_BYTES + 2 * output::MAX_LOG_FILE_BYTES);
    assert!(!flood.logs.contains_key("check/pipe.log"));
    assert!(!flood.logs.contains_key("check/passwd.log"));

    let (forged, _) = run("OverwriteRunnerLog", RunOptions::default())
        .await
        .unwrap();
    assert_eq!(forged.logs["check/runner/check.log"].trim(), "forged");
    assert_ne!(forged.logs["runner/check.log"].trim(), "forged");
}

/// Pen-test Opus H3: a machine of an earlier (crashed) process is found and destroyed.
#[tokio::test]
async fn f003_ac8_docker_machines_of_an_earlier_process_are_found_and_destroyed() {
    if image().is_none() {
        return;
    }
    let earlier = DockerProvider::new(root());
    let machine = earlier.create().await.unwrap();
    let id = machine.id().to_owned();
    // The earlier process dies: its provider and machine handles are gone.
    std::mem::forget(machine);
    std::mem::forget(earlier);
    let later = DockerProvider::new(root());
    assert!(later.list_machines().await.unwrap().contains(&id));
    later.destroy(&id).await.unwrap();
    assert!(!later.list_machines().await.unwrap().contains(&id));
    assert!(!root().join(&id).exists());
}

/// Pen-test N1: a provider only sweeps machines below its own folder, never those of
/// another runner (or test run) on the same host. Needs no Docker.
#[tokio::test]
async fn f003_ac8_docker_the_sweep_only_touches_machines_below_its_own_folder() {
    let (mine, theirs) = (
        tempfile::tempdir_in(root()).unwrap(),
        tempfile::tempdir_in(root()).unwrap(),
    );
    let other = DockerProvider::new(theirs.path());
    let machine = other.create().await.unwrap();
    let provider = DockerProvider::new(mine.path());
    assert!(provider.list_machines().await.unwrap().is_empty());
    assert_eq!(
        other.list_machines().await.unwrap(),
        [machine.id().to_owned()]
    );
}
