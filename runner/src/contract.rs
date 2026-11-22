//! The data shapes of F-003: locators (platform.md "Core concepts"), the job a
//! verifier receives, and the files a verifier writes (`sources.json`,
//! `verdict.json`; F-003 "Verifier contract").
//!
//! Everything here arrives from untrusted users or untrusted verifier output.
//! Every string type validates itself when it is deserialized, so an invalid
//! value can't exist inside the runner. The JSON Schemas published in
//! `runner/schemas/` are generated from these same types.

use std::borrow::Cow;
use std::collections::BTreeMap;
use std::sync::LazyLock;
use std::time::Duration;

use regex::Regex;
use schemars::{JsonSchema, Schema, SchemaGenerator, json_schema};
use serde::{Deserialize, Serialize};

/// The fixed machine every run gets for now (F-003, "Running"). Tiers come later.
pub mod machine {
    use super::Duration;
    pub const VCPUS: u32 = 4;
    pub const MEMORY_GB: u32 = 16;
    pub const DISK_GB: u32 = 150;
    /// Processes and threads per step, so a fork bomb can't exhaust the machine (pen-test M1).
    /// Generous: Lean builds use one thread per core plus the checkers.
    pub const PIDS_LIMIT: u32 = 4096;
    pub const TIME_LIMIT: Duration = Duration::from_secs(6 * 60 * 60);
}

/// A validated string type: a pattern, a maximum length, and a schema made from both.
macro_rules! checked_string {
    ($(#[$doc:meta])* $name:ident, pattern: $pattern:expr, max: $max:expr) => {
        $(#[$doc])*
        #[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
        #[serde(try_from = "String", into = "String")]
        pub struct $name(String);

        impl $name {
            pub const PATTERN: &'static str = $pattern;
            pub const MAX_LEN: usize = $max;

            pub fn as_str(&self) -> &str {
                &self.0
            }
        }

        impl TryFrom<String> for $name {
            type Error = ContractError;
            fn try_from(value: String) -> Result<Self, Self::Error> {
                static RE: LazyLock<Regex> = LazyLock::new(|| Regex::new($pattern).expect("valid pattern"));
                if value.chars().count() > $max || !RE.is_match(&value) {
                    return Err(ContractError::Invalid { field: stringify!($name), value: truncate(&value) });
                }
                Ok(Self(value))
            }
        }

        impl TryFrom<&str> for $name {
            type Error = ContractError;
            fn try_from(value: &str) -> Result<Self, Self::Error> {
                Self::try_from(value.to_owned())
            }
        }

        impl From<$name> for String {
            fn from(value: $name) -> String {
                value.0
            }
        }

        impl std::fmt::Display for $name {
            fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str(&self.0)
            }
        }

        impl JsonSchema for $name {
            fn schema_name() -> Cow<'static, str> {
                stringify!($name).into()
            }
            fn json_schema(_: &mut SchemaGenerator) -> Schema {
                json_schema!({ "type": "string", "pattern": $pattern, "maxLength": $max })
            }
        }
    };
}

checked_string!(
    /// A repository on github.com over https, for information: where the verifier's
    /// source is. Nothing is ever fetched from it during a run.
    RepoUrl,
    pattern: r"^https://github\.com(?::443)?/[A-Za-z0-9._~%/-]+$",
    max: 500
);
checked_string!(
    /// A full git object id: SHA-1 (40 hex) or SHA-256 (64 hex) repositories.
    CommitId, pattern: r"^(?:[0-9a-f]{40}|[0-9a-f]{64})$", max: 64
);
checked_string!(
    /// A sha256 digest in lowercase hex.
    Sha256, pattern: r"^[0-9a-f]{64}$", max: 64
);
checked_string!(
    /// A Lean module or theorem name. Conservative on purpose: no whitespace, quotes,
    /// shell metacharacters or path separators, so a name can never change the
    /// meaning of a file path or a command line. ASCII only, so a lookalike letter
    /// (Cyrillic і for Latin i) can't point a market at a different theorem, and so
    /// every accepted module name also passes leanvfy's own check (pen-test Opus M4).
    LeanName, pattern: r"^[A-Za-z_][A-Za-z0-9_'!?]*(?:\.[A-Za-z_][A-Za-z0-9_'!?]*)*$", max: 200
);
checked_string!(
    /// A folder inside a repository, e.g. `verifiers/lean`. No `..`, no leading slash.
    RepoFolder, pattern: r"^[A-Za-z0-9_-][A-Za-z0-9._-]*(?:/[A-Za-z0-9_-][A-Za-z0-9._-]*)*$", max: 200
);
checked_string!(
    /// A container image pinned by content, never by tag: `name@sha256:…` (a registry
    /// digest) or a bare local image id `sha256:…` (local development).
    PinnedImage, pattern: r"^(?:[a-z0-9][a-z0-9._/:-]*@)?sha256:[0-9a-f]{64}$", max: 300
);
checked_string!(
    /// A stable, lower_snake_case reason code.
    ReasonCode, pattern: r"^[a-z][a-z0-9_]{0,63}$", max: 64
);

