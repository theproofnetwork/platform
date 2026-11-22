//! Accepts runs, starts them in arrival order with at most N at once
//! (F-003-AC12), and records how each ended. After a restart, interrupted runs
//! end as infrastructure errors and leftover machines are destroyed (F-003-AC8).

use std::sync::Arc;
use std::time::Duration;

use tokio::sync::{Notify, Semaphore};

use crate::contract::{Job, machine};
use crate::machines::{InfrastructureError, Isolation, MachineProvider, millis};
use crate::run::run_once;
use crate::snapshots::SnapshotStore;
use crate::store::{Inserted, RunRecord, Store, StoreError};
use crate::views::{InfrastructureErrorView, LimitsView, RunOutcome, RunView};

#[derive(Clone, Debug)]
pub struct ServiceConfig {
    pub max_concurrent_runs: usize,
    /// Both steps of a run together (F-003's six hours).
    pub time_limit: Duration,
    /// Allows a provider without VM isolation. Only for development with trusted test verifiers.
    pub allow_unisolated: bool,
    /// How often leftover machines are swept while no run is active (pen-test Opus H3).
    pub sweep_interval: Duration,
    /// Where the submission snapshots come from.
    pub snapshots: SnapshotStore,
}

impl ServiceConfig {
    /// The defaults around the one setting that has none: where the snapshots are.
    pub fn new(snapshots: SnapshotStore) -> Self {
        Self {
            max_concurrent_runs: 4,
            time_limit: machine::TIME_LIMIT,
            allow_unisolated: false,
            sweep_interval: Duration::from_secs(10 * 60),
            snapshots,
        }
    }
}

/// What the platform sees of a failure on our side; the details are in the runner's log.
pub const INFRASTRUCTURE_ERROR_MESSAGE: &str = "The run failed on the runner's side (machine, connection or snapshot store); the runner's log has the details.";

