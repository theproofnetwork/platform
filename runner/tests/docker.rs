//! Runs the F-003 contract for real: the local Docker adapter with the test
//! verifier in verifiers/fake. Skipped (passes without running) where Docker
//! isn't usable.

mod common;

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::OnceLock;
use std::time::Duration;

use common::job;
use proofexchange_runner::adapters::docker::DockerProvider;
use proofexchange_runner::contract::Verdict;
use proofexchange_runner::docker_commands::rerun_script;
use proofexchange_runner::machines::MachineProvider;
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
    let result = run_once(&job(module, image), &provider, &options)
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
    assert!(rejected.logs["check.log"].contains("checking module Reject"));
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
        !result.logs.contains_key("check.log"),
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
    assert!(provider.list_machines().await.unwrap().is_empty());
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
        &std::fs::read_to_string(dir.path().join("out/verdict.json")).unwrap(),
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