/// A submission the platform stored as a git bundle in the snapshot store when it was
/// submitted, so it can't disappear with the author's repository. Named by
/// `bundleSha256` in the store.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Snapshot {
    /// The commit in the bundle that is judged.
    pub commit: CommitId,
    /// sha256 over that commit's content (tree digest), fixed when the snapshot was
    /// taken. The verifier recomputes it from the bundle.
    pub sha256: Sha256,
    /// sha256 over the bundle file's bytes: the snapshot's name in the store
    /// (`snapshots/<bundleSha256>.bundle`). The runner refuses bytes that don't match,
    /// so every run of this job sees exactly the same bundle (pen-test round 5, F1).
    pub bundle_sha256: Sha256,
}

/// A commit of a repository, for information (the verifier's source).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GitCommit {
    pub repo_url: RepoUrl,
    pub commit: CommitId,
    /// sha256 over the commit's content, fixed when the locator was created.
    pub sha256: Sha256,
}

/// The challenge: one Lean file, the module `Challenge`, with the definitions and the
/// theorem statement. The platform stores it; the job carries it, so nothing has to
/// be fetched and what the market shows is exactly what is checked.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(try_from = "ChallengeFileFields")]
pub struct ChallengeFile {
    pub content: String,
    pub sha256: Sha256,
}

/// `ChallengeFile` as it arrives, before its checks; its schema is the published one.
#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
#[schemars(rename = "ChallengeFile")]
struct ChallengeFileFields {
    /// The Lean source: 1 to 1,000,000 bytes of UTF-8, no NUL characters. The runner
    /// counts bytes; `maxLength` counts characters, so it is only a loose upper bound
    /// (JSON Schema can't express a byte limit).
    #[schemars(length(min = 1, max = MAX_CHALLENGE_BYTES))]
    content: String,
    /// sha256 over `content`'s UTF-8 bytes; the runner refuses a mismatch.
    sha256: Sha256,
}

impl TryFrom<ChallengeFileFields> for ChallengeFile {
    type Error = ContractError;
    fn try_from(f: ChallengeFileFields) -> Result<Self, Self::Error> {
        if f.content.is_empty() || f.content.len() > MAX_CHALLENGE_BYTES {
            return Err(ContractError::TooLarge(
                "the challenge file (1 to 1,000,000 bytes of UTF-8)",
            ));
        }
        if f.content.contains('\0') {
            return Err(ContractError::Invalid {
                field: "challenge content",
                value: "contains NUL".into(),
            });
        }
        let actual = sha256_hex(f.content.as_bytes());
        if actual != f.sha256.as_str() {
            return Err(ContractError::Invalid {
                field: "challenge sha256",
                value: format!("{} (the content's is {actual})", f.sha256),
            });
        }
        Ok(ChallengeFile {
            content: f.content,
            sha256: f.sha256,
        })
    }
}

/// The largest challenge file.
pub const MAX_CHALLENGE_BYTES: usize = 1_000_000;

/// Lowercase hex sha256.
pub fn sha256_hex(bytes: &[u8]) -> String {
    use sha2::Digest;
    sha2::Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct ChallengeLocator {
    pub file: ChallengeFile,
    /// The theorem in the challenge file that a submission must prove.
    pub theorem: LeanName,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct SubmissionLocator {
    pub snapshot: Snapshot,
    pub module: LeanName,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct VerifierLocator {
    pub git: GitCommit,
    /// The verifier's folder in that repository, e.g. `verifiers/lean`.
    pub folder: RepoFolder,
    /// The image built from that folder at that commit. This is what runs.
    pub image: PinnedImage,
}

/// What the platform sends to `POST /v1/runs`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct Job {
    pub challenge: ChallengeLocator,
    pub submission: SubmissionLocator,
    pub verifier: VerifierLocator,
}

/// The files in the verifier's `/in`. The challenge file is the module `Challenge`.
pub const JOB_FILE: &str = "job.json";
pub const CHALLENGE_FILE: &str = "Challenge.lean";
pub const SUBMISSION_BUNDLE: &str = "submission.bundle";

/// The challenge as the verifier's `job.json` describes it; its content is in
/// `/in/Challenge.lean` (module `Challenge`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct JobFileChallenge {
    pub sha256: Sha256,
    pub theorem: LeanName,
}

/// What the verifier reads from `/in/job.json`. The challenge's content is in
/// `/in/Challenge.lean`, the submission's snapshot in `/in/submission.bundle`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct JobFile {
    pub challenge: JobFileChallenge,
    pub submission: SubmissionLocator,
}

