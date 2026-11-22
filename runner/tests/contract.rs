//! F-003 "Verifier contract": locators and verifier output are untrusted input.

mod common;

use std::path::Path;

use proofexchange_runner::contract::{
    Job, MAX_MAP_ENTRIES, MAX_MAP_TEXT, MAX_MESSAGE_CHARS, SourcesFile, Verdict, VerdictFile,
};
use proofexchange_runner::schemas::published;
use proptest::prelude::*;
use serde_json::{Value, json};

/// The test job as JSON, with the Lean verifier's folder (the values don't matter here).
fn job_json() -> Value {
    let mut j = common::job_json(
        "Solution",
        &format!(
            "ghcr.io/theproofnetwork/lean-verifier@sha256:{}",
            "d".repeat(64)
        ),
    );
    j["verifier"]["folder"] = json!("verifiers/lean");
    j
}

fn parse(value: Value) -> Result<Job, serde_json::Error> {
    serde_json::from_value(value)
}

#[test]
fn f003_contract_accepts_a_well_formed_job() {
    parse(job_json()).expect("valid job");
}

#[test]
fn f003_contract_accepts_github_repositories_with_or_without_port_443() {
    for url in [
        "https://github.com/x/y",
        "https://github.com:443/group/repo.git",
    ] {
        let mut j = job_json();
        j["verifier"]["git"]["repoUrl"] = json!(url);
        parse(j).unwrap_or_else(|e| panic!("{url}: {e}"));
    }
}

#[test]
fn f003_contract_accepts_ascii_lean_names_and_local_image_ids() {
    let mut j = job_json();
    j["submission"]["module"] = json!("Solution.Main_thm'");
    j["challenge"]["theorem"] = json!("Challenge.riemann_hypothesis");
    j["verifier"]["image"] = json!(format!("sha256:{}", "e".repeat(64)));
    parse(j).expect("valid job");
}

type Mutation = fn(&mut Value);

