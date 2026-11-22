//! Shared test fixtures. Also included by `examples/aws_smoke.rs` (`#[path]`).
#![allow(dead_code)]

use proofexchange_runner::adapters::fake::{FakeBehavior, FakeProvider};
use proofexchange_runner::contract::machine::TIME_LIMIT;
use proofexchange_runner::contract::{Job, ReasonCode, Verdict, VerdictFile, sha256_hex};
use proofexchange_runner::run::{RunError, RunResult, run_once};
use proofexchange_runner::snapshots::SnapshotStore;
use proofexchange_runner::store::{Inserted, RunRecord, Store};
use serde_json::{Value, json};

/// The snapshots every test job names (their content doesn't matter to the fake
/// verifiers; the real one checks the commits' tree digests).
pub const CHALLENGE_BUNDLE: &[u8] = b"challenge bundle";
pub const SUBMISSION_BUNDLE: &[u8] = b"submission bundle";

/// A valid job as JSON; the submission module picks the fake verifier's behavior.
pub fn job_json(module: &str, image: &str) -> Value {
    json!({
        "challenge": {
            "snapshot": { "commit": "a".repeat(40), "sha256": "1".repeat(64), "bundleSha256": sha256_hex(CHALLENGE_BUNDLE) },
            "module": "Challenge",
            "theorem": "Challenge.main"
        },
        "submission": {
            "snapshot": { "commit": "b".repeat(40), "sha256": "2".repeat(64), "bundleSha256": sha256_hex(SUBMISSION_BUNDLE) },
            "module": module
        },
        "verifier": {
            "git": { "repoUrl": "https://github.com/theproofnetwork/proofexchange.org", "commit": "c".repeat(40), "sha256": "3".repeat(64) },
            "folder": "verifiers/fake",
            "image": image
        }
    })
}

pub fn job(module: &str, image: &str) -> Job {
    serde_json::from_value(job_json(module, image)).expect("valid test job")
}

pub fn pinned() -> String {
    format!(
        "ghcr.io/theproofnetwork/fake-verifier@sha256:{}",
        "d".repeat(64)
    )
}

pub fn verdict(verdict: Verdict, reason: &str) -> VerdictFile {
    VerdictFile {
        verdict,
        reason: ReasonCode::try_from(reason).unwrap(),
        message: "test".into(),
        hashes: Default::default(),
        versions: [("fake".to_owned(), "1".to_owned())].into(),
    }
}

/// A memory store holding the test jobs' two snapshots.
pub fn snapshots() -> SnapshotStore {
    let store = SnapshotStore::memory();
    store.insert(CHALLENGE_BUNDLE.to_vec());
    store.insert(SUBMISSION_BUNDLE.to_vec());
    store
}

/// A fake provider whose verifier always passes.
pub fn passing() -> FakeProvider {
    FakeProvider::always(FakeBehavior::Verdict(verdict(Verdict::Passed, "ok")))
}

/// The test job ("Solution") on `provider`, with the full time limit.
pub async fn run_default(
    provider: &impl proofexchange_runner::machines::MachineProvider,
) -> Result<RunResult, RunError> {
    run_once(
        &job("Solution", &pinned()),
        provider,
        &snapshots(),
        TIME_LIMIT,
    )
    .await
}

/// A run with idempotency key `key` that the dispatcher has taken (status running).
pub async fn running_record(store: &Store, key: &str) -> RunRecord {
    let Inserted::New(record) = store
        .insert(key, &job("Solution", &pinned()))
        .await
        .unwrap()
    else {
        panic!("new run expected");
    };
    store.start_next().await.unwrap().unwrap();
    record
}
