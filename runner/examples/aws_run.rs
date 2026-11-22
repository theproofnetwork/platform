//! A live run of a real job on one real EC2 machine, as the service would run it.
//!
//! ```sh
//! ../verifiers/lean/test/live-snapshots.sh /tmp/live      # snapshots and jobs
//! RUNNER_SNAPSHOTS=dir:/tmp/live RUNNER_AWS_INSTANCE=standard \
//!   cargo run --example aws_run -- /tmp/live/jobs/good.json
//! ```
//!
//! It reads `runner/.env` (the AWS credentials, `RUNNER_ID`, `RUNNER_SNAPSHOTS`;
//! variables already set win), runs the job with the full time limit and prints the
//! outcome, the cost and the logs. Costs what the machine costs while it runs (23 ¢/h
//! for `standard`). Like the smoke test, it destroys any machine left over with its
//! `RUNNER_ID` at the end: don't run it as the id of a runner that is running.

use std::time::{Duration, Instant};

use proofexchange_runner::adapters::aws::{AwsInstance, AwsProvider, RunnerId};
use proofexchange_runner::adapters::aws_sdk::{SdkEc2, discover_config, own_public_ip};
use proofexchange_runner::adapters::ssh::OpenSsh;
use proofexchange_runner::contract::Job;
use proofexchange_runner::contract::machine::TIME_LIMIT;
use proofexchange_runner::machines::MachineProvider;
use proofexchange_runner::run::run_once;
use proofexchange_runner::snapshots::SnapshotStore;

fn main() -> Result<(), String> {
    let path = std::env::args().nth(1).ok_or("usage: aws_run <job.json>")?;
    let env = concat!(env!("CARGO_MANIFEST_DIR"), "/.env");
    dotenvy::from_path(env).map_err(|e| format!("cannot read {env}: {e}"))?;
    tokio::runtime::Runtime::new()
        .map_err(|e| e.to_string())?
        .block_on(run(&path))
}

fn var(name: &str) -> Result<String, String> {
    std::env::var(name).map_err(|_| format!("{name} is not set"))
}

async fn run(path: &str) -> Result<(), String> {
    let text = std::fs::read_to_string(path).map_err(|e| format!("{path}: {e}"))?;
    let job: Job = serde_json::from_str(&text).map_err(|e| format!("{path}: {e}"))?;
    let aws = aws_config::load_from_env().await;
    let snapshots = SnapshotStore::from_spec(&var("RUNNER_SNAPSHOTS")?, &aws)?;
    let ec2 = SdkEc2::new(&aws);
    let my_ip = own_public_ip().await?;
    let runner_id = RunnerId::new(&var("RUNNER_ID")?)?;
    let mut config = discover_config(&ec2, format!("{my_ip}/32"), runner_id)
        .await
        .map_err(|e| e.0)?;
    config.instance = match std::env::var("RUNNER_AWS_INSTANCE").as_deref() {
        Ok("standard") => AwsInstance::STANDARD,
        Ok("free-plan") | Err(_) => AwsInstance::FREE_PLAN,
        Ok(other) => return Err(format!("RUNNER_AWS_INSTANCE {other:?} is unknown")),
    };
    config.boot_timeout = Duration::from_secs(900);
    eprintln!("{:?}, region from .env, ssh from {my_ip}", config.instance);
    let provider = AwsProvider::new(ec2, OpenSsh, config).map_err(|e| e.to_string())?;

    let started = Instant::now();
    let outcome = run_once(&job, &provider, &snapshots, TIME_LIMIT).await;
    eprintln!("run took {:?}", started.elapsed());
    match &outcome {
        Ok(r) => {
            for (name, log) in &r.logs {
                eprintln!("===== {name}\n{}", log.trim_end());
            }
            eprintln!(
                "result: {:?} / {} ({}), machine {}, cost {} cents, destroy error: {:?}",
                r.outcome.verdict,
                r.outcome.reason,
                r.outcome.message,
                r.machine_id,
                r.cost_cents,
                r.destroy_error
            );
        }
        Err(e) => eprintln!(
            "infrastructure error: {}, cost {} cents",
            e.error, e.cost_cents
        ),
    }

    let leftover = provider.list_machines().await.map_err(|e| e.0)?;
    eprintln!("machines left over: {leftover:?}");
    for id in &leftover {
        let _ = provider.destroy(id).await;
    }
    if !leftover.is_empty() {
        return Err(format!(
            "machines were left over (now destroyed): {leftover:?}"
        ));
    }
    outcome.map(|_| ()).map_err(|e| e.error.0)
}
