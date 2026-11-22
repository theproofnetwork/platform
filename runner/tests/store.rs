//! The run state (F-003).

mod common;

use common::running_record;
use proofexchange_runner::store::{RunStatus, Store};
use proofexchange_runner::views::RunOutcome;

/// Pen-test Opus L1: once a run has ended, a late `finish` can't change it.
#[tokio::test]
async fn f003_an_ended_run_never_changes_again() {
    let store = Store::open("sqlite::memory:").await.unwrap();
    let record = running_record(&store, "k").await;
    store
        .finish(&record.id, &RunOutcome::interrupted(7))
        .await
        .unwrap();
    store
        .finish(&record.id, &RunOutcome::interrupted(1))
        .await
        .unwrap();
    let stored = store.get(&record.id).await.unwrap().unwrap();
    assert_eq!(stored.status, RunStatus::InfrastructureError);
    assert_eq!(stored.outcome, Some(RunOutcome::interrupted(7)));
}