#[derive(Debug, thiserror::Error)]
pub enum ServiceError {
    #[error(
        "provider {0:?} doesn't isolate runs in their own VM; it may only run trusted test verifiers (allow_unisolated)"
    )]
    Unisolated(&'static str),
    #[error("the idempotency key was already used for a different job")]
    IdempotencyKeyMismatch,
    #[error(transparent)]
    Store(#[from] StoreError),
    /// The first sweep couldn't list the provider's machines (code review R5).
    #[error("the sweep for leftover machines failed: {0}")]
    Sweep(#[from] InfrastructureError),
}

pub struct RunnerService<P: MachineProvider> {
    provider: P,
    store: Store,
    config: ServiceConfig,
    wake: Notify,
    slots: Arc<Semaphore>,
}

impl<P: MachineProvider + 'static> RunnerService<P> {
    pub fn new(
        provider: P,
        store: Store,
        mut config: ServiceConfig,
    ) -> Result<Arc<Self>, ServiceError> {
        if provider.isolation() != Isolation::Vm && !config.allow_unisolated {
            return Err(ServiceError::Unisolated(provider.name()));
        }
        // At least one run at a time; everything below uses the clamped value.
        config.max_concurrent_runs = config.max_concurrent_runs.max(1);
        let slots = Arc::new(Semaphore::new(config.max_concurrent_runs));
        Ok(Arc::new(Self {
            provider,
            store,
            config,
            wake: Notify::new(),
            slots,
        }))
    }

    /// Accepts a run. The same idempotency key returns the same run (F-003-AC10).
    pub async fn submit(
        &self,
        idempotency_key: &str,
        job: &Job,
    ) -> Result<(RunView, bool), ServiceError> {
        match self.store.insert(idempotency_key, job).await? {
            Inserted::New(record) => {
                self.wake.notify_one();
                Ok((RunView::from(&record), true))
            }
            Inserted::Existing(record) if record.job == *job => Ok((RunView::from(&record), false)),
            Inserted::Existing(_) => Err(ServiceError::IdempotencyKeyMismatch),
        }
    }

    pub async fn get(&self, id: &str) -> Result<Option<RunView>, ServiceError> {
        Ok(self.store.get(id).await?.as_ref().map(RunView::from))
    }

    pub fn limits(&self) -> LimitsView {
        let size = self.provider.machine_size();
        LimitsView {
            vcpus: size.vcpus,
            memory_gb: size.memory_gb,
            disk_gb: size.disk_gb,
            time_limit_ms: millis(self.config.time_limit),
            max_cost_cents: self.provider.max_cost_cents(self.config.time_limit),
            max_concurrent_runs: self.config.max_concurrent_runs,
        }
    }

    /// Cleans up after a restart, then starts the dispatcher in the background.
    /// Fails when the first sweep can't list machines: leftovers would go unnoticed.
    pub async fn start(self: &Arc<Self>) -> Result<(), ServiceError> {
        // Their machines ran for an unknown time: count the most they can have cost.
        let max_cost = self.provider.max_cost_cents(self.config.time_limit);
        let interrupted = self.store.fail_interrupted(max_cost).await?;
        if interrupted > 0 {
            eprintln!("runner: {interrupted} interrupted run(s) ended as infrastructure errors");
        }
        self.sweep().await?;
        let service = Arc::clone(self);
        tokio::spawn(async move { service.dispatch().await });
        let service = Arc::clone(self);
        tokio::spawn(async move { service.sweep_periodically().await });
        Ok(())
    }

    /// Sweeps whenever no run is active, holding every slot so none starts meanwhile.
    /// A machine whose destroy failed is removed here at the latest.
    async fn sweep_periodically(self: Arc<Self>) {
        let slots = u32::try_from(self.config.max_concurrent_runs).unwrap_or(u32::MAX);
        loop {
            tokio::time::sleep(self.config.sweep_interval).await;
            if let Ok(_all) = Arc::clone(&self.slots).try_acquire_many_owned(slots) {
                match self.sweep().await {
                    Ok(swept) if !swept.is_empty() => {
                        eprintln!("runner: swept leftover machines {swept:?}");
                    }
                    Ok(_) => {}
                    Err(e) => eprintln!("runner: the sweep couldn't list machines: {e}"),
                }
            }
        }
    }

    /// Destroys every machine the provider still has. Only called while nothing runs.
    /// A failure to list them is returned, never taken for "nothing left" (code
    /// review R5).
    pub async fn sweep(&self) -> Result<Vec<String>, InfrastructureError> {
        let leftover = self.provider.list_machines().await?;
        for id in &leftover {
            if let Err(e) = self.provider.destroy(id).await {
                eprintln!("runner: could not destroy leftover machine {id}: {e}");
            }
        }
        Ok(leftover)
    }

    async fn dispatch(self: Arc<Self>) {
        loop {
            let permit = Arc::clone(&self.slots)
                .acquire_owned()
                .await
                .expect("the semaphore is never closed");
            match self.store.start_next().await {
                Ok(Some(record)) => {
                    let service = Arc::clone(&self);
                    tokio::spawn(async move {
                        service.execute(record).await;
                        drop(permit);
                        service.wake.notify_one();
                    });
                }
                Ok(None) => {
                    drop(permit);
                    self.wake.notified().await;
                }
                Err(e) => {
                    drop(permit);
                    eprintln!("runner: could not read the queue: {e}");
                    tokio::time::sleep(Duration::from_secs(1)).await;
                }
            }
        }
    }

    async fn execute(&self, record: RunRecord) {
        let outcome = match run_once(
            &record.job,
            &self.provider,
            &self.config.snapshots,
            self.config.time_limit,
        )
        .await
        {
            Ok(run) => {
                if let Some(error) = &run.destroy_error {
                    eprintln!(
                        "runner: machine {} not destroyed ({error}); trying once more",
                        run.machine_id
                    );
                    if self.provider.destroy(&run.machine_id).await.is_err() {
                        eprintln!(
                            "runner: machine {} is left over; the periodic sweep removes it",
                            run.machine_id
                        );
                    }
                }
                RunOutcome::finished(&record.job, run)
            }
            Err(failed) => {
                // The details (local paths, AWS error text) stay in the runner's log;
                // the platform gets a short message (pen-test round 5, info).
                eprintln!(
                    "runner: run {} ended with an infrastructure error: {}",
                    record.id, failed.error
                );
                RunOutcome::InfrastructureError(InfrastructureErrorView {
                    message: INFRASTRUCTURE_ERROR_MESSAGE.into(),
                    cost_cents: failed.cost_cents,
                })
            }
        };
        if let Err(e) = self.store.finish(&record.id, &outcome).await {
            eprintln!("runner: could not record the end of run {}: {e}", record.id);
        }
    }
}
