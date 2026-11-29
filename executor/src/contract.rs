//! The contract with the verification Worker: `contract/*.schema.json`, whose
//! source is `platform/src/lib/contract`. `contract/examples` is tested on both sides.
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// As in the contract (`platform/src/lib/contract`).
pub const MAX_JSON_BYTES: u64 = 1_000_000;
pub const MAX_OUTPUT_BYTES: u64 = 50_000_000_000;
/// A step with an archive exits with this to save what it has and be run again.
pub const AGAIN: u8 = 75;
pub const MAX_IMAGE_BYTES: u64 = 10_000_000_000;
/// Of what a node says it has, the Worker takes so many, the most recently used first.
pub const MAX_HELD_IMAGES: usize = 64;
pub const MAX_HELD_TREES: usize = 256;

/// What a node asks for work with (`LeaseRequest`): what it has unpacked, so that it gets a job
/// that needs it. Only to choose a job: whatever it is given is checked by its hash all the same.
#[derive(Debug, Default, Serialize)]
pub struct Held {
    /// Images, by digest.
    pub images: Vec<String>,
    /// Directories that steps read, by the hash of what was downloaded (`cache.rs`).
    pub trees: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Lease {
    pub job_id: String,
    pub lease_no: u64,
    pub token: String,
    pub paid_for_ms: u64,
    pub resources: Resources,
    pub steps: Vec<Step>,
    pub params: serde_json::Map<String, serde_json::Value>,
    /// What comes from outside the group, by reference.
    pub inputs: BTreeMap<String, Input>,
    /// Our copies of images, by the image's digest.
    #[serde(default)]
    pub images: BTreeMap<String, Copy>,
    /// Outputs other groups need.
    pub keep: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Copy {
    pub url: String,
    pub sha256: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(untagged)]
pub enum Input {
    /// `tree`: a packed directory.
    Stored {
        url: String,
        sha256: String,
        tree: bool,
    },
    Value {
        value: serde_json::Value,
    },
}

#[derive(Debug, Clone, Deserialize)]
pub struct StepInput {
    pub from: String,
    /// Below `/in`.
    pub r#as: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Archive {
    pub url: String,
    pub sha256: String,
    pub bytes: u64,
    /// Nothing is missing, so nothing is run.
    pub complete: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Step {
    pub name: String,
    /// All steps of a lease are of one group.
    pub group: String,
    pub image: String,
    pub command: Vec<String>,
    #[serde(default)]
    pub inputs: Vec<StepInput>,
    #[serde(default)]
    pub outputs: Vec<Output>,
    pub limits: Limits,
    #[serde(default)]
    pub check: bool,
    /// Matters to the verdict, which isn't decided here.
    #[serde(default)]
    pub untrusted: bool,
    pub reject_on_failure: Option<String>,
    /// The item of a fan-out.
    pub item: Option<serde_json::Value>,
    /// Of a step that makes one, as it is so far.
    pub archive: Option<Archive>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Output {
    pub name: String,
    pub max_bytes: u64,
    /// Reported with its value.
    #[serde(default)]
    pub json: bool,
    /// A directory.
    #[serde(default)]
    pub tree: bool,
    /// A directory that is kept and only gets more files.
    #[serde(default)]
    pub grows: bool,
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Limits {
    pub pids: u64,
    pub seconds: Option<u64>,
}

/// What a group runs on. Each step may use all of it.
#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Resources {
    pub cpus: u32,
    pub memory_mb: u64,
    pub disk_mb: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Limit {
    Memory,
    Disk,
    Pids,
    Output,
    Time,
    /// Asked to save what it had, as the account's quota was nearly used up.
    Quota,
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
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub value: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub has: Option<Vec<String>>,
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
    /// How long it ran, without what comes before and after.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ms: Option<u64>,
    /// What else the node spent time on since the last step, in words.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub took: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Report {
    pub steps: Vec<StepReport>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FetchLease {
    pub fetch_id: String,
    pub lease_no: u64,
    pub token: String,
    pub leased_for_ms: u64,
    pub repo_url: String,
    pub commit: String,
    pub keep_file: Option<String>,
    /// The repository at this commit is stored already: only what is kept is read from it.
    #[serde(default)]
    pub bundle: Option<StoredBundle>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StoredBundle {
    pub url: String,
    pub sha256: String,
    pub bytes: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case", rename_all_fields = "camelCase")]
pub enum FetchReport {
    Fetched {
        sha256: String,
        bundle_sha256: String,
        bytes: u64,
        kept_file: Option<String>,
        /// How many lines the tree's text files have (`inspect.pl` says which count). Optional in the
        /// contract: a node from before it sends none, and the platform counts the kept file instead.
        #[serde(skip_serializing_if = "Option::is_none")]
        line_count: Option<u64>,
        /// The browsable copy of the tree's text files (`inspect.pl`, #148), uploaded before. Optional in the
        /// contract: a node from before it sends none, and pages say no browsable copy was kept.
        #[serde(skip_serializing_if = "Option::is_none")]
        sources: Option<Digest>,
        /// The path of the commit's first submodule (#176), whose content isn't in the bundle. Optional in the
        /// contract: absent when there is none; a node from before it refused such a commit.
        #[serde(skip_serializing_if = "Option::is_none")]
        submodule: Option<String>,
    },
    Refused {
        error: &'static str,
    },
}

impl FetchReport {
    pub fn refused(error: &'static str) -> Self {
        Self::Refused { error }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ImageLease {
    pub image: String,
    pub lease_no: u64,
    pub token: String,
    pub leased_for_ms: u64,
}

impl ImageLease {
    pub fn check(&self) -> anyhow::Result<()> {
        crate::images::digest_of(&self.image)?;
        anyhow::ensure!(self.leased_for_ms <= 86_400_000, "too long a lease");
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ImageReport {
    Copied { sha256: String, bytes: u64 },
    Refused { error: &'static str },
}

impl ImageReport {
    pub fn refused(error: &'static str) -> Self {
        Self::Refused { error }
    }
}

impl FetchLease {
    /// The host of `https://<host>[:443]/<path>`, and nothing else.
    pub fn host(&self) -> anyhow::Result<&str> {
        let rest = self
            .repo_url
            .strip_prefix("https://")
            .ok_or_else(|| anyhow::anyhow!("not https"))?;
        let (authority, path) = rest.split_once('/').ok_or_else(|| anyhow::anyhow!("no path"))?;
        let host = authority.strip_suffix(":443").unwrap_or(authority);
        let plain = |c: char| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '.' || c == '-';
        anyhow::ensure!(
            is_host(host) && host.len() <= 253 && !host.starts_with('-') && host.chars().all(plain),
            "not a host"
        );
        anyhow::ensure!(
            path.chars().all(|c| c.is_ascii_alphanumeric() || "._~%/-".contains(c)) && path.len() <= 400,
            "not a path"
        );
        Ok(host)
    }

    pub fn check(&self) -> anyhow::Result<()> {
        self.host()?;
        anyhow::ensure!(is_id(&self.fetch_id), "not a fetch id");
        anyhow::ensure!(self.leased_for_ms <= 86_400_000, "too long a lease");
        let hex = |s: &str| s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b));
        anyhow::ensure!(
            matches!(self.commit.len(), 40 | 64) && hex(&self.commit),
            "not a commit"
        );
        let keep = self.keep_file.as_deref().unwrap_or_default();
        anyhow::ensure!(
            keep.len() <= 500 && !keep.contains('\0') && !keep.starts_with('-'),
            "not a file"
        );
        if let Some(bundle) = &self.bundle {
            anyhow::ensure!(is_sha256(&bundle.sha256), "not a bundle");
        }
        Ok(())
    }
}

/// A name in the contract. They become file names, so they are checked here too.
pub fn is_name(s: &str) -> bool {
    let mut chars = s.chars();
    chars.next().is_some_and(|c| c.is_ascii_lowercase())
        && s.len() <= 32
        && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_')
}

/// A step as it runs: its name, and `-<index>` for one item of a fan-out.
pub fn is_instance(s: &str) -> bool {
    let Some((name, index)) = s.split_once('-') else {
        return is_name(s);
    };
    let plain = index == "0" || !index.starts_with('0');
    is_name(name) && plain && (1..=3).contains(&index.len()) && index.bytes().all(|b| b.is_ascii_digit())
}

/// `job.<input>` or `<step>.<output>`.
pub fn is_ref(s: &str) -> bool {
    s.split_once('.').is_some_and(|(a, b)| is_instance(a) && is_name(b))
}

impl Lease {
    /// The Worker checks manifests already. What this node turns into paths and
    /// arguments it checks again, so a broken Worker can't reach the node's files.
    pub fn check(&self) -> anyhow::Result<()> {
        anyhow::ensure!(is_id(&self.job_id), "not a job id");
        // Nothing sensible is larger, and larger ones could overflow.
        let r = &self.resources;
        anyhow::ensure!(
            (1..=64).contains(&r.cpus) && r.memory_mb <= 1_048_576 && r.disk_mb <= 1_048_576,
            "too many resources"
        );
        anyhow::ensure!(
            self.paid_for_ms <= 86_400_000 && self.steps.len() <= 32 && self.inputs.len() <= 1024,
            "too large a lease"
        );
        anyhow::ensure!(
            self.inputs.keys().chain(&self.keep).all(|r| is_ref(r)),
            "bad references"
        );
        for input in self.inputs.values() {
            if let Input::Stored { sha256, .. } = input {
                anyhow::ensure!(is_sha256(sha256), "bad input hash");
            }
        }
        for (digest, copy) in &self.images {
            anyhow::ensure!(is_sha256(digest) && is_sha256(&copy.sha256), "bad image hash");
        }
        for step in &self.steps {
            anyhow::ensure!(is_instance(&step.name) && step.name != "job", "bad step name");
            anyhow::ensure!(
                step.inputs.iter().all(|i| is_ref(&i.from) && is_ref(&i.r#as)),
                "bad step input"
            );
            anyhow::ensure!(step.outputs.iter().all(|o| is_name(&o.name)), "bad step output");
            anyhow::ensure!(!step.command.is_empty(), "no command");
            anyhow::ensure!(
                step.limits.pids <= 32_768 && step.limits.seconds.is_none_or(|s| s <= 86_400),
                "bad limits"
            );
            anyhow::ensure!(
                step.outputs.iter().all(|o| o.max_bytes <= MAX_OUTPUT_BYTES),
                "too large an output"
            );
            crate::images::digest_of(&step.image)?;
        }
        Ok(())
    }
}

fn is_id(s: &str) -> bool {
    s.len() == 36 && s.chars().all(|c| c.is_ascii_hexdigit() || c == '-')
}

/// A name with a top-level domain: no address in any notation, and nothing local.
fn is_host(host: &str) -> bool {
    let labels: Vec<_> = host.split('.').collect();
    let top = labels
        .last()
        .is_some_and(|t| t.len() >= 2 && t.chars().all(|c| c.is_ascii_lowercase()));
    labels.len() >= 2 && labels.iter().all(|l| !l.is_empty()) && top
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
        let held = Held {
            images: vec!["a".repeat(64)],
            trees: vec!["b".repeat(64), "c".repeat(64)],
        };
        let text = include_str!("../../contract/examples/lease-request.json");
        assert_eq!(
            serde_json::to_value(&held).unwrap(),
            serde_json::from_str::<serde_json::Value>(text).unwrap()
        );
    }

    #[test]
    fn says_no_more_of_what_it_has_than_the_worker_takes() {
        let text = include_str!("../../contract/lease-request.schema.json");
        let schema: serde_json::Value = serde_json::from_str(text).unwrap();
        let most = |field: &str| schema["properties"][field]["maxItems"].as_u64().unwrap() as usize;
        assert_eq!((most("images"), most("trees")), (MAX_HELD_IMAGES, MAX_HELD_TREES));
    }

    #[test]
    fn names_cannot_be_paths() {
        for bad in ["", "..", "a/b", "A", "1a", "a-b", "a.b", "ä", &"a".repeat(33)] {
            assert!(!is_name(bad), "{bad}");
        }
        for bad in ["a-", "a-01", "a-1000", "a--1", "-1", "a-1-2", "a-x", "../a-1"] {
            assert!(!is_instance(bad), "{bad}");
        }
        assert!(is_instance("a-0") && is_instance("a-255") && is_ref("a-7.out") && !is_ref("a.b-1"));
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

    #[test]
    fn refuses_numbers_that_make_no_sense() {
        let lease = || -> Lease {
            let text = include_str!("../../contract/examples/lease.json");
            serde_json::from_str(text).unwrap()
        };
        let changes: [fn(&mut Lease); 7] = [
            |l| l.resources.memory_mb = u64::MAX,
            |l| l.resources.disk_mb = u64::MAX,
            |l| l.resources.cpus = 0,
            |l| l.steps[0].limits.pids = u64::MAX,
            |l| l.steps[0].limits.seconds = Some(u64::MAX),
            |l| l.steps[0].outputs[0].max_bytes = u64::MAX,
            |l| l.paid_for_ms = u64::MAX,
        ];
        for (i, change) in changes.iter().enumerate() {
            let mut l = lease();
            l.check().unwrap();
            change(&mut l);
            assert!(l.check().is_err(), "{i}");
        }
    }

    #[test]
    fn takes_https_addresses_only() {
        let lease = |url: &str| FetchLease {
            fetch_id: "7434476e-e70d-4d74-82e0-d2fce96099f0".into(),
            lease_no: 1,
            token: String::new(),
            leased_for_ms: 1,
            repo_url: url.into(),
            commit: "a".repeat(40),
            keep_file: None,
            bundle: None,
        };
        assert_eq!(lease("https://github.com/a/b").host().unwrap(), "github.com");
        assert_eq!(lease("https://github.com:443/a/b").host().unwrap(), "github.com");
        for bad in [
            "http://github.com/a",
            "https://github.com",
            "https://a@github.com/x",
            "https://github.com:22/x",
            "https://[::1]/x",
            "ext::sh -c id",
            "--upload-pack=x",
            "https://-x/y",
            "https://a b/c",
            "https://x/y?z",
            "file:///etc",
            "https:///x",
            "https://127.0.0.1/x",
            "https://2130706433/x",
            "https://0x7f000001/x",
            "https://localhost/x",
            "https://a..bc/x",
            "https://x.y1/z",
        ] {
            assert!(lease(bad).host().is_err(), "{bad}");
        }
        for (commit, keep) in [
            ("a", None),
            (&"A".repeat(40)[..], None),
            (&"a".repeat(40)[..], Some("--output=x")),
        ] {
            let l = FetchLease {
                commit: commit.into(),
                keep_file: keep.map(Into::into),
                ..lease("https://x.yz/z")
            };
            assert!(l.check().is_err(), "{commit} {keep:?}");
        }
        let json = serde_json::to_string(&FetchReport::Fetched {
            sha256: "s".into(),
            bundle_sha256: "b".into(),
            bytes: 1,
            kept_file: None,
            line_count: None,
            sources: None,
            submodule: None,
        });
        assert_eq!(
            json.unwrap(),
            r#"{"kind":"fetched","sha256":"s","bundleSha256":"b","bytes":1,"keptFile":null}"#
        );
        let json = serde_json::to_string(&FetchReport::Fetched {
            sha256: "s".into(),
            bundle_sha256: "b".into(),
            bytes: 1,
            kept_file: None,
            line_count: Some(42),
            sources: None,
            submodule: None,
        });
        assert_eq!(
            json.unwrap(),
            r#"{"kind":"fetched","sha256":"s","bundleSha256":"b","bytes":1,"keptFile":null,"lineCount":42}"#
        );
        let json = serde_json::to_string(&FetchReport::Fetched {
            sha256: "s".into(),
            bundle_sha256: "b".into(),
            bytes: 1,
            kept_file: None,
            line_count: None,
            sources: Some(Digest {
                sha256: "a".into(),
                bytes: 2,
            }),
            submodule: None,
        });
        assert_eq!(
            json.unwrap(),
            r#"{"kind":"fetched","sha256":"s","bundleSha256":"b","bytes":1,"keptFile":null,"sources":{"sha256":"a","bytes":2}}"#
        );
        let json = serde_json::to_string(&FetchReport::Fetched {
            sha256: "s".into(),
            bundle_sha256: "b".into(),
            bytes: 1,
            kept_file: None,
            line_count: None,
            sources: None,
            submodule: Some("vendor/x".into()),
        });
        assert_eq!(
            json.unwrap(),
            r#"{"kind":"fetched","sha256":"s","bundleSha256":"b","bytes":1,"keptFile":null,"submodule":"vendor/x"}"#
        );
    }
}
