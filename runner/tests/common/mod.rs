#![allow(dead_code)]

use proofexchange_runner::contract::{Job, ReasonCode, Verdict, VerdictFile, sha256_hex};
use proofexchange_runner::snapshots::SnapshotStore;
use serde_json::json;

/// The challenge file every test job carries.
pub const CHALLENGE: &str = "theorem Challenge.main : 1 + 1 = 2 := by\n  sorry\n";

/// The submission's snapshot every test job names (its content doesn't matter to the
/// fake verifiers; the real one checks the commit's tree digest).
pub const BUNDLE: &[u8] = b"submission bundle";

/// A valid job whose submission module picks the fake verifier's behavior.
pub fn job(module: &str, image: &str) -> Job {
    serde_json::from_value(json!({
        "challenge": {
            "file": { "content": CHALLENGE, "sha256": sha256_hex(CHALLENGE.as_bytes()) },
            "theorem": "Challenge.main"
        },
        "submission": {
            "snapshot": { "commit": "b".repeat(40), "sha256": "2".repeat(64), "bundleSha256": sha256_hex(BUNDLE) },
            "module": module
        },
        "verifier": {
            "git": { "repoUrl": "https://github.com/theproofnetwork/proofexchange.org", "commit": "c".repeat(40), "sha256": "3".repeat(64) },
            "folder": "verifiers/fake",
            "image": image
        }
    }))
    .expect("valid test job")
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

/// A memory store holding the test jobs' submission snapshot.
pub fn snapshots() -> SnapshotStore {
    let store = SnapshotStore::memory();
    store.insert(BUNDLE.to_vec());
    store
}
