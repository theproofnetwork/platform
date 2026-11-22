//! F-003 "Running" and the runner's own rules, with the scripted fake provider.

mod common;

use common::{job, pinned, snapshots, verdict};
use proofexchange_runner::adapters::fake::{FakeBehavior, FakeProvider};
use proofexchange_runner::contract::machine::TIME_LIMIT;
use proofexchange_runner::contract::{Verdict, VerdictFile};
use proofexchange_runner::machines::{MachineProvider, Step};
use proofexchange_runner::run::{RunResult, run_once};
use proofexchange_runner::snapshots::{self, SnapshotStore};
use proptest::prelude::*;

async fn run(behavior: FakeBehavior) -> (RunResult, FakeProvider) {
    let provider = FakeProvider::always(behavior);
    let result = run_once(
        &job("Solution", &pinned()),
        &provider,
        &snapshots(),
        TIME_LIMIT,
    )
    .await
    .expect("no infrastructure failure");
    (result, provider)
}

fn assert_outcome(result: &RunResult, verdict: Verdict, reason: &str) {
    assert_eq!(
        (result.outcome.verdict, result.outcome.reason.as_str()),
        (verdict, reason),
        "{result:?}"
    );
}

#[tokio::test]
async fn f003_running_prepare_then_check_on_one_machine_with_the_job_as_input() {
    let (result, provider) = run(FakeBehavior::Verdict(verdict(Verdict::Passed, "ok"))).await;
    assert_outcome(&result, Verdict::Passed, "ok");
    let calls = provider.calls();
    assert_eq!(
        calls.iter().map(|c| c.step).collect::<Vec<_>>(),
        vec![Step::Prepare, Step::Check]
    );
    assert!(calls.iter().all(|c| c.machine_id == calls[0].machine_id));
    let file: serde_json::Value = serde_json::from_str(&calls[0].job_json).unwrap();
    assert_eq!(file["submission"]["module"], "Solution");
    assert!(
        file.get("verifier").is_none(),
        "the verifier never sees its own locator"
    );
}

#[tokio::test]
async fn f003_ac4_timeouts_and_memory_limits_end_as_couldnt_finish() {
    for step in [Step::Prepare, Step::Check] {
        let (result, _) = run(FakeBehavior::Timeout(step)).await;
        assert_outcome(&result, Verdict::CouldntFinish, "timeout");
        let (result, _) = run(FakeBehavior::OutOfMemory(step)).await;
        assert_outcome(&result, Verdict::CouldntFinish, "out_of_memory");
    }
}

#[tokio::test]
async fn f003_ac9_tampered_content_stops_the_run_before_check() {
    let (result, provider) = run(FakeBehavior::Tampered).await;
    assert_outcome(&result, Verdict::CouldntFinish, "tampered");
    assert!(
        provider.calls().iter().all(|c| c.step == Step::Prepare),
        "check must not run"
    );
}

#[tokio::test]
async fn f003_ac9_a_prepare_without_sources_json_is_a_verifier_error() {
    let (result, provider) = run(FakeBehavior::NoSources).await;
    assert_outcome(&result, Verdict::CouldntFinish, "verifier_error");
    assert!(provider.calls().iter().all(|c| c.step == Step::Prepare));
}

#[tokio::test]
async fn f003_ac11_the_machine_no_longer_exists_after_any_run() {
    for behavior in [
        FakeBehavior::Verdict(verdict(Verdict::Rejected, "statement_mismatch")),
        FakeBehavior::Timeout(Step::Check),
        FakeBehavior::Raw {
            verdict_json: None,
            exit_code: Some(2),
        },
        FakeBehavior::Tampered,
    ] {
        let (_, provider) = run(behavior).await;
        assert_eq!(provider.created().len(), 1);
        assert!(provider.list_machines().await.unwrap().is_empty());
    }
}

#[tokio::test]
async fn f003_ac11_the_machine_is_destroyed_even_when_the_connection_drops() {
    let provider = FakeProvider::always(FakeBehavior::Infrastructure(Some(Step::Check)));
    let error = run_once(
        &job("Solution", &pinned()),
        &provider,
        &snapshots(),
        TIME_LIMIT,
    )
    .await
    .unwrap_err();
    assert!(error.error.0.contains("connection"));
    assert!(provider.list_machines().await.unwrap().is_empty());
}

#[tokio::test]
async fn f003_ac11_a_failed_destroy_is_reported_not_hidden() {
    let provider = FakeProvider::always(FakeBehavior::Verdict(verdict(Verdict::Passed, "ok")));
    provider.fail_destroy("fake-0");
    let result = run_once(
        &job("Solution", &pinned()),
        &provider,
        &snapshots(),
        TIME_LIMIT,
    )
    .await
    .unwrap();
    assert_outcome(&result, Verdict::Passed, "ok");
    assert!(result.destroy_error.is_some());
    assert_eq!(
        provider.list_machines().await.unwrap(),
        vec!["fake-0".to_owned()]
    );
}

