//! Fetch mode, with the second half in the real sandbox. The first half, which
//! needs a network and root, is played by the git on this machine, except in
//! `reaches_one_host_only`. Needs `EXECUTOR_TEST_RUNSC` and `EXECUTOR_TEST_GIT_ROOTFS`.
use executor::api::Api;
use executor::contract::{End, FetchLease, Limits, Resources, StoredBundle};
use executor::fetch::Fetcher;
use executor::files::sha256_hex;
use executor::images::TOOLS;
use executor::images::{Images, digest_of};
use executor::net::Allow;
use executor::runsc::Runsc;
use executor::sandbox::{Run, Sandbox};
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::Instant;

struct Half {
    real: Runsc,
    repo: PathBuf,
    /// What the fetching half ends with, instead of fetching.
    end: Option<End>,
    saw: Mutex<Vec<(String, Allow)>>,
}

impl Sandbox for Half {
    fn run(&self, run: &Run, stop: &dyn Fn() -> bool) -> Option<End> {
        self.saw.lock().unwrap().push((run.name.clone(), run.network.clone()));
        if run.name == "inspect" {
            return self.real.run(run, stop);
        }
        if let Some(end) = &self.end {
            return Some(end.clone());
        }
        git(
            &self.repo,
            &[
                "bundle",
                "create",
                "--quiet",
                run.out.join("bundle").to_str().unwrap(),
                "refs/heads/snapshot",
            ],
        );
        Some(End::Exited { code: 0 })
    }
}

fn git(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .current_dir(dir)
        .args([
            "-c",
            "user.name=t",
            "-c",
            "user.email=t@t.test",
            "-c",
            "commit.gpgsign=false",
            "-c",
            "protocol.file.allow=always",
        ])
        .args(args)
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8(out.stdout).unwrap().trim().into()
}

/// The reference digest, as `verifiers/lean/scripts/tree-digest.sh` defines it. A submodule's record has its commit id.
fn digest(repo: &Path) -> String {
    let script = r#"git ls-tree -r -z snapshot | while IFS= read -r -d "" e; do t=$(printf "\t"); m="${e%%"$t"*}"; p="${e#*"$t"}"; set -- $m;
        if [ "$1" = 160000 ]; then s=$3; else s=$(git cat-file blob "$3" | sha256sum | cut -d" " -f1); fi;
        printf "%s %s %s\0" "$1" "$s" "$p"; done | sha256sum | cut -d" " -f1"#;
    let out = Command::new("bash")
        .arg("-c")
        .arg(script)
        .current_dir(repo)
        .output()
        .unwrap();
    String::from_utf8(out.stdout).unwrap().trim().into()
}

/// What a Worker was asked.
type Calls = Arc<Mutex<Vec<(String, Vec<u8>)>>>;

/// Serves `bundle` as the stored bundle.
fn worker(bundle: Vec<u8>) -> (String, Calls) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let calls = Calls::default();
    let (seen, base) = (calls.clone(), url.clone());
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let mut reader = BufReader::new(stream.unwrap());
            let (mut first, mut length) = (String::new(), 0);
            reader.read_line(&mut first).unwrap();
            loop {
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                if line.trim().is_empty() {
                    break;
                }
                if let Some(v) = line.to_lowercase().strip_prefix("content-length:") {
                    length = v.trim().parse().unwrap();
                }
            }
            let mut body = vec![0; length];
            reader.read_exact(&mut body).unwrap();
            let path = first.split(' ').nth(1).unwrap_or_default().to_string();
            let answer = if path.ends_with("/upload") {
                let body: serde_json::Value = serde_json::from_slice(&body).unwrap();
                let bytes = body["file"]["bytes"].as_u64().unwrap();
                // The browsable copy (#148) goes to its own place, so a test can tell it from the bundle.
                let put = if body["of"] == "sources" { "put-sources" } else { "put" };
                format!(r#"{{"url":"{base}/{put}","headers":{{"content-length":"{bytes}"}}}}"#).into_bytes()
            } else if path == "/bundle" {
                bundle.clone()
            } else {
                b"{}".to_vec()
            };
            seen.lock().unwrap().push((path, body));
            let stream = reader.get_mut();
            let _ = write!(
                stream,
                "HTTP/1.1 200 x\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
                answer.len()
            );
            let _ = stream.write_all(&answer);
        }
    });
    (url, calls)
}

