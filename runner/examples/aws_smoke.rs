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
//! finds the default VPC and subnet, the newest Ubuntu 24.04 image and this
//! machine's public IP (for SSH), and runs plain `alpine` as the "verifier".
//! alpine doesn't follow the contract, so the expected result is
//! `couldnt_finish / verifier_error`; what this checks is the machine's whole life:
//! boot, the inputs, the image pull, closing the network, SSH, Docker, and that
//! nothing is left over afterwards.

use std::process::Command;
use std::time::Duration;

use proofexchange_runner::adapters::aws::{AwsInstance, AwsProvider, RunnerId};
use proofexchange_runner::adapters::aws_sdk::{SdkEc2, discover_config, own_public_ip};
use proofexchange_runner::adapters::ssh::OpenSsh;
use proofexchange_runner::contract::machine::TIME_LIMIT;
use proofexchange_runner::contract::{Job, sha256_hex};
use proofexchange_runner::machines::MachineProvider;
use proofexchange_runner::run::run_once;
use proofexchange_runner::snapshots::SnapshotStore;
use serde_json::json;

const CHALLENGE: &[u8] = b"challenge";
const SNAPSHOT: &[u8] = b"submission";

fn main() -> Result<(), String> {
    let env = concat!(env!("CARGO_MANIFEST_DIR"), "/.env");
    dotenvy::from_path(env).map_err(|e| format!("cannot read {env}: {e}"))?;
    tokio::runtime::Runtime::new()
        .map_err(|e| e.to_string())?
        .block_on(smoke())
}

async fn smoke() -> Result<(), String> {
    let ec2 = SdkEc2::new(&aws_config::load_from_env().await);
    let my_ip = own_public_ip().await?;
    // Its own runner id: the smoke test never lists or destroys another runner's
    // machines in the same account (pen-test N1).
    let mut config = discover_config(&ec2, format!("{my_ip}/32"), RunnerId::new("smoke")?)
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
    let snapshots = SnapshotStore::memory();
    snapshots.insert(CHALLENGE.to_vec());
    snapshots.insert(SNAPSHOT.to_vec());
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
        "challenge": { "snapshot": { "commit": "a".repeat(40), "sha256": "1".repeat(64), "bundleSha256": sha256_hex(CHALLENGE) }, "module": "Challenge", "theorem": "Challenge.main" },
        "submission": { "snapshot": { "commit": "b".repeat(40), "sha256": "2".repeat(64), "bundleSha256": sha256_hex(SNAPSHOT) }, "module": "Solution" },
        "verifier": { "git": { "repoUrl": "https://github.com/theproofnetwork/proofexchange.org", "commit": "c".repeat(40), "sha256": "3".repeat(64) }, "folder": "verifiers/fake", "image": image }
    }))
    .expect("valid smoke job")
}