#[test]
fn f003_contract_rejects_untrusted_input() {
    let cases: Vec<(&str, Mutation)> = vec![
        ("an http repository", |j| {
            j["verifier"]["git"]["repoUrl"] = json!("http://github.com/x/y")
        }),
        ("a lookalike (Cyrillic) letter in the theorem name", |j| {
            j["challenge"]["theorem"] = json!("r\u{0456}emann_hypothesis")
        }),
        ("a non-ASCII module name", |j| {
            j["submission"]["module"] = json!("Lösung")
        }),
        ("the metadata address", |j| {
            j["verifier"]["git"]["repoUrl"] = json!("https://169.254.169.254/latest/meta-data")
        }),
        ("a private IP address", |j| {
            j["verifier"]["git"]["repoUrl"] = json!("https://10.0.0.5/x/y")
        }),
        ("an IPv6 address", |j| {
            j["verifier"]["git"]["repoUrl"] = json!("https://[::1]/x/y")
        }),
        ("localhost", |j| {
            j["verifier"]["git"]["repoUrl"] = json!("https://localhost/x/y")
        }),
        ("an internal host name", |j| {
            j["verifier"]["git"]["repoUrl"] = json!("https://metadata.google.internal/x")
        }),
        ("a .local host", |j| {
            j["verifier"]["git"]["repoUrl"] = json!("https://nas.local/x/y")
        }),
        ("a name that resolves to the metadata address", |j| {
            j["verifier"]["git"]["repoUrl"] = json!("https://169.254.169.254.nip.io/x/y")
        }),
        ("another git host", |j| {
            j["verifier"]["git"]["repoUrl"] = json!("https://gitlab.com/x/y")
        }),
        ("a lookalike of github.com", |j| {
            j["verifier"]["git"]["repoUrl"] = json!("https://github.com.evil.example/x/y")
        }),
        ("a port other than 443", |j| {
            j["verifier"]["git"]["repoUrl"] = json!("https://github.com:8080/x/y")
        }),
        ("a repository URL with credentials", |j| {
            j["verifier"]["git"]["repoUrl"] = json!("https://user:pw@github.com/x/y")
        }),
        (
            "a repository URL in a snapshot (snapshots come from our store only)",
            |j| j["submission"]["snapshot"]["repoUrl"] = json!("https://github.com/x/y"),
        ),
        (
            "the old git locator",
            |j| j["submission"]["git"] = json!({ "repoUrl": "https://github.com/x/y", "commit": "b".repeat(40), "sha256": "2".repeat(64) }),
        ),
        (
            "the old challenge file (the challenge is a snapshot)",
            |j| {
                j["challenge"]["file"] =
                    json!({ "content": "theorem x : True := trivial", "sha256": "0".repeat(64) })
            },
        ),
        ("a challenge without a module", |j| {
            j["challenge"].as_object_mut().unwrap().remove("module");
        }),
        ("a challenge module with a lookalike letter", |j| {
            j["challenge"]["module"] = json!("Ch\u{0430}llenge")
        }),
        ("a challenge snapshot without the bundle's hash", |j| {
            j["challenge"]["snapshot"]
                .as_object_mut()
                .unwrap()
                .remove("bundleSha256");
        }),
        ("a repository URL in the challenge's snapshot", |j| {
            j["challenge"]["snapshot"]["repoUrl"] = json!("https://github.com/x/y")
        }),
        ("a short commit id", |j| {
            j["submission"]["snapshot"]["commit"] = json!("abc123")
        }),
        ("an uppercase sha256", |j| {
            j["submission"]["snapshot"]["sha256"] = json!("A".repeat(64))
        }),
        (
            "a snapshot without the bundle's hash (pen-test round 5, F1)",
            |j| {
                j["submission"]["snapshot"]
                    .as_object_mut()
                    .unwrap()
                    .remove("bundleSha256");
            },
        ),
        ("a bundle hash that isn't a sha256", |j| {
            j["submission"]["snapshot"]["bundleSha256"] = json!("../".repeat(20))
        }),
        ("an image pinned by tag", |j| {
            j["verifier"]["image"] = json!("ghcr.io/x/verifier:latest")
        }),
        ("a module name with a space", |j| {
            j["submission"]["module"] = json!("Solution; rm -rf /")
        }),
        ("a module name with a newline", |j| {
            j["submission"]["module"] = json!("Solution\nEOF")
        }),
        ("a theorem name with a quote", |j| {
            j["challenge"]["theorem"] = json!("main'\"$(id)")
        }),
        ("a verifier folder with ..", |j| {
            j["verifier"]["folder"] = json!("verifiers/../etc")
        }),
        ("an absolute verifier folder", |j| {
            j["verifier"]["folder"] = json!("/etc")
        }),
        ("an unknown extra field", |j| {
            j["submission"]["extra"] = json!(1)
        }),
        ("a missing field", |j| {
            j["challenge"].as_object_mut().unwrap().remove("theorem");
        }),
    ];
    for (name, mutate) in cases {
        let mut j = job_json();
        mutate(&mut j);
        assert!(parse(j).is_err(), "should reject {name}");
    }
}

#[test]
fn f003_contract_job_file_holds_only_challenge_and_submission() {
    let job = parse(job_json()).unwrap();
    let file: Value = serde_json::from_str(&job.job_file_json()).unwrap();
    assert_eq!(
        file.as_object().unwrap().keys().collect::<Vec<_>>(),
        vec!["challenge", "submission"]
    );
}

proptest! {
    /// Whatever names pass validation, /in/job.json is a single line.
    #[test]
    fn f003_contract_job_file_is_always_one_line(name in "\\PC{1,40}") {
        let mut j = job_json();
        j["submission"]["module"] = json!(name);
        if let Ok(job) = parse(j) {
            prop_assert!(!job.job_file_json().contains('\n'));
        }
    }

    /// Arbitrary text either fails to parse as a verdict or is a well-formed verdict
    /// file: it then means exactly what it says (it round-trips to the same JSON).
    #[test]
    fn f003_ac9_random_output_is_never_a_verdict(raw in "\\PC{0,200}") {
        if let Ok(v) = VerdictFile::parse(&raw) {
            let parsed: Value = serde_json::from_str(&raw).unwrap();
            prop_assert_eq!(serde_json::to_value(&v).unwrap(), parsed);
        }
    }

    /// Every well-formed verdict file parses and round-trips.
    #[test]
    fn f003_ac9_every_well_formed_verdict_is_read_as_written(
        verdict in prop_oneof![Just("passed"), Just("rejected"), Just("couldnt_finish")],
        reason in "[a-z][a-z0-9_]{0,20}",
        message in "\\PC{0,100}",
    ) {
        let raw = json!({ "verdict": verdict, "reason": reason, "message": message, "hashes": {}, "versions": {} });
        let v = VerdictFile::parse(&raw.to_string()).unwrap();
        prop_assert_eq!(serde_json::to_value(&v).unwrap(), raw);
    }
}