struct Setup {
    dir: tempfile::TempDir,
    runsc: PathBuf,
    rootfs: PathBuf,
}

fn setup() -> Option<Setup> {
    Some(Setup {
        runsc: std::env::var_os("EXECUTOR_TEST_RUNSC")?.into(),
        rootfs: std::env::var_os("EXECUTOR_TEST_GIT_ROOTFS")?.into(),
        dir: tempfile::tempdir().unwrap(),
    })
}

macro_rules! setup {
    () => {
        match setup() {
            Some(s) => s,
            None => return eprintln!("skipped: no sandbox"),
        }
    };
}

impl Setup {
    fn repo(&self, fill: impl Fn(&Path)) -> PathBuf {
        let repo = self.dir.path().join("repo");
        fs::create_dir(&repo).unwrap();
        git(&repo, &["init", "--quiet", "-b", "snapshot"]);
        fill(&repo);
        git(&repo, &["add", "-A"]);
        git(&repo, &["commit", "--quiet", "-m", "x"]);
        repo
    }

    fn sandbox(&self, repo: &Path, end: Option<End>) -> Half {
        let real = Runsc {
            binary: self.runsc.clone(),
            work: self.dir.path().join("runsc"),
        };
        fs::create_dir_all(&real.work).unwrap();
        Half {
            real,
            repo: repo.into(),
            end,
            saw: Mutex::default(),
        }
    }

    /// Returns the report and the bundle that was uploaded.
    fn fetch(&self, half: &Half, commit: &str, keep: Option<&str>) -> (Option<serde_json::Value>, Option<Vec<u8>>) {
        let (report, bundle, _) = self.fetch_all(half, commit, keep);
        (report, bundle)
    }

    /// And the browsable copy that was uploaded after the bundle (#148).
    #[allow(clippy::type_complexity)]
    fn fetch_all(
        &self,
        half: &Half,
        commit: &str,
        keep: Option<&str>,
    ) -> (Option<serde_json::Value>, Option<Vec<u8>>, Option<Vec<u8>>) {
        let ((report, bundle), (sources, _)) = self.fetch_stored(half, commit, keep, Vec::new());
        (report, bundle, sources)
    }

    /// The same, with `bundle` as the stored bundle unless it is empty; and the browsable copy and what the
    /// Worker was asked.
    #[allow(clippy::type_complexity)]
    fn fetch_stored(
        &self,
        half: &Half,
        commit: &str,
        keep: Option<&str>,
        bundle: Vec<u8>,
    ) -> (
        (Option<serde_json::Value>, Option<Vec<u8>>),
        (Option<Vec<u8>>, Vec<String>),
    ) {
        let stored = (!bundle.is_empty()).then(|| (sha256_hex(&bundle), bundle.len() as u64));
        let (url, calls) = worker(bundle);
        let images = Images {
            dir: self.dir.path().join("images"),
            crane: "/bin/false".into(),
            max_bytes: 1,
            sandbox: half,
        };
        fs::create_dir_all(&images.dir).unwrap();
        let unpacked = images.dir.join(digest_of(TOOLS).unwrap());
        if !unpacked.exists() {
            std::os::unix::fs::symlink(&self.rootfs, unpacked).unwrap();
        }
        let api = Api::new(&url, "t", true).unwrap();
        let lease = FetchLease {
            fetch_id: "7434476e-e70d-4d74-82e0-d2fce96099f0".into(),
            lease_no: 1,
            token: "t".into(),
            leased_for_ms: 100_000,
            repo_url: "https://github.com/example/x".into(),
            commit: commit.into(),
            keep_file: keep.map(Into::into),
            bundle: stored.map(|(sha256, bytes)| StoredBundle {
                url: format!("{url}/bundle"),
                sha256,
                bytes,
            }),
        };
        Fetcher {
            api: &api,
            images: &images,
            sandbox: half,
            work: self.dir.path(),
        }
        .run(&lease, Instant::now())
        .unwrap();
        let calls = calls.lock().unwrap();
        let find = |end: &str| calls.iter().find(|(p, _)| p.ends_with(end)).map(|(_, b)| b.clone());
        let report =
            find("/report").map(|b| serde_json::from_slice::<serde_json::Value>(&b).unwrap()["report"].clone());
        (
            (report, find("/put")),
            (find("/put-sources"), calls.iter().map(|(p, _)| p.clone()).collect()),
        )
    }
}

