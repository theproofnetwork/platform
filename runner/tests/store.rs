//! The run state (F-003).

mod common;

use common::{job, pinned};
use proofexchange_runner::store::{Inserted, RunStatus, Store};
use proofexchange_runner::views::RunOutcome;

/// Pen-test Opus L1: once a run has ended, a late `finish` can't change it.
#[tokio::test]
async fn f003_an_ended_run_never_changes_again() {
    let store = Store::open("sqlite::memory:").await.unwrap();
    let Inserted::New(record) = store
        .insert("k", &job("Solution", &pinned()))
        .await
        .unwrap()
    else {
        panic!("new run expected");
    };
    store.start_next().await.unwrap().unwrap();
    store
        .finish(
            &record.id,
            RunStatus::InfrastructureError,
            &RunOutcome::interrupted(7),
        )
        .await
        .unwrap();
    store
        .finish(&record.id, RunStatus::Finished, &RunOutcome::interrupted(1))
        .await
        .unwrap();
    let stored = store.get(&record.id).await.unwrap().unwrap();
    assert_eq!(stored.status, RunStatus::InfrastructureError);
    assert_eq!(stored.outcome, Some(RunOutcome::interrupted(7)));
}