#[test]
fn f003_ac9_verdict_file_must_follow_the_contract() {
    let ok = r#"{"verdict":"rejected","reason":"statement_mismatch","message":"m","hashes":{},"versions":{"lean":"v4"}}"#;
    assert_eq!(VerdictFile::parse(ok).unwrap().verdict, Verdict::Rejected);
    for bad in [
        "",
        r#"{"verdict":"#,
        r#"{"verdict":"rejected"}"#,
        r#"{"verdict":"maybe","reason":"x","message":"","hashes":{},"versions":{}}"#,
        r#"{"verdict":"passed","reason":"Not Snake","message":"","hashes":{},"versions":{}}"#,
        r#"{"verdict":"passed","reason":"ok","message":"","hashes":{},"versions":{},"extra":1}"#,
    ] {
        assert!(VerdictFile::parse(bad).is_err(), "should reject {bad:?}");
    }
    let huge = format!(
        r#"{{"verdict":"passed","reason":"ok","message":"{}","hashes":{{}},"versions":{{}}}}"#,
        "x".repeat(20_001)
    );
    assert!(VerdictFile::parse(&huge).is_err());
    // Code review R13: the limits hold for plain serde_json too, not only for parse.
    assert!(serde_json::from_str::<VerdictFile>(&huge).is_err());
}

#[test]
fn f003_verdict_file_serializes_back_to_the_contract() {
    let v = common::verdict(Verdict::CouldntFinish, "kernel_unsupported");
    let json = serde_json::to_string(&v).unwrap();
    assert_eq!(VerdictFile::parse(&json).unwrap(), v);
}

#[test]
fn f003_sources_file_holds_two_sha256_hashes() {
    let ok = format!(
        r#"{{"challenge":"{}","submission":"{}"}}"#,
        "1".repeat(64),
        "2".repeat(64)
    );
    SourcesFile::parse(&ok).unwrap();
    assert!(SourcesFile::parse(r#"{"challenge":"x","submission":"y"}"#).is_err());
}

/// Code review R12: the published limits are the code's own. (Pen-test round 5, F3,
/// the challenge's byte limit, went away with the challenge file: the challenge is a
/// snapshot now.)
#[test]
fn f003_ac13_published_limits_are_the_codes_limits() {
    // The verdict's maps: what the schema refuses, parse refuses, and the other way round.
    let verdict_schema = jsonschema::validator_for(&published()["verdict.schema.json"]).unwrap();
    let with_hashes = |hashes: Value| json!({ "verdict": "passed", "reason": "ok", "message": "", "hashes": hashes, "versions": {} });
    let too_many: serde_json::Map<String, Value> = (0..=MAX_MAP_ENTRIES)
        .map(|i| (format!("k{i}"), json!("v")))
        .collect();
    let too_long = json!({ "k": "v".repeat(MAX_MAP_TEXT + 1) });
    let fine = json!({ "k": "v".repeat(MAX_MAP_TEXT) });
    for (hashes, ok) in [
        (Value::Object(too_many), false),
        (too_long, false),
        (fine, true),
    ] {
        let v = with_hashes(hashes);
        assert_eq!(verdict_schema.is_valid(&v), ok, "{v}");
        assert_eq!(VerdictFile::parse(&v.to_string()).is_ok(), ok, "{v}");
    }
    let message = &published()["verdict.schema.json"]["properties"]["message"];
    assert_eq!(message["maxLength"], json!(MAX_MESSAGE_CHARS));
}

/// The published schemas in runner/schemas/ are generated from the types above and must
/// not drift. Run with UPDATE_SCHEMAS=1 to rewrite them after changing a type.
#[test]
fn f003_ac13_published_schemas_match_the_code() {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("schemas");
    let update = std::env::var_os("UPDATE_SCHEMAS").is_some();
    if update {
        std::fs::create_dir_all(&dir).unwrap();
    }
    for (file, schema) in published() {
        let generated = serde_json::to_string_pretty(&schema).unwrap() + "\n";
        let path = dir.join(file);
        if update {
            std::fs::write(&path, &generated).unwrap();
        }
        let published = std::fs::read_to_string(&path)
            .unwrap_or_else(|_| panic!("{file} missing; run with UPDATE_SCHEMAS=1"));
        assert_eq!(
            published, generated,
            "{file} is out of date; run with UPDATE_SCHEMAS=1"
        );
    }
}