impl Job {
    /// The single-line JSON for `/in/job.json`. serde_json escapes newlines, so it is always one line.
    pub fn job_file_json(&self) -> String {
        let file = JobFile {
            challenge: JobFileChallenge {
                sha256: self.challenge.file.sha256.clone(),
                theorem: self.challenge.theorem.clone(),
            },
            submission: self.submission.clone(),
        };
        serde_json::to_string(&file).expect("a job always serializes")
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum Verdict {
    Passed,
    Rejected,
    CouldntFinish,
}

/// `/out/verdict.json` as the verifier must write it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct VerdictFile {
    pub verdict: Verdict,
    pub reason: ReasonCode,
    #[schemars(length(max = MAX_MESSAGE_CHARS))]
    pub message: String,
    #[schemars(schema_with = "bounded_map")]
    pub hashes: BTreeMap<String, String>,
    #[schemars(schema_with = "bounded_map")]
    pub versions: BTreeMap<String, String>,
}

/// The schema of `hashes` and `versions`, with the limits `VerdictFile::parse` checks.
fn bounded_map(_: &mut SchemaGenerator) -> Schema {
    json_schema!({
        "type": "object",
        "maxProperties": MAX_MAP_ENTRIES,
        "propertyNames": { "maxLength": MAX_MAP_TEXT },
        "additionalProperties": { "type": "string", "maxLength": MAX_MAP_TEXT }
    })
}

/// `/out/sources.json`: the content hashes of what `prepare` unpacked, for the tamper check.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct SourcesFile {
    pub challenge: Sha256,
    pub submission: Sha256,
}

/// Limits on verifier output beyond what the types check; the published schema
/// carries them too.
pub const MAX_MESSAGE_CHARS: usize = 20_000;
pub const MAX_MAP_ENTRIES: usize = 100;
/// Characters per key and per value in `hashes` and `versions`.
pub const MAX_MAP_TEXT: usize = 200;

impl VerdictFile {
    /// Parses and checks untrusted verifier output.
    pub fn parse(raw: &str) -> Result<Self, ContractError> {
        let file: VerdictFile =
            serde_json::from_str(raw).map_err(|e| ContractError::Json(e.to_string()))?;
        if file.message.chars().count() > MAX_MESSAGE_CHARS {
            return Err(ContractError::TooLarge("message"));
        }
        for (name, map) in [("hashes", &file.hashes), ("versions", &file.versions)] {
            let too_long = map
                .iter()
                .any(|(k, v)| k.chars().count() > MAX_MAP_TEXT || v.chars().count() > MAX_MAP_TEXT);
            if map.len() > MAX_MAP_ENTRIES || too_long {
                return Err(ContractError::TooLarge(name));
            }
        }
        Ok(file)
    }
}

impl SourcesFile {
    pub fn parse(raw: &str) -> Result<Self, ContractError> {
        serde_json::from_str(raw).map_err(|e| ContractError::Json(e.to_string()))
    }
}

/// Reasons the runner itself assigns (F-003). Verifiers use their own codes too.
pub mod runner_reasons {
    pub const TIMEOUT: &str = "timeout";
    pub const OUT_OF_MEMORY: &str = "out_of_memory";
    pub const VERIFIER_ERROR: &str = "verifier_error";
    pub const TAMPERED: &str = "tampered";
}

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum ContractError {
    #[error("invalid {field}: {value:?}")]
    Invalid { field: &'static str, value: String },
    #[error("invalid JSON: {0}")]
    Json(String),
    #[error("{0} is too large")]
    TooLarge(&'static str),
}

fn truncate(value: &str) -> String {
    value.chars().take(80).collect()
}