#[test]
fn copies_a_repository_with_the_reference_digest() {
    let s = setup!();
    let repo = s.repo(|r| {
        fs::create_dir(r.join("dir")).unwrap();
        fs::write(r.join("dir/A.lean"), "theorem x : True := sorry\n").unwrap();
        fs::write(r.join("odd name\n.txt"), [0u8, 255, 10]).unwrap();
        fs::write(r.join("empty"), "").unwrap();
        fs::write(r.join("large"), vec![7u8; 300_000]).unwrap();
        fs::write(r.join(".gitattributes"), "* ident text eol=crlf\n").unwrap();
        std::os::unix::fs::symlink("/etc/passwd", r.join("link")).unwrap();
        Command::new("chmod")
            .args(["+x"])
            .arg(r.join("empty"))
            .status()
            .unwrap();
    });
    let commit = git(&repo, &["rev-parse", "HEAD"]);
    let half = s.sandbox(&repo, None);
    let (report, bundle, sources) = s.fetch_all(&half, &commit, Some("dir/A.lean"));
    let (report, bundle, sources) = (report.unwrap(), bundle.unwrap(), sources.unwrap());
    assert_eq!(report["kind"], "fetched");
    assert_eq!(report["sha256"], digest(&repo));
    assert_eq!(report["keptFile"], "theorem x : True := sorry\n");
    // A.lean, .gitattributes and `large` (no newline: one line); not the binary file, the empty one or the link.
    assert_eq!(report["lineCount"], 3);
    assert_eq!(report["bundleSha256"], sha256_hex(&bundle));
    // The browsable copy (#148): uploaded after the bundle, its hash reported; a tar whose first member is the index.
    assert_eq!(report["sources"]["sha256"], sha256_hex(&sources));
    assert_eq!(report["sources"]["bytes"], sources.len());
    assert_eq!(&sources[..20], b"qedmarket-index.json");
    assert_eq!(sources.len() % 512, 0);
    let text = String::from_utf8_lossy(&sources);
    assert!(
        text.contains(r#"{"path":"dir/A.lean","mode":"100644","bytes":26,"at":"#),
        "{text}"
    );
    assert!(
        text.contains(r#"{"path":"link","mode":"120000","bytes":11,"why":"link"}"#),
        "{text}"
    );
    assert!(
        text.contains(r#"{"path":"odd name\n.txt","mode":"100644","bytes":3,"why":"binary"}"#),
        "{text}"
    );
    assert!(text.contains("theorem x : True := sorry\n"), "{text}");
    let saw = half.saw.lock().unwrap();
    assert!(matches!(&saw[0], (n, Allow::Https(ips)) if n == "fetch" && !ips.is_empty()));
    assert_eq!(saw[1], ("inspect".into(), Allow::Nothing));
}

/// #126: a challenge and a submission on one commit keep different files. The second fetch
/// reads its file from the bundle the first stored, and neither fetches nor uploads it.
#[test]
fn reads_a_stored_bundle_and_uploads_no_bundle() {
    let s = setup!();
    let repo = s.repo(|r| fs::write(r.join("B.lean"), "theorem b : True := trivial\n").unwrap());
    let commit = git(&repo, &["rev-parse", "HEAD"]);
    let bundle = s.dir.path().join("stored.bundle");
    git(
        &repo,
        &[
            "bundle",
            "create",
            "--quiet",
            bundle.to_str().unwrap(),
            "refs/heads/snapshot",
        ],
    );
    let bundle = fs::read(bundle).unwrap();
    // Were the repository fetched, this would end it.
    let half = s.sandbox(
        &repo,
        Some(End::SandboxError {
            message: "fetched".into(),
        }),
    );
    let ((report, uploaded), (_, asked)) = s.fetch_stored(&half, &commit, Some("B.lean"), bundle.clone());
    let report = report.unwrap();
    assert_eq!(report["kind"], "fetched");
    assert_eq!(report["sha256"], digest(&repo));
    assert_eq!(report["keptFile"], "theorem b : True := trivial\n");
    assert_eq!(report["bundleSha256"], sha256_hex(&bundle));
    assert_eq!(report["bytes"], bundle.len());
    assert!(uploaded.is_none());
    // Only the browsable copy (#148) may still be uploaded, never the bundle again.
    assert!(asked.iter().all(|p| !p.ends_with("/put")), "{asked:?}");
    let saw: Vec<String> = half.saw.lock().unwrap().iter().map(|(n, _)| n.clone()).collect();
    assert_eq!(saw, ["inspect"]);
}

/// A stored bundle whose bytes aren't those the lease names is never read: the node failed.
#[test]
fn a_stored_bundle_with_another_hash_is_not_taken() {
    let s = setup!();
    let repo = s.repo(|r| fs::write(r.join("a"), "a").unwrap());
    let commit = git(&repo, &["rev-parse", "HEAD"]);
    let half = s.sandbox(&repo, None);
    let (url, calls) = worker(b"not this".to_vec());
    let images = Images {
        dir: s.dir.path().join("images"),
        crane: "/bin/false".into(),
        max_bytes: 1,
        sandbox: &half,
    };
    fs::create_dir_all(&images.dir).unwrap();
    std::os::unix::fs::symlink(&s.rootfs, images.dir.join(digest_of(TOOLS).unwrap())).unwrap();
    let api = Api::new(&url, "t", true).unwrap();
    let lease = FetchLease {
        fetch_id: "7434476e-e70d-4d74-82e0-d2fce96099f0".into(),
        lease_no: 1,
        token: "t".into(),
        leased_for_ms: 100_000,
        repo_url: "https://github.com/example/x".into(),
        commit,
        keep_file: None,
        bundle: Some(StoredBundle {
            url: format!("{url}/bundle"),
            sha256: "a".repeat(64),
            bytes: 8,
        }),
    };
    let fetcher = Fetcher {
        api: &api,
        images: &images,
        sandbox: &half,
        work: s.dir.path(),
    };
    fetcher.run(&lease, Instant::now()).unwrap();
    let calls = calls.lock().unwrap();
    let paths: Vec<&str> = calls.iter().map(|(p, _)| p.as_str()).collect();
    assert!(paths.iter().any(|p| p.ends_with("/failed")), "{paths:?}");
    assert!(!paths.iter().any(|p| p.ends_with("/report")), "{paths:?}");
    assert!(half.saw.lock().unwrap().is_empty());
}

#[test]
fn keeps_no_link_and_nothing_that_is_not_there() {
    let s = setup!();
    let repo = s.repo(|r| std::os::unix::fs::symlink("/etc/passwd", r.join("link")).unwrap());
    let commit = git(&repo, &["rev-parse", "HEAD"]);
    for keep in ["link", "missing", "../x", "$(id)"] {
        let (report, _) = s.fetch(&s.sandbox(&repo, None), &commit, Some(keep));
        assert_eq!(report.unwrap()["keptFile"], serde_json::Value::Null, "{keep}");
    }
}

/// #176: a submodule is copied as it is, without its content. It is in the digest by its commit id, counts no
/// lines, isn't in the browsable copy, and its path is reported, as challenges and submissions refuse them.
#[test]
fn copies_submodules_without_their_content() {
    let s = setup!();
    let other = s.dir.path().join("other");
    fs::create_dir(&other).unwrap();
    git(&other, &["init", "--quiet"]);
    git(&other, &["commit", "--quiet", "--allow-empty", "-m", "x"]);
    let inner = git(&other, &["rev-parse", "HEAD"]);
    let repo = s.repo(|r| {
        fs::write(r.join("A.lean"), "theorem x : True := trivial\n").unwrap();
        git(
            r,
            &["submodule", "--quiet", "add", other.to_str().unwrap(), "vendor/sub"],
        );
    });
    let commit = git(&repo, &["rev-parse", "HEAD"]);
    let (report, bundle, sources) = s.fetch_all(&s.sandbox(&repo, None), &commit, None);
    let (report, sources) = (report.unwrap(), sources.unwrap());
    assert_eq!(report["kind"], "fetched");
    assert!(bundle.is_some());
    assert_eq!(report["sha256"], digest(&repo));
    assert_eq!(report["submodule"], "vendor/sub");
    // A.lean and .gitmodules (three lines).
    assert_eq!(report["lineCount"], 4);
    let text = String::from_utf8_lossy(&sources);
    assert!(text.contains(r#""path":".gitmodules""#), "{text}");
    assert!(!text.contains(r#"{"path":"vendor/sub""#), "{text}");
    assert!(!text.contains(&inner), "{text}");
}

/// Without a submodule, the report says none.
#[test]
fn reports_no_submodule_when_there_is_none() {
    let s = setup!();
    let repo = s.repo(|r| fs::write(r.join("a"), "a").unwrap());
    let commit = git(&repo, &["rev-parse", "HEAD"]);
    let (report, _) = s.fetch(&s.sandbox(&repo, None), &commit, None);
    assert!(report.unwrap().get("submodule").is_none());
}

#[test]
fn a_bundle_with_another_commit_is_not_taken() {
    let s = setup!();
    let repo = s.repo(|r| fs::write(r.join("a"), "a").unwrap());
    let (report, bundle) = s.fetch(&s.sandbox(&repo, None), &"a".repeat(40), None);
    assert!(report.is_none() && bundle.is_none());
}

#[test]
fn says_why_a_repository_was_refused() {
    let s = setup!();
    let repo = s.repo(|r| fs::write(r.join("a"), "a").unwrap());
    let commit = git(&repo, &["rev-parse", "HEAD"]);
    for (end, error) in [
        (End::Exited { code: 10 }, "repository_unreachable"),
        (End::Exited { code: 11 }, "commit_not_found"),
        (
            End::Limit {
                limit: executor::contract::Limit::Disk,
            },
            "repository_too_large",
        ),
    ] {
        let (report, _) = s.fetch(&s.sandbox(&repo, Some(end)), &commit, None);
        assert_eq!(report.unwrap()["error"], error);
    }
    // Our failure: no report.
    let broken = End::SandboxError { message: "x".into() };
    assert!(s.fetch(&s.sandbox(&repo, Some(broken)), &commit, None).0.is_none());
}

/// As root, with a network: the real first half.
#[test]
fn reaches_one_host_only() {
    let s = setup!();
    // SAFETY: geteuid can't fail.
    if unsafe { libc::geteuid() } != 0 || std::env::var_os("EXECUTOR_TEST_NETWORK").is_none() {
        return eprintln!("skipped: not root, or no network");
    }
    let sandbox = Runsc {
        binary: s.runsc.clone(),
        work: s.dir.path().join("runsc"),
    };
    fs::create_dir_all(&sandbox.work).unwrap();
    let go = |script: &str, allow: Allow| {
        let out = s.dir.path().join("o");
        let _ = fs::remove_dir_all(&out);
        fs::create_dir(&out).unwrap();
        let file = s.dir.path().join("script");
        let _ = fs::remove_file(&file);
        fs::write(&file, script).unwrap();
        let run = Run {
            name: "t".into(),
            rootfs: s.rootfs.clone(),
            command: vec!["/bin/bash".into(), "/in/script".into()],
            inputs: vec![("script".into(), file)],
            out,
            log: s.dir.path().join("log"),
            max_log_bytes: 10_000,
            limits: Limits {
                pids: 100,
                seconds: Some(60),
            },
            resources: Resources {
                cpus: 1,
                memory_mb: 512,
                disk_mb: 100,
            },
            network: allow,
            hosts: None,
        };
        (
            sandbox.run(&run, &|| false).unwrap(),
            fs::read_to_string(&run.log).unwrap_or_default(),
        )
    };
    let probe = "for a in 1.1.1.1/443 1.0.0.1/443 1.1.1.1/80 169.254.169.254/80 10.200.77.1/22 10.77.0.2/53 8.8.8.8/53; do \
        timeout 4 bash -c \"exec 3<>/dev/tcp/$a\" 2>/dev/null && echo OPEN $a; done; true";
    let (end, log) = go(probe, Allow::Https(vec!["1.1.1.1".parse().unwrap()]));
    assert_eq!((end, log.trim()), (End::Exited { code: 0 }, "OPEN 1.1.1.1/443"));
    let (_, log) = go(probe, Allow::Nothing);
    assert_eq!(log.trim(), "");
    // And nothing is left of it.
    let left = Command::new("ip").args(["netns", "list"]).output().unwrap();
    assert!(!String::from_utf8_lossy(&left.stdout).contains("pxfetch"));
    let repo = s.repo(|r| fs::write(r.join("a"), "a").unwrap());
    let _ = repo;

    // A real repository, end to end.
    let half = Both(Runsc {
        binary: s.runsc.clone(),
        work: s.dir.path().join("runsc2"),
    });
    fs::create_dir_all(&half.0.work).unwrap();
    let (url, calls) = worker(Vec::new());
    let images = Images {
        dir: s.dir.path().join("images2"),
        crane: "/bin/false".into(),
        max_bytes: 1,
        sandbox: &half,
    };
    fs::create_dir_all(&images.dir).unwrap();
    std::os::unix::fs::symlink(&s.rootfs, images.dir.join(digest_of(TOOLS).unwrap())).unwrap();
    let api = Api::new(&url, "t", true).unwrap();
    let lease = |commit: &str, repo: &str| FetchLease {
        fetch_id: "7434476e-e70d-4d74-82e0-d2fce96099f0".into(),
        lease_no: 1,
        token: "t".into(),
        leased_for_ms: 200_000,
        repo_url: repo.into(),
        commit: commit.into(),
        keep_file: Some("README".into()),
        bundle: None,
    };
    let fetcher = Fetcher {
        api: &api,
        images: &images,
        sandbox: &half,
        work: s.dir.path(),
    };
    let hello = "https://github.com/octocat/Hello-World";
    fetcher
        .run(
            &lease("7fd1a60b01f91b314f59955a4e4d4e80d8edf11d", hello),
            Instant::now(),
        )
        .unwrap();
    fetcher.run(&lease(&"a".repeat(40), hello), Instant::now()).unwrap();
    fetcher
        .run(
            &lease(&"a".repeat(40), "https://github.com/octocat/no-such-repository-here"),
            Instant::now(),
        )
        .unwrap();
    let calls = calls.lock().unwrap();
    let reports: Vec<serde_json::Value> = calls
        .iter()
        .filter(|(p, _)| p.ends_with("/report"))
        .map(|(_, b)| serde_json::from_slice::<serde_json::Value>(b).unwrap()["report"].clone())
        .collect();
    assert_eq!(reports.len(), 3, "{reports:?}");
    assert_eq!(reports[0]["kind"], "fetched", "{reports:?}");
    assert_eq!(reports[0]["keptFile"], "Hello World!\n");
    assert_eq!(reports[1]["error"], "commit_not_found", "{reports:?}");
    assert_eq!(reports[2]["error"], "repository_unreachable", "{reports:?}");
}

struct Both(Runsc);

impl Sandbox for Both {
    fn run(&self, run: &Run, stop: &dyn Fn() -> bool) -> Option<End> {
        self.0.run(run, stop)
    }
}
