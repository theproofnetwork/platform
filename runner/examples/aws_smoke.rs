//! A live smoke test of the AWS adapter: one real run on one real EC2 machine.
//!
//! Costs a few cents. Run it explicitly:
//!
//! ```sh
//! cd runner && cargo run --example aws_smoke
//! cd runner && SMOKE_SMALL=1 cargo run --example aws_smoke   # free plan: m7i-flex.large
//! ```
//!
//! It reads `runner/.env` (AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_REGION, and
//! optionally RUNNER_ID and RUNNER_SNAPSHOTS), finds the default VPC and subnet, the newest Ubuntu 24.04 image and this
//! machine's public IP (for SSH), and runs plain `alpine` as the "verifier".
//! alpine doesn't follow the contract, so the expected result is
//! `couldnt_finish / verifier_error`; what this checks is the machine's whole life:
//! boot, the inputs, the image pull, closing the network, SSH, Docker, and that
//! nothing is left over afterwards.
//!
//! It runs as `RUNNER_ID` (default `smoke`), which must match `RUNNER-ID` in the IAM
//! user's policy. Don't run it as the id of a runner that is running: it destroys
//! every machine left over with that id at the end. With `RUNNER_SNAPSHOTS=s3://…` it
//! first asks the bucket for a snapshot that doesn't exist, which shows the
//! credentials reach it (`AccessDenied` without `s3:ListBucket`, or `NoSuchKey`).

use std::process::Command;
use std::time::Duration;

use proofexchange_runner::adapters::aws::{AwsInstance, AwsProvider, RunnerId};
use proofexchange_runner::adapters::aws_sdk::{SdkEc2, discover_config, own_public_ip};
use proofexchange_runner::adapters::ssh::OpenSsh;
use proofexchange_runner::contract::machine::TIME_LIMIT;
use proofexchange_runner::contract::{Job, Sha256};
use proofexchange_runner::machines::MachineProvider;
use proofexchange_runner::run::run_once;
use proofexchange_runner::snapshots::SnapshotStore;

#[path = "../tests/common/mod.rs"]
mod common;

fn main() -> Result<(), String> {
    let env = concat!(env!("CARGO_MANIFEST_DIR"), "/.env");
    dotenvy::from_path(env).map_err(|e| format!("cannot read {env}: {e}"))?;
    tokio::runtime::Runtime::new()
        .map_err(|e| e.to_string())?
        .block_on(smoke())
}

async fn smoke() -> Result<(), String> {
    let aws = aws_config::load_from_env().await;
    if let Ok(spec) = std::env::var("RUNNER_SNAPSHOTS") {
        probe_snapshots(&spec, &aws).await?;
    }
    let ec2 = SdkEc2::new(&aws);
    let my_ip = own_public_ip().await?;
    // Its own runner id: the smoke test never lists or destroys another runner's
    // machines in the same account (pen-test N1).
    let runner_id = std::env::var("RUNNER_ID").unwrap_or_else(|_| "smoke".into());
    eprintln!("runner id {runner_id}");
    let mut config = discover_config(&ec2, format!("{my_ip}/32"), RunnerId::new(&runner_id)?)
        .await
        .map_err(|e| e.0)?;
    eprintln!(
        "vpc {}, subnet {}, ami {}, ssh from {}",
        config.vpc_id, config.subnet_id, config.image_id, config.ssh_ingress_cidr
    );
    let alpine = image_digest("alpine:3.22")?;
    config.boot_timeout = Duration::from_secs(900);
    // SMOKE_SMALL=1: AWS's free plan only allows small types such as m7i-flex.large.
    if std::env::var("SMOKE_SMALL").is_ok_and(|v| v == "1") {
        config.instance = AwsInstance::FREE_PLAN;
        eprintln!("small test machine: {:?}", config.instance);
    }
    let provider = AwsProvider::new(ec2, OpenSsh, config).map_err(|e| e.to_string())?;

    let started = std::time::Instant::now();
    // Dummy snapshots: alpine doesn't read them; this checks that inputs reach /in.
    let job = job(&alpine);
    let snapshots = common::snapshots();
    let outcome = run_once(&job, &provider, &snapshots, TIME_LIMIT).await;
    eprintln!("run took {:?}", started.elapsed());
    match &outcome {
        Ok(r) => eprintln!(
            "result: {:?} / {} ({}), machine {}, cost {} cents, destroy error: {:?}\nlogs: {:#?}",
            r.outcome.verdict,
            r.outcome.reason,
            r.outcome.message,
            r.machine_id,
            r.cost_cents,
            r.destroy_error,
            r.logs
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
    outcome.map(|_| ()).map_err(|e| e.error.0)
}

/// Asks the snapshot store for a snapshot nobody stored. Any answer from the bucket
/// itself is fine; a wrong bucket, region or key shows up as a different error.
async fn probe_snapshots(spec: &str, aws: &aws_config::SdkConfig) -> Result<(), String> {
    let store = SnapshotStore::from_spec(spec, aws)?;
    let missing: Sha256 =
        serde_json::from_value(serde_json::json!("0".repeat(64))).map_err(|e| e.to_string())?;
    match store.get(&missing).await {
        Ok(_) => Err("a snapshot nobody stored was found".into()),
        Err(e) if e.0.contains("AccessDenied") || e.0.contains("NoSuchKey") => {
            eprintln!("snapshot store {spec}: reachable (missing snapshot refused as expected)");
            Ok(())
        }
        Err(e) => Err(format!("snapshot store {spec}: {}", e.0)),
    }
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
    let mut j = common::job_json("Solution", image);
    j["verifier"]["folder"] = serde_json::json!("verifiers/fake");
    serde_json::from_value(j).expect("valid smoke job")
}
