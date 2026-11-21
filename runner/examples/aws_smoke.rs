//! A live smoke test of the AWS adapter: one real run on one real EC2 machine.
//!
//! Costs a few cents. Run it explicitly:
//!
//! ```sh
//! cd runner && cargo run --example aws_smoke
//! cd runner && SMOKE_SMALL=1 cargo run --example aws_smoke   # free plan: m7i-flex.large
//! ```
//!
//! It reads `runner/.env` (AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_REGION),
//! finds the default VPC and subnet, the newest Ubuntu 24.04 image, this
//! machine's public IP (for SSH) and GitHub's git ranges (for `prepare`), and
//! runs plain `alpine` as the "verifier". alpine doesn't follow the contract,
//! so the expected result is `couldnt_finish / verifier_error`; what this
//! checks is the machine's whole life: boot, firewall phases, SSH, Docker, and
//! that nothing is left over afterwards.

use std::process::Command;
use std::time::Duration;

use proofexchange_runner::adapters::aws::{AwsConfig, AwsProvider, TestMachine};
use proofexchange_runner::adapters::aws_sdk::SdkEc2;
use proofexchange_runner::adapters::ssh::OpenSsh;
use proofexchange_runner::contract::Job;
use proofexchange_runner::machines::MachineProvider;
use proofexchange_runner::run::{RunOptions, run_once};
use serde_json::json;

fn main() -> Result<(), String> {
    load_env_file(concat!(env!("CARGO_MANIFEST_DIR"), "/.env"))?;
    tokio::runtime::Runtime::new()
        .map_err(|e| e.to_string())?
        .block_on(smoke())
}

/// Sets KEY=VALUE lines from the file as environment variables (before any threads exist).
fn load_env_file(path: &str) -> Result<(), String> {
    let text = std::fs::read_to_string(path).map_err(|e| format!("cannot read {path}: {e}"))?;
    for line in text
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty() && !l.starts_with('#'))
    {
        if let Some((key, value)) = line.split_once('=') {
            let value = value.trim().trim_matches('"').trim_matches('\'');
            // SAFETY: called at the start of main, before any other thread exists.
            unsafe { std::env::set_var(key.trim(), value) };
        }
    }
    Ok(())
}

fn fetch(url: &str) -> Result<String, String> {
    let out = Command::new("curl")
        .args(["-fsSL", "--max-time", "20", url])
        .output()
        .map_err(|e| e.to_string())?;
    if !out.status.success() {
        return Err(format!("could not fetch {url}"));
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_owned())
}

async fn smoke() -> Result<(), String> {
    let ec2 = SdkEc2::from_env().await;
    let (vpc, subnet) = ec2.default_network().await?;
    let ami = ec2.latest_ubuntu_2404().await?;
    let my_ip = fetch("https://checkip.amazonaws.com")?;
    let meta: serde_json::Value =
        serde_json::from_str(&fetch("https://api.github.com/meta")?).map_err(|e| e.to_string())?;
    let git_ranges: Vec<String> = meta["git"]
        .as_array()
        .ok_or("no git ranges in GitHub's meta")?
        .iter()
        .filter_map(|v| v.as_str())
        .filter(|c| !c.contains(':'))
        .map(str::to_owned)
        .collect();
    eprintln!(
        "vpc {vpc}, subnet {subnet}, ami {ami}, ssh from {my_ip}/32, {} git ranges",
        git_ranges.len()
    );

    let alpine = image_digest("alpine:3.22")?;
    let mut config = AwsConfig::new(ami, vpc, subnet, format!("{my_ip}/32"), git_ranges);
    config.boot_timeout = Duration::from_secs(900);
    // SMOKE_SMALL=1: AWS's free plan only allows small types such as m7i-flex.large.
    if std::env::var("SMOKE_SMALL").is_ok_and(|v| v == "1") {
        config.instance_type = "m7i-flex.large".into();
        config.test_machine = Some(TestMachine {
            vcpus: 2,
            memory_gb: 7,
            disk_gb: 30,
        });
        eprintln!("small test machine: m7i-flex.large, 2 vCPUs, 7 GB, 30 GB disk");
    }
    let provider = AwsProvider::new(ec2, OpenSsh, config).map_err(|e| e.to_string())?;

    let started = std::time::Instant::now();
    let outcome = run_once(&job(&alpine), &provider, &RunOptions::default()).await;
    eprintln!("run took {:?}", started.elapsed());
    match &outcome {
        Ok(r) => eprintln!(
            "result: {:?} / {} ({}), machine {}, cost {} cents, destroy error: {:?}\nlogs: {:#?}",
            r.verdict, r.reason, r.message, r.machine_id, r.cost_cents, r.destroy_error, r.logs
        ),
        Err(e) => eprintln!("infrastructure error: {e}"),
    }

    let leftover = provider.list_machines().await.map_err(|e| e.0)?;
    eprintln!("machines left over: {leftover:?}");
    if !leftover.is_empty() {
        for id in &leftover {
            let _ = provider.destroy(id).await;
        }
        return Err(format!(
            "machines were left over (now destroyed): {leftover:?}"
        ));
    }
    outcome.map(|_| ()).map_err(|e| e.0)
}

/// `name@sha256:…` of a public image, via the local Docker.
fn image_digest(image: &str) -> Result<String, String> {
    let pulled = Command::new("docker")
        .args(["pull", "-q", image])
        .output()
        .map_err(|e| e.to_string())?;
    if !pulled.status.success() {
        return Err(format!("docker pull {image} failed"));
    }
    let out = Command::new("docker")
        .args([
            "image",
            "inspect",
            "--format",
            "{{index .RepoDigests 0}}",
            image,
        ])
        .output()
        .map_err(|e| e.to_string())?;
    Ok(String::from_utf8_lossy(&out.stdout)
        .trim()
        .replace("docker.io/library/", ""))
}

fn job(image: &str) -> Job {
    serde_json::from_value(json!({
        "challenge": { "git": { "repoUrl": "https://github.com/example/challenge", "commit": "a".repeat(40), "sha256": "1".repeat(64) }, "module": "Challenge", "theorem": "Challenge.main" },
        "submission": { "git": { "repoUrl": "https://github.com/example/solution", "commit": "b".repeat(40), "sha256": "2".repeat(64) }, "module": "Solution" },
        "verifier": { "git": { "repoUrl": "https://github.com/theproofnetwork/proofexchange.org", "commit": "c".repeat(40), "sha256": "3".repeat(64) }, "folder": "verifiers/fake", "image": image }
    }))
    .expect("valid smoke job")
}
