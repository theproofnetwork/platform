//! Starts the runner service. Configuration comes from the environment:
//!
//! - `RUNNER_API_KEY` (required): the platform's key.
//! - `RUNNER_DATABASE` (default `sqlite://runner.db`): the run state.
//! - `RUNNER_ADDR` (default `127.0.0.1:8090`).
//! - `RUNNER_PROVIDER`: only `docker` is wired up so far (AWS next). Docker needs
//!   `RUNNER_ALLOW_UNISOLATED=1`, because it may only run trusted test verifiers,
//!   and it is refused in release builds altogether.
//! - `RUNNER_MAX_CONCURRENT_RUNS` (default 4).

use std::env;

use proofexchange_runner::adapters::docker::DockerProvider;
use proofexchange_runner::api::router;
use proofexchange_runner::service::{RunnerService, ServiceConfig};
use proofexchange_runner::store::Store;

#[tokio::main]
async fn main() -> Result<(), String> {
    let api_key =
        env::var("RUNNER_API_KEY").map_err(|_| "RUNNER_API_KEY is required".to_owned())?;
    if api_key.len() < 32 {
        return Err("RUNNER_API_KEY must be at least 32 characters".into());
    }
    let database = env::var("RUNNER_DATABASE").unwrap_or_else(|_| "sqlite://runner.db".into());
    let addr = env::var("RUNNER_ADDR").unwrap_or_else(|_| "127.0.0.1:8090".into());
    let provider = env::var("RUNNER_PROVIDER").unwrap_or_default();
    let allow_unisolated = env::var("RUNNER_ALLOW_UNISOLATED").is_ok_and(|v| v == "1");
    let max_concurrent_runs = match env::var("RUNNER_MAX_CONCURRENT_RUNS") {
        Ok(v) => v
            .parse()
            .map_err(|_| "RUNNER_MAX_CONCURRENT_RUNS must be a number".to_owned())?,
        Err(_) => 4,
    };

    let store = Store::open(&database).await.map_err(|e| e.to_string())?;
    let config = ServiceConfig {
        max_concurrent_runs,
        allow_unisolated,
        ..Default::default()
    };
    let service = match provider.as_str() {
        // The Docker adapter shares the host kernel. A release build never offers it,
        // so a production binary can't run untrusted jobs on it by a config mistake.
        "docker" if !cfg!(debug_assertions) => {
            return Err("RUNNER_PROVIDER=docker is only available in development builds".into());
        }
        "docker" => RunnerService::new(DockerProvider::new(env::temp_dir()), store, config)?,
        other => {
            return Err(format!(
                "RUNNER_PROVIDER {other:?} is not supported (only \"docker\" so far; AWS is next)"
            ));
        }
    };
    service.start().await.map_err(|e| e.to_string())?;

    let listener = tokio::net::TcpListener::bind(&addr)
        .await
        .map_err(|e| format!("cannot listen on {addr}: {e}"))?;
    eprintln!(
        "runner: listening on {addr} (provider {provider}, at most {max_concurrent_runs} runs at once)"
    );
    axum::serve(listener, router(service, api_key))
        .with_graceful_shutdown(async {
            let _ = tokio::signal::ctrl_c().await;
        })
        .await
        .map_err(|e| e.to_string())
}
