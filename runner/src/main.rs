//! Starts the runner service. Configuration comes from the environment:
//!
//! - `RUNNER_API_KEY` (required): the platform's key, at least 32 characters.
//! - `RUNNER_DATABASE` (default `sqlite://runner.db`): the run state.
//! - `RUNNER_ADDR` (default `127.0.0.1:8090`).
//! - `RUNNER_MAX_CONCURRENT_RUNS` (default 4).
//! - `RUNNER_SNAPSHOTS` (required): where the submission snapshots are,
//!   `s3://<bucket>` (production; the AWS variables below) or `dir:<path>`
//!   (development: `<path>/snapshots/<bundleSha256>.bundle`).
//! - `RUNNER_PROVIDER`:
//!   - `aws`: one EC2 machine per run. Credentials and region come from the usual
//!     AWS variables (`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_REGION`).
//!     - `RUNNER_ID` (required): this runner's name, 1 to 32 of `a-z0-9-`. Its
//!       machines carry it as a tag, and it only ever lists and destroys machines
//!       with its own (pen-test N1).
//!     - `RUNNER_AWS_INSTANCE`: `free-plan` (default for now: m7i-flex.large,
//!       2 vCPUs, 7 GB) or `standard` (F-003's machine: m7i.xlarge, 4 vCPUs, 16 GB).
//!     - `RUNNER_AWS_SSH_CIDR`: where the runner connects to its machines from
//!       (default: this machine's public IPv4 address, `/32`).
//!   - `docker`: the local Docker daemon, for development only. It needs
//!     `RUNNER_ALLOW_UNISOLATED=1`, and release builds refuse it altogether.

use std::env;
use std::error::Error;
use std::sync::Arc;

use proofexchange_runner::adapters::aws::{AwsInstance, AwsProvider, RunnerId};
use proofexchange_runner::adapters::aws_sdk::{SdkEc2, discover_config, own_public_ip};
use proofexchange_runner::adapters::docker::DockerProvider;
use proofexchange_runner::adapters::ssh::OpenSsh;
use proofexchange_runner::api::router;
use proofexchange_runner::machines::MachineProvider;
use proofexchange_runner::service::{RunnerService, ServiceConfig};
use proofexchange_runner::snapshots::SnapshotStore;
use proofexchange_runner::store::Store;

#[tokio::main]
async fn main() -> Result<(), Box<dyn Error>> {
    let api_key =
        env::var("RUNNER_API_KEY").map_err(|_| "RUNNER_API_KEY is required".to_owned())?;
    if api_key.len() < 32 {
        return Err("RUNNER_API_KEY must be at least 32 characters".into());
    }
    let database = env::var("RUNNER_DATABASE").unwrap_or_else(|_| "sqlite://runner.db".into());
    let addr = env::var("RUNNER_ADDR").unwrap_or_else(|_| "127.0.0.1:8090".into());
    let max_concurrent_runs = match env::var("RUNNER_MAX_CONCURRENT_RUNS") {
        Ok(v) => v
            .parse()
            .map_err(|_| "RUNNER_MAX_CONCURRENT_RUNS must be a number".to_owned())?,
        Err(_) => 4,
    };
    let snapshots = env::var("RUNNER_SNAPSHOTS")
        .map_err(|_| "RUNNER_SNAPSHOTS is required (s3://<bucket> or dir:<path>)".to_owned())?;
    // Loaded once, for the snapshot store and the EC2 adapter (credentials and region
    // from the usual AWS variables; nothing is fetched until they're used).
    let aws = aws_config::load_from_env().await;
    let config = ServiceConfig {
        snapshots: SnapshotStore::from_spec(&snapshots, &aws)?,
        max_concurrent_runs,
        allow_unisolated: env::var("RUNNER_ALLOW_UNISOLATED").is_ok_and(|v| v == "1"),
        ..Default::default()
    };
    let store = Store::open(&database).await?;

    match env::var("RUNNER_PROVIDER").unwrap_or_default().as_str() {
        "aws" => {
            let runner_id = env::var("RUNNER_ID")
                .map_err(|_| "RUNNER_ID is required for the aws provider".to_owned())?;
            let runner_id = RunnerId::new(&runner_id)?;
            let instance = match env::var("RUNNER_AWS_INSTANCE").as_deref() {
                Ok("free-plan") | Err(_) => AwsInstance::FREE_PLAN,
                Ok("standard") => AwsInstance::STANDARD,
                Ok(other) => {
                    return Err(format!(
                        "RUNNER_AWS_INSTANCE {other:?} is unknown (free-plan, standard)"
                    )
                    .into());
                }
            };
            let ssh_from = match env::var("RUNNER_AWS_SSH_CIDR") {
                Ok(cidr) => cidr,
                Err(_) => format!("{}/32", own_public_ip().await?),
            };
            let ec2 = SdkEc2::new(&aws);
            let mut aws = discover_config(&ec2, ssh_from, runner_id).await?;
            aws.instance = instance;
            let provider = AwsProvider::new(ec2, OpenSsh, aws)?;
            serve(provider, store, config, api_key, &addr).await
        }
        // The Docker adapter shares the host kernel. A release build never offers it,
        // so a production binary can't run untrusted jobs on it by a config mistake.
        "docker" if !cfg!(debug_assertions) => {
            Err("RUNNER_PROVIDER=docker is only available in development builds".into())
        }
        "docker" => {
            let provider = DockerProvider::new(env::temp_dir());
            serve(provider, store, config, api_key, &addr).await
        }
        other => Err(format!(
            "RUNNER_PROVIDER {other:?} is not supported (\"aws\", or \"docker\" for development)"
        )
        .into()),
    }
}

async fn serve<P: MachineProvider + 'static>(
    provider: P,
    store: Store,
    config: ServiceConfig,
    api_key: String,
    addr: &str,
) -> Result<(), Box<dyn Error>> {
    let name = provider.name().to_owned();
    let size = provider.machine_size();
    let max = config.max_concurrent_runs;
    let service = RunnerService::new(provider, store, config)?;
    service.start().await?;
    let listener = tokio::net::TcpListener::bind(addr)
        .await
        .map_err(|e| format!("cannot listen on {addr}: {e}"))?;
    eprintln!(
        "runner: listening on {addr} (provider {name}, {size:?}, at most {max} runs at once)"
    );
    axum::serve(listener, router(Arc::clone(&service), api_key))
        .with_graceful_shutdown(async {
            let _ = tokio::signal::ctrl_c().await;
        })
        .await?;
    Ok(())
}