#[tokio::test]
async fn f003_ac12_broken_verifiers_give_verifier_error() {
    let rejected = serde_json::to_string(&verdict(Verdict::Rejected, "x")).unwrap();
    for (verdict_json, exit_code) in [
        (None, Some(3)),                                         // crashes
        (None, Some(0)),                                         // writes no verdict.json
        (Some(r#"{"verdict":"#.to_owned()), Some(0)),            // invalid JSON
        (Some(r#"{"verdict":"rejected"}"#.to_owned()), Some(0)), // breaks the contract
        (Some(rejected), Some(1)),                               // valid rejection, but crashed
        (None, None),                                            // killed by a signal
    ] {
        let (result, _) = run(FakeBehavior::Raw {
            verdict_json,
            exit_code,
        })
        .await;
        assert_outcome(&result, Verdict::CouldntFinish, "verifier_error");
    }
}

#[tokio::test]
async fn f003_the_result_reports_logs_and_cost() {
    let (result, _) = run(FakeBehavior::Verdict(verdict(
        Verdict::Rejected,
        "statement_mismatch",
    )))
    .await;
    assert!(result.logs.contains_key("runner/check.log"));
    assert_eq!(
        result.cost_cents,
        FakeProvider::always(FakeBehavior::Tampered).cost_cents(result.duration)
    );
}

proptest! {
    /// Only a well-formed verdict file with exit code 0 can ever produce "rejected".
    #[test]
    fn f003_ac12_a_broken_verifier_never_yields_rejected(raw in proptest::option::of("\\PC{0,120}"), code in 1i32..=255) {
        let rt = tokio::runtime::Runtime::new().unwrap();
        let (result, _) = rt.block_on(run(FakeBehavior::Raw { verdict_json: raw, exit_code: Some(code) }));
        prop_assert_ne!(result.outcome.verdict, Verdict::Rejected);
    }
}

#[test]
fn f003_verdict_file_serializes_back_to_the_contract() {
    let v = verdict(Verdict::CouldntFinish, "kernel_unsupported");
    let json = serde_json::to_string(&v).unwrap();
    assert_eq!(VerdictFile::parse(&json).unwrap(), v);
}

/// The verdict's own hashes, where reported, must match what prepare reported.
#[tokio::test]
async fn f003_a_verdict_about_other_sources_counts_as_tampered() {
    let mut matching = verdict(Verdict::Passed, "ok");
    matching.hashes = [("submission".to_owned(), "2".repeat(64))].into();
    let (result, _) = run(FakeBehavior::Verdict(matching)).await;
    assert_outcome(&result, Verdict::Passed, "ok");

    let mut other = verdict(Verdict::Passed, "ok");
    other.hashes = [("submission".to_owned(), "f".repeat(64))].into();
    let (result, _) = run(FakeBehavior::Verdict(other)).await;
    assert_outcome(&result, Verdict::CouldntFinish, "tampered");
}

/// The job and the challenge's and the submission's snapshots reach the machine's /in,
/// under fixed names, before prepare runs.
#[tokio::test]
async fn f003_the_inputs_are_put_on_the_machine_before_prepare() {
    let (result, provider) = run(FakeBehavior::Verdict(verdict(Verdict::Passed, "ok"))).await;
    assert_outcome(&result, Verdict::Passed, "ok");
    let inputs = provider.inputs();
    let names: Vec<&str> = inputs.iter().map(|(_, name, _)| name.as_str()).collect();
    assert_eq!(names, ["job.json", "challenge.bundle", "submission.bundle"]);
    let job = job("Solution", &pinned());
    assert_eq!(inputs[0].2, job.job_file_json().as_bytes());
    assert_eq!(inputs[1].2, common::CHALLENGE_BUNDLE);
    assert_eq!(inputs[2].2, common::SUBMISSION_BUNDLE);
    assert!(inputs.iter().all(|(m, _, _)| *m == result.machine_id));
}

/// A challenge or submission snapshot that isn't in the store fails the run before any
/// machine exists.
#[tokio::test]
async fn f003_a_missing_snapshot_fails_before_a_machine_is_created() {
    let job = job("Solution", &pinned());
    for (present, missing) in [
        (common::SUBMISSION_BUNDLE, &job.challenge.snapshot),
        (common::CHALLENGE_BUNDLE, &job.submission.snapshot),
    ] {
        let provider = FakeProvider::always(FakeBehavior::Verdict(verdict(Verdict::Passed, "ok")));
        let store = SnapshotStore::memory();
        store.insert(present.to_vec());
        let error = run_once(&job, &provider, &store, TIME_LIMIT)
            .await
            .unwrap_err();
        assert!(
            error.error.0.contains(missing.bundle_sha256.as_str()),
            "{error}"
        );
        assert!(provider.created().is_empty());
        assert_eq!(error.cost_cents, 0, "no machine, no cost");
    }
}

/// Pen-test round 5, F1: other bytes stored under the job's bundle name (an overwrite,
/// a new S3 version) are refused before a machine starts, so every run of a job sees
/// the same bundle.
#[tokio::test]
async fn f003_snapshot_bytes_that_dont_match_the_job_are_refused_before_a_machine_starts() {
    let job = job("Solution", &pinned());
    for swapped in [&job.challenge.snapshot, &job.submission.snapshot] {
        let provider = FakeProvider::always(FakeBehavior::Verdict(verdict(Verdict::Passed, "ok")));
        let store = snapshots();
        let SnapshotStore::Memory(map) = &store else {
            unreachable!()
        };
        map.lock().unwrap().insert(
            snapshots::key(&swapped.bundle_sha256),
            b"another bundle".to_vec(),
        );
        let error = run_once(&job, &provider, &store, TIME_LIMIT)
            .await
            .unwrap_err();
        assert!(error.error.0.contains("hash"), "{error}");
        assert!(provider.created().is_empty());
        assert_eq!(error.cost_cents, 0, "no machine, no cost");
    }
}

/// Code review R5: logs that can't be read leave a note instead of an empty map.
#[tokio::test]
async fn f003_logs_that_cant_be_read_leave_a_note() {
    let (result, _) = run(FakeBehavior::LogsUnreadable).await;
    assert!(
        result.logs["runner/output.log"].contains("can't be read"),
        "{:?}",
        result.logs
    );
}
