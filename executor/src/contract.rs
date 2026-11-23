//! The contract with the verification Worker: `contract/*.schema.json`, whose
//! source is `platform/src/lib/contract`. `contract/examples` is tested on both sides.
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Lease {
    pub job_id: String,
    pub lease_no: u64,
    pub token: String,
    pub paid_for_ms: u64,
    pub manifest: Manifest,
    pub params: serde_json::Map<String, serde_json::Value>,
    pub inputs: BTreeMap<String, Input>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Input {
    pub url: String,
    pub sha256: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Manifest {
    pub version: u32,
    pub name: String,
    pub inputs: Vec<String>,
    pub steps: Vec<Step>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Step {
    pub name: String,
    pub image: String,
    pub command: Vec<String>,
    #[serde(default)]
    pub inputs: Vec<String>,
    #[serde(default)]
    pub outputs: Vec<Output>,
    pub limits: Limits,
    #[serde(default)]
    pub check: bool,
    /// Matters to the verdict, which isn't decided here.
    #[serde(default)]
    pub untrusted: bool,
    pub reject_on_failure: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Output {
    pub name: String,
    pub max_bytes: u64,
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Limits {
    pub cpus: u32,
    pub memory_mb: u64,
    pub disk_mb: u64,
    pub pids: u64,
    pub seconds: Option<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Limit {
    Memory,
    Disk,
    Pids,
    Output,
    Time,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum End {
    Exited { code: u8 },
    Limit { limit: Limit },
    SandboxError { message: String },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Status {
    Accept,
    Reject,
    Decline,
    Fault,
}

/// A check's `verdict.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CheckVerdict {
    pub status: Status,
    pub reason: String,
    #[serde(default)]
    pub message: String,
}

impl CheckVerdict {
    /// Parses what a verifier wrote. Anything the Worker would refuse is no verdict.
    pub fn parse(bytes: &[u8]) -> Option<Self> {
        let verdict: Self = serde_json::from_slice(bytes).ok()?;
        (is_name(&verdict.reason) && verdict.message.encode_utf16().count() <= 20_000).then_some(verdict)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Digest {
    pub sha256: String,
    pub bytes: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MadeOutput {
    pub name: String,
    pub sha256: String,
    pub bytes: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StepReport {
    pub step: String,
    pub end: End,
    pub outputs: Vec<MadeOutput>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub verdict: Option<CheckVerdict>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub log: Option<Digest>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Report {
    pub steps: Vec<StepReport>,
}

/// A name in the contract. They become file names, so they are checked here too.
pub fn is_name(s: &str) -> bool {
    let mut chars = s.chars();
    chars.next().is_some_and(|c| c.is_ascii_lowercase())
        && s.len() <= 32
        && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_')
}

/// `job.<input>` or `<step>.<output>`.
pub fn is_ref(s: &str) -> bool {
    s.split_once('.').is_some_and(|(a, b)| is_name(a) && is_name(b))
}

impl Lease {
    /// The Worker checks manifests already. What this node turns into paths and
    /// arguments it checks again, so a broken Worker can't reach the node's files.
    pub fn check(&self) -> anyhow::Result<()> {
        let m = &self.manifest;
        anyhow::ensure!(m.version == 1, "unknown manifest version");
        anyhow::ensure!(
            self.job_id.len() == 36 && self.job_id.chars().all(|c| c.is_ascii_hexdigit() || c == '-'),
            "not a job id"
        );
        anyhow::ensure!(
            m.inputs.iter().all(|i| is_name(i) && self.inputs.contains_key(i)),
            "bad inputs"
        );
        for input in self.inputs.values() {
            anyhow::ensure!(is_sha256(&input.sha256), "bad input hash");
        }
        for step in &m.steps {
            anyhow::ensure!(is_name(&step.name) && step.name != "job", "bad step name");
            anyhow::ensure!(step.inputs.iter().all(|i| is_ref(i)), "bad step input");
            anyhow::ensure!(step.outputs.iter().all(|o| is_name(&o.name)), "bad step output");
            anyhow::ensure!(!step.command.is_empty(), "no command");
            crate::images::digest_of(&step.image)?;
        }
        Ok(())
    }
}

pub fn is_sha256(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_shared_examples() {
        let lease: Lease = serde_json::from_str(include_str!("../../contract/examples/lease.json")).unwrap();
        lease.check().unwrap();
        let text = include_str!("../../contract/examples/report.json");
        let report: Report = serde_json::from_str(text).unwrap();
        let again = serde_json::to_value(&report).unwrap();
        assert_eq!(again, serde_json::from_str::<serde_json::Value>(text).unwrap());
    }

    #[test]
    fn names_cannot_be_paths() {
        for bad in ["", "..", "a/b", "A", "1a", "a-b", "a.b", "ä", &"a".repeat(33)] {
            assert!(!is_name(bad), "{bad}");
        }
        assert!(is_name("a1_b") && is_ref("job.x") && !is_ref("job") && !is_ref("a.b.c") && !is_ref("../x.y"));
    }

    #[test]
    fn refuses_verdicts_the_worker_would_refuse() {
        assert!(CheckVerdict::parse(br#"{"status":"accept","reason":"ok"}"#).is_some());
        for bad in [
            &br#"{"status":"passed","reason":"ok"}"#[..],
            br#"{"status":"accept","reason":"Not A Name"}"#,
            br#"{"status":"accept","reason":"ok","extra":1}"#,
            br#"{"status":"accept"}"#,
            b"",
            b"\xff",
        ] {
            assert!(CheckVerdict::parse(bad).is_none());
        }
        let long = format!(
            r#"{{"status":"accept","reason":"ok","message":"{}"}}"#,
            "x".repeat(20_001)
        );
        assert!(CheckVerdict::parse(long.as_bytes()).is_none());
    }

    #[test]
    fn checks_a_lease_before_using_it() {
        let text = include_str!("../../contract/examples/lease.json");
        for (from, to) in [
            (r#""name": "build""#, r#""name": "../build""#),
            (r#""name": "export""#, r#""name": "../../etc/passwd""#),
            (r#""job.submission""#, r#""job/../../x.y""#),
            ("busybox@sha256:", "busybox:latest#"),
            (
                "7434476e-e70d-4d74-82e0-d2fce96099f0",
                "../../../../../../../../../../../../",
            ),
        ] {
            assert!(text.contains(from));
            let changed = text.replace(from, to);
            let refused = match serde_json::from_str::<Lease>(&changed) {
                Ok(lease) => lease.check().is_err(),
                Err(_) => true,
            };
            assert!(refused, "{to}");
        }
    }
}
