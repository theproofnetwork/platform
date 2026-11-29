//! A job against a Worker that misbehaves, with a sandbox that only records.
use executor::api::Api;
use executor::cache::Cache;
use executor::contract::{Archive, End, Input, Lease, StepInput};
use executor::files::sha256_hex;
use executor::images::Images;
use executor::job::Runner;
use executor::sandbox::{Run, Sandbox};
use std::fs;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

type Calls = Arc<Mutex<Vec<(String, String)>>>;

/// Answers every request with what `answer` says, and remembers it.
/// A whole request, head and body, and where its body starts: `None` if it ended before its head did.
/// All of it is read before answering, or closing with some of it unread resets the connection.
fn read_request(stream: &mut impl Read) -> Option<(Vec<u8>, usize)> {
    let mut data = Vec::new();
    let mut buffer = [0; 4096];
    let body_at = loop {
        let n = stream.read(&mut buffer).unwrap_or(0);
        if n == 0 {
            return None;
        }
        data.extend_from_slice(&buffer[..n]);
        if let Some(i) = data.windows(4).position(|w| w == b"\r\n\r\n") {
            break i + 4;
        }
    };
    let head = String::from_utf8_lossy(&data[..body_at]).to_lowercase();
    let length = head
        .lines()
        .find_map(|l| l.strip_prefix("content-length: "))
        .map_or(0, |v| v.trim().parse::<usize>().unwrap());
    while data.len() < body_at + length {
        let n = stream.read(&mut buffer).unwrap();
        if n == 0 {
            break;
        }
        data.extend_from_slice(&buffer[..n]);
    }
    Some((data, body_at))
}

fn worker(answer: impl Fn(&str) -> (u16, String) + Send + 'static) -> (String, Calls) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let calls: Calls = Default::default();
    let seen = calls.clone();
    let base = url.clone();
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let mut stream = stream.unwrap();
            let Some((data, body_at)) = read_request(&mut stream) else {
                continue;
            };
            let head = String::from_utf8_lossy(&data[..body_at]).to_lowercase();
            let path = head.split(' ').nth(1).unwrap().to_string();
            let (code, body) = answer(&path);
            let body = body.replace("{url}", &base);
            seen.lock()
                .unwrap()
                .push((path, String::from_utf8_lossy(&data[body_at..]).into()));
            let body = match body.strip_prefix("file:") {
                Some(path) => fs::read(path).unwrap(),
                None => body.into_bytes(),
            };
            let _ = write!(
                stream,
                "HTTP/1.1 {code} x\r\netag: \"e{}\"\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
                seen.lock().unwrap().len(),
                body.len()
            );
            let _ = stream.write_all(&body);
        }
    });
    (url, calls)
}

/// Runs "forever" unless told to end, and counts what it was asked to run.
struct Fake {
    ends: Option<End>,
    write: Option<(&'static str, &'static str)>,
    ran: Mutex<Vec<String>>,
    /// What the last step could read at /in.
    saw: Mutex<Vec<(String, String)>>,
}

impl Sandbox for Fake {
    fn run(&self, run: &Run, stop: &dyn Fn() -> bool) -> Option<End> {
        self.ran.lock().unwrap().push(run.name.clone());
        *self.saw.lock().unwrap() = run
            .inputs
            .iter()
            .map(|(n, p)| {
                // Of a directory, its files.
                let list = || {
                    fs::read_dir(p)
                        .unwrap()
                        .map(|e| e.unwrap().file_name().into_string().unwrap())
                };
                let text = if p.is_dir() {
                    list().collect::<Vec<_>>().join(" ")
                } else {
                    fs::read_to_string(p).unwrap()
                };
                (n.clone(), text)
            })
            .collect();
        fs::write(&run.log, "log").unwrap();
        if let Some((name, text)) = self.write {
            let to = run.out.join(name);
            fs::create_dir_all(to.parent().unwrap()).unwrap();
            fs::write(to, text).unwrap();
        }
        let started = Instant::now();
        while self.ends.is_none() {
            if stop() {
                return None;
            }
            assert!(started.elapsed() < Duration::from_secs(20), "nobody stopped it");
            std::thread::sleep(Duration::from_millis(5));
        }
        self.ends.clone()
    }
}

fn fake(ends: Option<End>) -> Fake {
    Fake {
        ends,
        write: None,
        ran: Mutex::default(),
        saw: Mutex::default(),
    }
}

fn run(url: &str, sandbox: &Fake, paid_ms: u64, change: impl Fn(&mut Lease)) -> anyhow::Result<()> {
    run_beating(url, sandbox, paid_ms, change, Duration::from_millis(100))
}

fn run_beating(
    url: &str,
    sandbox: &Fake,
    paid_ms: u64,
    change: impl Fn(&mut Lease),
    heartbeat: Duration,
) -> anyhow::Result<()> {
    run_with(url, sandbox, paid_ms, change, heartbeat)
}

fn run_with(
    url: &str,
    sandbox: &dyn Sandbox,
    paid_ms: u64,
    change: impl Fn(&mut Lease),
    heartbeat: Duration,
) -> anyhow::Result<()> {
    run_in(
        tempfile::tempdir().unwrap().path(),
        url,
        sandbox,
        paid_ms,
        change,
        heartbeat,
    )
}

/// On a node that may have run something before.
fn run_in(
    dir: &std::path::Path,
    url: &str,
    sandbox: &dyn Sandbox,
    paid_ms: u64,
    change: impl Fn(&mut Lease),
    heartbeat: Duration,
) -> anyhow::Result<()> {
    let mut lease: Lease = serde_json::from_str(include_str!("../../contract/examples/lease.json")).unwrap();
    lease.paid_for_ms = paid_ms;
    lease.inputs.insert(
        "job.submission".into(),
        Input::Stored {
            url: format!("{url}/input"),
            sha256: sha256_hex(b"data"),
            tree: false,
        },
    );
    change(&mut lease);
    let digest = executor::images::digest_of(&lease.steps[0].image).unwrap();
    fs::create_dir_all(dir.join("images").join(digest)).unwrap();
    let images = Images {
        dir: dir.join("images"),
        crane: "/bin/false".into(),
        max_bytes: 1,
        sandbox,
    };
    let api = Api::new(url, "t", true).unwrap();
    Runner {
        api: &api,
        images: &images,
        cache: &Cache::open(dir.join("cache")).unwrap(),
        sandbox,
        work: dir,
        heartbeat,
    }
    .run(&lease, Instant::now())
}

fn normal(path: &str) -> (u16, String) {
    match path {
        "/input" => (200, "data".into()),
        "/put" => (200, String::new()),
        p if p.ends_with("/heartbeat") => (200, r#"{"paidForMs":2000}"#.into()),
        p if p.ends_with("/uploads") => (
            200,
            r#"{"uploads":[{"url":"{url}/put","headers":{"content-length":"3"}}]}"#.into(),
        ),
        _ => (200, "{}".into()),
    }
}

/// The same, with this many uploads, whatever their length.
fn normal_for(uploads: usize) -> impl Fn(&str) -> (u16, String) {
    move |p| {
        if p.ends_with("/uploads") {
            let list = vec![r#"{"url":"{url}/put","headers":{}}"#; uploads].join(",");
            return (200, format!(r#"{{"uploads":[{list}]}}"#));
        }
        normal(p)
    }
}

fn called(calls: &Calls, action: &str) -> usize {
    calls
        .lock()
        .unwrap()
        .iter()
        .filter(|(p, _)| p.ends_with(action))
        .count()
}

#[test]
fn stops_when_the_paid_time_ends_though_the_worker_is_gone() {
    let (url, calls) = worker(|p| if p == "/input" { normal(p) } else { (500, String::new()) });
    let started = Instant::now();
    run(&url, &fake(None), 1500, |_| {}).unwrap();
    assert!(started.elapsed() >= Duration::from_millis(1400) && started.elapsed() < Duration::from_secs(4));
    assert_eq!(called(&calls, "/report"), 0);
}

#[test]
fn runs_on_while_it_is_paid_and_stops_when_the_wallet_is_empty() {
    let started = Instant::now();
    let (url, _) = worker(move |p| {
        if p.ends_with("/heartbeat") {
            // Paid up to three seconds in, then no more.
            let left = Duration::from_secs(3).saturating_sub(started.elapsed()).as_millis();
            return (200, format!(r#"{{"paidForMs":{left}}}"#));
        }
        normal(p)
    });
    run(&url, &fake(None), 500, |_| {}).unwrap();
    assert!(started.elapsed() >= Duration::from_millis(2800) && started.elapsed() < Duration::from_secs(6));
}

#[test]
fn stops_at_once_when_the_lease_is_lost() {
    let (url, calls) = worker(|p| {
        if p.ends_with("/heartbeat") {
            (409, String::new())
        } else {
            normal(p)
        }
    });
    let started = Instant::now();
    run(&url, &fake(None), 60_000, |_| {}).unwrap();
    assert!(started.elapsed() < Duration::from_secs(5));
    assert_eq!(called(&calls, "/report"), 0);
}

#[test]
fn reports_what_happened_and_skips_steps_without_their_input() {
    let (url, calls) = worker(normal);
    let sandbox = fake(Some(End::Exited { code: 0 }));
    run(&url, &sandbox, 60_000, |_| {}).unwrap();
    // The build ended well but made no output, so the check has nothing to run on.
    assert_eq!(*sandbox.ran.lock().unwrap(), ["build"]);
    let calls = calls.lock().unwrap();
    let (_, body) = calls.iter().find(|(p, _)| p.ends_with("/report")).unwrap();
    let body = body.replace([' ', '\n'], "");
    assert!(body.contains(r#""step":"build""#) && !body.contains("judge") && !body.contains("\"passed\""));
}

#[test]
fn takes_no_output_of_a_step_that_failed() {
    let (url, calls) = worker(normal);
    let sandbox = Fake {
        write: Some(("export", "x")),
        ..fake(Some(End::Exited { code: 1 }))
    };
    run(&url, &sandbox, 60_000, |_| {}).unwrap();
    assert_eq!(*sandbox.ran.lock().unwrap(), ["build"]);
    let calls = calls.lock().unwrap();
    let (_, body) = calls.iter().find(|(p, _)| p.ends_with("/report")).unwrap();
    let body = body.replace([' ', '\n'], "");
    assert!(body.contains(r#""outputs":[]"#), "{body}");
}

#[test]
fn refuses_an_input_with_another_hash() {
    let (url, calls) = worker(|p| {
        if p == "/input" {
            (200, "other".into())
        } else {
            normal(p)
        }
    });
    let sandbox = fake(Some(End::Exited { code: 0 }));
    assert!(run(&url, &sandbox, 60_000, |_| {}).is_err());
    assert!(sandbox.ran.lock().unwrap().is_empty());
    assert_eq!((called(&calls, "/failed"), called(&calls, "/report")), (1, 0));
}

#[test]
fn runs_nothing_of_a_lease_it_does_not_trust() {
    let (url, calls) = worker(normal);
    let sandbox = fake(Some(End::Exited { code: 0 }));
    assert!(run(&url, &sandbox, 60_000, |l| l.steps[1].name = "../x".into()).is_err());
    assert!(sandbox.ran.lock().unwrap().is_empty());
    assert_eq!(called(&calls, "/failed"), 1);
}

#[test]
fn tries_a_report_again() {
    let tries = Arc::new(Mutex::new(0));
    let (url, calls) = worker(move |p| {
        if p.ends_with("/report") {
            let mut n = tries.lock().unwrap();
            *n += 1;
            return (if *n < 3 { 503 } else { 200 }, "{}".into());
        }
        normal(p)
    });
    run(&url, &fake(Some(End::Exited { code: 0 })), 60_000, |_| {}).unwrap();
    assert_eq!(called(&calls, "/report"), 3);
}

#[test]
fn tells_what_it_made_after_an_outage_that_outlasts_the_paid_time() {
    let started = Instant::now();
    let (url, calls) = worker(move |p| {
        let back = started.elapsed() > Duration::from_millis(1200);
        if back || p == "/input" {
            normal(p)
        } else {
            (503, String::new())
        }
    });
    let sandbox = fake(Some(End::Exited { code: 0 }));
    run_beating(&url, &sandbox, 500, |l| l.keep.clear(), Duration::from_millis(400)).unwrap();
    assert_eq!((called(&calls, "/report"), called(&calls, "/failed")), (1, 0));
}

#[test]
fn tells_of_steps_whose_report_is_refused_that_their_output_is_no_good() {
    for (action, code) in [("/report", "unstorable"), ("/uploads", "too_many_archives")] {
        let tries = Arc::new(Mutex::new(0));
        let (url, calls) = worker(move |p| {
            if p.ends_with(action) {
                let mut n = tries.lock().unwrap();
                *n += 1;
                if *n == 1 {
                    return (400, format!(r#"{{"error":{{"code":"{code}"}}}}"#));
                }
            }
            normal(p)
        });
        run(&url, &fake(Some(End::Exited { code: 0 })), 60_000, |_| {}).unwrap();
        assert_eq!(called(&calls, "/failed"), 0);
        let calls = calls.lock().unwrap();
        let (_, body) = calls.iter().rfind(|(p, _)| p.ends_with("/report")).unwrap();
        let body = body.replace([' ', '\n'], "");
        assert!(
            body.contains(r#""limit":"output""#) && body.contains(r#""outputs":[]"#),
            "{body}"
        );
    }
}

#[test]
fn gives_up_a_job_when_the_worker_takes_its_report_for_no_fault_of_the_steps() {
    for (status, body) in [(400, r#"{"error":{"code":"invalid_body"}}"#), (413, "<html>")] {
        let (url, calls) = worker(move |p| {
            if p.ends_with("/report") {
                (status, body.into())
            } else {
                normal(p)
            }
        });
        assert!(run(&url, &fake(Some(End::Exited { code: 0 })), 60_000, |_| {}).is_err());
        assert_eq!((called(&calls, "/report"), called(&calls, "/failed")), (1, 1));
    }
}

#[test]
fn tells_when_it_can_not_even_begin() {
    let (url, calls) = worker(normal);
    let dir = tempfile::tempdir().unwrap();
    fs::write(dir.path().join("job"), "in the way").unwrap();
    let sandbox = fake(Some(End::Exited { code: 0 }));
    assert!(run_in(dir.path(), &url, &sandbox, 60_000, |_| {}, Duration::from_millis(400)).is_err());
    assert_eq!(called(&calls, "/failed"), 1);
}

#[test]
fn what_steps_make_fits_the_disk_they_pay_for() {
    let (url, calls) = worker(normal);
    let mut sandbox = fake(Some(End::Exited { code: 0 }));
    sandbox.write = Some(("export", "abc"));
    run(&url, &sandbox, 60_000, |l| l.resources.disk_mb = 0).unwrap();
    assert!(
        calls
            .lock()
            .unwrap()
            .iter()
            .any(|(p, b)| p.ends_with("/report") && b.contains("\"disk\"")),
        "{calls:?}"
    );
}

#[test]
fn talks_https_only_unless_told_otherwise() {
    assert!(Api::new("http://x.test", "t", false).is_err());
    assert!(Api::new("https://x.test", "t", false).is_ok());
}

#[test]
fn uploads_what_other_groups_need_before_it_reports() {
    let (url, calls) = worker(|p| {
        if p.ends_with("/uploads") {
            let one = |n: u8| format!(r#"{{"url":"{{url}}/put","headers":{{"content-length":"{n}"}}}}"#);
            return (200, format!(r#"{{"uploads":[{},{}]}}"#, one(5), one(3)));
        }
        normal(p)
    });
    let sandbox = Fake {
        write: Some(("export", "bytes")),
        ..fake(Some(End::Exited { code: 0 }))
    };
    run(&url, &sandbox, 60_000, |l| l.steps.truncate(1)).unwrap();
    let calls = calls.lock().unwrap();
    let order: Vec<_> = calls
        .iter()
        .map(|(p, _)| p.rsplit('/').next().unwrap())
        .filter(|p| *p != "heartbeat")
        .collect();
    assert_eq!(order, ["input", "uploads", "put", "put", "report"]);
    let puts: Vec<_> = calls
        .iter()
        .filter(|(p, _)| p == "/put")
        .map(|(_, b)| b.as_str())
        .collect();
    assert_eq!(puts, ["bytes", "log"]);
    let asked = calls
        .iter()
        .find(|(p, _)| p.ends_with("/uploads"))
        .unwrap()
        .1
        .replace([' ', '\n'], "");
    assert!(
        asked.contains(r#""kind":"output""#) && asked.contains(r#""ref":"build.export""#),
        "{asked}"
    );
}

#[test]
fn stops_paying_when_uploads_fail_and_tells_once_they_work() {
    let started = Instant::now();
    let beats = Arc::new(Mutex::new(Vec::new()));
    let seen = beats.clone();
    let (url, calls) = worker(move |p| {
        if p == "/put" && started.elapsed() < Duration::from_millis(3000) {
            return (500, String::new());
        }
        if p.ends_with("/heartbeat") {
            seen.lock().unwrap().push(started.elapsed());
            return (200, r#"{"paidForMs":400}"#.into());
        }
        normal(p)
    });
    let sandbox = fake(Some(End::Exited { code: 0 }));
    run_beating(&url, &sandbox, 400, |_| {}, Duration::from_millis(1)).unwrap();
    // The account's money isn't spent on the store's fault.
    assert!(beats.lock().unwrap().iter().all(|at| *at < Duration::from_millis(2500)));
    assert_eq!((called(&calls, "/report"), called(&calls, "/failed")), (1, 0));
}

#[test]
fn gives_an_item_of_a_fan_out_its_value_and_reports_json() {
    let (url, calls) = worker(normal);
    let sandbox = Fake {
        write: Some(("export", r#"[{"needs":[]}]"#)),
        ..fake(Some(End::Exited { code: 0 }))
    };
    run(&url, &sandbox, 60_000, |l| {
        l.steps.truncate(1);
        l.keep.clear();
        l.steps[0].name = "build-3".into();
        l.steps[0].item = Some(serde_json::json!({ "index": 3, "value": "x" }));
        l.steps[0].outputs[0].json = true;
    })
    .unwrap();
    let saw = sandbox.saw.lock().unwrap();
    assert!(
        saw.contains(&("item.json".into(), r#"{"index":3,"value":"x"}"#.into())),
        "{saw:?}"
    );
    let calls = calls.lock().unwrap();
    let body = calls
        .iter()
        .find(|(p, _)| p.ends_with("/report"))
        .unwrap()
        .1
        .replace([' ', '\n'], "");
    assert!(
        body.contains(r#""step":"build-3""#) && body.contains(r#""value":[{"needs":[]}]"#),
        "{body}"
    );
}

#[test]
fn an_output_that_is_not_json_is_the_steps_fault() {
    let (url, calls) = worker(normal);
    let sandbox = Fake {
        write: Some(("export", "{")),
        ..fake(Some(End::Exited { code: 0 }))
    };
    run(&url, &sandbox, 60_000, |l| {
        l.steps.truncate(1);
        l.keep.clear();
        l.steps[0].outputs[0].json = true;
    })
    .unwrap();
    let calls = calls.lock().unwrap();
    let body = calls
        .iter()
        .find(|(p, _)| p.ends_with("/report"))
        .unwrap()
        .1
        .replace([' ', '\n'], "");
    assert!(
        body.contains(r#""kind":"limit","limit":"output""#) && body.contains(r#""outputs":[]"#),
        "{body}"
    );
}

#[test]
fn no_output_name_meets_the_nodes_own_files() {
    for name in ["out", "log", "json", "files", "logs", "item", "job"] {
        let (url, calls) = worker(normal);
        let sandbox = Fake {
            write: Some((name, "x")),
            ..fake(Some(End::Exited { code: 0 }))
        };
        run(&url, &sandbox, 60_000, |l| {
            l.steps.truncate(1);
            l.keep.clear();
            l.steps[0].item = Some(serde_json::json!({}));
            l.steps[0].outputs[0].name = name.into();
        })
        .unwrap();
        assert_eq!((called(&calls, "/report"), called(&calls, "/failed")), (1, 0), "{name}");
    }
}

/// A lease of one step that makes an archive.
fn growing(l: &mut Lease) {
    l.steps.truncate(1);
    l.steps[0].outputs[0].grows = true;
    l.steps[0].outputs[0].max_bytes = 10_000;
    l.steps[0].item = Some(serde_json::json!({ "wants": ["new", "old", "none"] }));
}

fn reported(calls: &Calls) -> serde_json::Value {
    let calls = calls.lock().unwrap();
    let body = &calls.iter().find(|(p, _)| p.ends_with("/report")).unwrap().1;
    serde_json::from_str::<serde_json::Value>(body).unwrap()["report"]["steps"][0].clone()
}

/// `old` in an archive, and where to get it.
fn stored() -> (tempfile::TempDir, Archive) {
    let d = tempfile::tempdir().unwrap();
    fs::create_dir(d.path().join("a")).unwrap();
    fs::write(d.path().join("a/old"), "old").unwrap();
    let digest = executor::trees::pack(&d.path().join("a"), &d.path().join("packed"), &|| false).unwrap();
    let archive = Archive {
        url: String::new(),
        sha256: digest.sha256,
        bytes: digest.bytes,
        complete: false,
    };
    (d, archive)
}

#[test]
fn adds_to_an_archive_and_says_what_it_has() {
    let (d, archive) = stored();
    let packed = format!("file:{}", d.path().join("packed").display());
    let (url, calls) = worker(move |p| {
        if p == "/archive" {
            (200, packed.clone())
        } else {
            normal_for(2)(p)
        }
    });
    let sandbox = Fake {
        write: Some(("export/new", "new")),
        ..fake(Some(End::Exited { code: 0 }))
    };
    run(&url, &sandbox, 60_000, |l| {
        growing(l);
        l.steps[0].archive = Some(Archive {
            url: format!("{url}/archive"),
            ..archive.clone()
        });
    })
    .unwrap();
    let saw = sandbox.saw.lock().unwrap();
    assert!(saw.iter().all(|(n, _)| n != "job.json"), "{saw:?}");
    let report = reported(&calls);
    assert_eq!(report["outputs"][0]["has"], serde_json::json!(["new", "old"]));
    assert_ne!(report["outputs"][0]["sha256"], archive.sha256.as_str());
    assert_eq!(called(&calls, "/put"), 2);
}

#[test]
fn stores_an_archive_only_when_it_grew() {
    let (d, archive) = stored();
    let packed = format!("file:{}", d.path().join("packed").display());
    let (url, calls) = worker(move |p| {
        if p == "/archive" {
            (200, packed.clone())
        } else {
            normal(p)
        }
    });
    // Changes what is there, which counts for nothing.
    let sandbox = Fake {
        write: Some(("export/old", "evil")),
        ..fake(Some(End::Exited { code: 0 }))
    };
    run(&url, &sandbox, 60_000, |l| {
        growing(l);
        l.steps[0].archive = Some(Archive {
            url: format!("{url}/archive"),
            ..archive.clone()
        });
    })
    .unwrap();
    assert_eq!(reported(&calls)["outputs"][0]["sha256"], archive.sha256.as_str());
    let calls = calls.lock().unwrap();
    let asked = &calls.iter().find(|(p, _)| p.ends_with("/uploads")).unwrap().1;
    assert!(!asked.contains("output"), "{asked}");
}

#[test]
fn runs_nothing_when_an_archive_has_everything() {
    let (_d, archive) = stored();
    let (url, calls) = worker(normal);
    let sandbox = fake(Some(End::Exited { code: 0 }));
    let node = tempfile::tempdir().unwrap();
    let kept = node.path().join("cache").join("e".repeat(64));
    fs::create_dir_all(&kept).unwrap();
    fs::write(kept.with_extension("bytes"), "1").unwrap();
    let change = |l: &mut Lease| {
        growing(l);
        l.resources.disk_mb = 1 << 20;
        l.steps[0].archive = Some(Archive {
            complete: true,
            ..archive.clone()
        });
    };
    run_in(node.path(), &url, &sandbox, 60_000, change, BEAT).unwrap();
    assert!(kept.exists());
    assert!(sandbox.ran.lock().unwrap().is_empty());
    assert_eq!(reported(&calls)["outputs"][0]["sha256"], archive.sha256.as_str());
    // Nor does it need anything, or throw anything out of the cache for it.
    assert_eq!(called(&calls, "/input"), 0);
    assert_eq!(called(&calls, "/uploads"), 0);
}

#[test]
fn refuses_an_archive_that_is_too_large_or_not_the_one() {
    let (url, calls) = worker(normal);
    let sandbox = Fake {
        write: Some(("export/new", "too large")),
        ..fake(Some(End::Exited { code: 0 }))
    };
    run(&url, &sandbox, 60_000, |l| {
        growing(l);
        l.steps[0].outputs[0].max_bytes = 5;
    })
    .unwrap();
    let report = reported(&calls);
    assert_eq!(report["end"]["limit"], "output");
    assert_eq!(report["outputs"], serde_json::json!([]));

    let (_d, archive) = stored();
    let (url, calls) = worker(|p| {
        if p == "/archive" {
            (200, "other".into())
        } else {
            normal(p)
        }
    });
    let wrong = run(&url, &sandbox, 60_000, |l| {
        growing(l);
        l.steps[0].archive = Some(Archive {
            url: format!("{url}/archive"),
            ..archive.clone()
        });
    });
    assert!(wrong.is_err());
    assert_eq!((called(&calls, "/failed"), called(&calls, "/report")), (1, 0));
}

#[test]
fn hands_directories_and_values_to_a_step() {
    let (d, archive) = stored();
    let packed = format!("file:{}", d.path().join("packed").display());
    let (url, _) = worker(move |p| {
        if p == "/archive" {
            (200, packed.clone())
        } else {
            normal_for(3)(p)
        }
    });
    let sandbox = Fake {
        write: Some(("export/new", "new")),
        ..fake(Some(End::Exited { code: 0 }))
    };
    run(&url, &sandbox, 60_000, |l| {
        l.steps.truncate(1);
        l.steps[0].outputs[0].tree = true;
        l.steps[0].outputs[0].max_bytes = 10_000;
        let input = |from: &str, name: &str| StepInput {
            from: from.into(),
            r#as: name.into(),
        };
        l.steps[0].inputs = vec![input("dep-1.lib", "need-0.lib"), input("src.lock", "src.lock")];
        l.inputs.insert(
            "dep-1.lib".into(),
            Input::Stored {
                url: format!("{url}/archive"),
                sha256: archive.sha256.clone(),
                tree: true,
            },
        );
        let value = serde_json::json!([1]);
        l.inputs.insert("src.lock".into(), Input::Value { value });
        // The same group reads what this step made.
        let mut next = l.steps[0].clone();
        next.name = "next".into();
        next.inputs.push(input("build.export", "build.export"));
        next.outputs.clear();
        l.steps.push(next);
    })
    .unwrap();
    let saw = sandbox.saw.lock().unwrap();
    for expected in [("need-0.lib", "old"), ("src.lock", "[1]"), ("build.export", "new")] {
        assert!(saw.iter().any(|(n, t)| (n.as_str(), t.as_str()) == expected), "{saw:?}");
    }
}

#[test]
fn gives_up_a_transfer_when_the_paid_time_ends() {
    let (url, calls) = worker(|p| {
        if p == "/input" {
            std::thread::sleep(Duration::from_secs(8));
        }
        normal(p)
    });
    let sandbox = fake(Some(End::Exited { code: 0 }));
    let started = Instant::now();
    // Nobody beats: the fake Worker serves one request at a time.
    run_beating(&url, &sandbox, 500, |_| {}, Duration::from_secs(60)).unwrap();
    assert!(started.elapsed() < Duration::from_secs(3));
    assert!(sandbox.ran.lock().unwrap().is_empty());
    assert_eq!(called(&calls, "/report"), 0);
}

struct Panics;

impl Sandbox for Panics {
    fn run(&self, _: &Run, _: &dyn Fn() -> bool) -> Option<End> {
        panic!("a bug")
    }
}

#[test]
fn a_panic_is_a_fault_and_not_the_end_of_the_node() {
    let (url, calls) = worker(normal);
    assert!(run_with(&url, &Panics, 60_000, |_| {}, Duration::from_millis(100)).is_err());
    assert_eq!((called(&calls, "/failed"), called(&calls, "/report")), (1, 0));
}

#[test]
fn uploads_a_large_file_in_parts_and_tries_one_again() {
    let failed = Arc::new(Mutex::new(false));
    let (url, calls) = worker(move |p| {
        if p.ends_with("/uploads") {
            let parts = r#"{"multipart":{"uploadId":"u","partBytes":2,"urls":["{url}/p/1","{url}/p/2","{url}/p/3"]}}"#;
            let log = r#"{"url":"{url}/put","headers":{"content-length":"3"}}"#;
            return (200, format!(r#"{{"uploads":[{parts},{log}]}}"#));
        }
        if p == "/p/2" && !std::mem::replace(&mut *failed.lock().unwrap(), true) {
            return (500, String::new());
        }
        normal(p)
    });
    let sandbox = Fake {
        write: Some(("export", "bytes")),
        ..fake(Some(End::Exited { code: 0 }))
    };
    run(&url, &sandbox, 60_000, |l| l.steps.truncate(1)).unwrap();
    let calls = calls.lock().unwrap();
    let parts: Vec<_> = calls
        .iter()
        .filter(|(p, _)| p.starts_with("/p/"))
        .map(|(p, b)| (p.as_str(), b.as_str()))
        .collect();
    assert_eq!(parts, [("/p/1", "by"), ("/p/2", "te"), ("/p/2", "te"), ("/p/3", "s")]);
    let place = |path: &str| calls.iter().position(|(p, _)| p.ends_with(path)).unwrap();
    assert!(place("/uploaded") > place("/p/3") && place("/report") > place("/uploaded"));
    let body: serde_json::Value = serde_json::from_str(&calls[place("/uploaded")].1).unwrap();
    assert_eq!(body["upload"]["uploadId"], "u");
    assert_eq!(body["upload"]["etags"].as_array().unwrap().len(), 3);
    assert_eq!(body["upload"]["file"]["bytes"], 5);
}

#[test]
fn keeps_what_a_step_with_an_archive_has_half_way() {
    let (url, calls) = worker(normal_for(2));
    let sandbox = Fake {
        write: Some(("export/new", "new")),
        ..fake(Some(End::Exited { code: 75 }))
    };
    run(&url, &sandbox, 60_000, growing).unwrap();
    let report = reported(&calls);
    assert_eq!(
        (report["end"]["code"].as_u64(), &report["outputs"][0]["has"]),
        (Some(75), &serde_json::json!(["new"]))
    );
    // Of any other step it is a failure like others.
    let (url, calls) = worker(normal);
    let sandbox = Fake {
        write: Some(("export", "x")),
        ..fake(Some(End::Exited { code: 75 }))
    };
    run(&url, &sandbox, 60_000, |l| l.steps.truncate(1)).unwrap();
    assert_eq!(reported(&calls)["outputs"], serde_json::json!([]));
}

#[test]
fn passes_access_at_the_worker_and_nowhere_else() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let heads = Arc::new(Mutex::new(Vec::new()));
    let seen = heads.clone();
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let mut stream = stream.unwrap();
            let Some((data, _)) = read_request(&mut stream) else {
                continue;
            };
            seen.lock().unwrap().push(String::from_utf8_lossy(&data).to_lowercase());
            let _ = write!(
                stream,
                "HTTP/1.1 {} x\r\ncontent-length: 0\r\nconnection: close\r\n\r\n",
                if data.starts_with(b"GET") { 404 } else { 204 }
            );
        }
    });
    let api = Api::new(&url, "t", true).unwrap().with_access("id1", "secret1");
    let held = executor::contract::Held {
        images: vec!["a".repeat(64)],
        trees: vec![],
    };
    assert!(api.lease(&held).unwrap().is_none());
    let to = tempfile::tempdir().unwrap();
    assert!(
        api.download(&format!("{url}/get"), "x", &to.path().join("f"), &|| false)
            .is_err()
    );
    let heads = heads.lock().unwrap();
    assert!(heads[0].contains("cf-access-client-id: id1") && heads[0].contains("cf-access-client-secret: secret1"));
    // And what it has unpacked, so that it gets a job that needs it (#23).
    let (_, body) = heads[0].split_once("\r\n\r\n").unwrap();
    let body: serde_json::Value = serde_json::from_str(body).unwrap();
    assert_eq!(body, serde_json::json!({ "images": ["a".repeat(64)], "trees": [] }));
    assert!(heads[1].starts_with("get") && !heads[1].contains("access"));
}

/// Ends as it is told, once it is told to save.
struct Saver(Fake, End);

impl Sandbox for Saver {
    fn run(&self, run: &Run, stop: &dyn Fn() -> bool) -> Option<End> {
        self.0.run(run, stop)
    }
    fn run_saving(&self, run: &Run, stop: &dyn Fn() -> bool, save: &dyn Fn() -> bool) -> Option<End> {
        self.0.run(run, &|| stop() || save())?; // Fake has an end, so this only writes.
        let started = Instant::now();
        while !save() {
            if stop() || started.elapsed() > Duration::from_secs(10) {
                return None;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        Some(self.1.clone())
    }
}

fn saver(end: End) -> Saver {
    let fake = Fake {
        write: Some(("export/new", "new")),
        ..fake(Some(End::Exited { code: 0 }))
    };
    Saver(fake, end)
}

fn poor(affordable_ms: u64, uploads: usize) -> impl Fn(&str) -> (u16, String) {
    move |p| {
        if p.ends_with("/heartbeat") {
            return (200, format!(r#"{{"paidForMs":2000,"affordableMs":{affordable_ms}}}"#));
        }
        normal_for(uploads)(p)
    }
}

const BEAT: Duration = Duration::from_millis(100);

#[test]
fn keeps_what_a_step_saves_when_the_quota_is_nearly_used_up() {
    let (url, calls) = worker(poor(60_000, 2));
    run_with(&url, &saver(End::Exited { code: 75 }), 60_000, growing, BEAT).unwrap();
    let report = reported(&calls);
    assert_eq!(report["end"], serde_json::json!({ "kind": "limit", "limit": "quota" }));
    assert_eq!(report["outputs"][0]["has"], serde_json::json!(["new"]));
    assert_eq!(called(&calls, "/put"), 2);
}

#[test]
fn a_step_that_was_told_to_save_and_fails_is_out_of_quota_and_saved_nothing() {
    for code in [1, 143] {
        let (url, calls) = worker(poor(60_000, 1));
        run_with(&url, &saver(End::Exited { code }), 60_000, growing, BEAT).unwrap();
        let report = reported(&calls);
        assert_eq!(report["end"], serde_json::json!({ "kind": "limit", "limit": "quota" }));
        assert_eq!(report["outputs"], serde_json::json!([]));
    }
}

#[test]
fn a_step_that_ends_well_though_it_was_told_to_save_did() {
    let (url, calls) = worker(poor(60_000, 2));
    run_with(&url, &saver(End::Exited { code: 0 }), 60_000, growing, BEAT).unwrap();
    assert_eq!(
        reported(&calls)["end"],
        serde_json::json!({ "kind": "exited", "code": 0 })
    );
}

#[test]
fn tells_no_step_to_save_that_has_no_archive_or_enough_quota() {
    for (affordable, change) in [(60_000, false), (3_000_000, true)] {
        let sandbox = saver(End::Exited { code: 75 });
        let only = |l: &mut Lease| if change { growing(l) } else { l.steps.truncate(1) };
        // Ended here by losing the lease.
        let lost = Instant::now();
        let (url, calls) = worker(move |p| {
            if p.ends_with("/heartbeat") && lost.elapsed() > Duration::from_secs(2) {
                return (409, String::new());
            }
            poor(affordable, 2)(p)
        });
        run_with(&url, &sandbox, 60_000, only, BEAT).unwrap();
        assert_eq!(called(&calls, "/report"), 0);
    }
}

#[test]
fn a_step_with_an_archive_and_no_item_reads_the_job_and_the_next_one_its_archive() {
    let (url, _) = worker(normal_for(3));
    let sandbox = Fake {
        write: Some(("export/new", "new")),
        ..fake(Some(End::Exited { code: 0 }))
    };
    let two = |l: &mut Lease| {
        growing(l);
        l.steps[0].item = None;
        let mut next = l.steps[0].clone();
        next.name = "next".into();
        next.outputs.clear();
        next.inputs = vec![executor::contract::StepInput {
            from: "build.export".into(),
            r#as: "build.export".into(),
        }];
        l.steps.push(next);
    };
    run(&url, &sandbox, 60_000, two).unwrap();
    assert_eq!(*sandbox.ran.lock().unwrap(), ["build", "next"]);
    let saw = sandbox.saw.lock().unwrap();
    assert!(saw.contains(&("build.export".into(), "new".into())), "{saw:?}");
    drop(saw);
    // Not when it is only half of it.
    let half = Fake {
        write: Some(("export/new", "new")),
        ..fake(Some(End::Exited { code: 75 }))
    };
    let (url, _) = worker(normal_for(2));
    run(&url, &half, 60_000, two).unwrap();
    assert_eq!(*half.ran.lock().unwrap(), ["build"]);
    assert_eq!(
        half.saw.lock().unwrap().iter().filter(|(n, _)| n == "job.json").count(),
        1
    );
}

#[test]
fn unpacks_a_directory_once_per_node_and_checks_it_all_the_same() {
    let (d, archive) = stored();
    let packed = format!("file:{}", d.path().join("packed").display());
    let (url, calls) = worker(move |p| {
        if p == "/archive" {
            (200, packed.clone())
        } else {
            normal_for(1)(p)
        }
    });
    let node = tempfile::tempdir().unwrap();
    let sandbox = fake(Some(End::Exited { code: 0 }));
    let sha = archive.sha256.clone();
    let reads = |disk_mb: u64| {
        let (url, sha) = (format!("{url}/archive"), sha.clone());
        move |l: &mut Lease| {
            l.steps.truncate(1);
            l.resources.disk_mb = disk_mb;
            l.steps[0].inputs = vec![executor::contract::StepInput {
                from: "dep.archive".into(),
                r#as: "dep.archive".into(),
            }];
            let (url, sha256) = (url.clone(), sha.clone());
            l.inputs.insert(
                "dep.archive".into(),
                Input::Stored {
                    url,
                    sha256,
                    tree: true,
                },
            );
        }
    };
    for _ in 0..2 {
        run_in(node.path(), &url, &sandbox, 60_000, reads(100), BEAT).unwrap();
        assert!(
            sandbox
                .saw
                .lock()
                .unwrap()
                .contains(&("dep.archive".into(), "old".into()))
        );
    }
    assert_eq!(called(&calls, "/archive"), 1);
    // A job pays for the room its inputs take, wherever they come from.
    run_in(node.path(), &url, &sandbox, 60_000, reads(0), BEAT).unwrap();
    assert_eq!(sandbox.ran.lock().unwrap().len(), 2);
    // That is the run's own limit, and no fault of the node.
    assert_eq!(called(&calls, "/failed"), 0);
    let calls = calls.lock().unwrap();
    let last = &calls.iter().rfind(|(p, _)| p.ends_with("/report")).unwrap().1;
    let last: serde_json::Value = serde_json::from_str(last).unwrap();
    let want = serde_json::json!({ "kind": "limit", "limit": "disk" });
    assert_eq!(last["report"]["steps"][0]["end"], want);
}

#[test]
fn says_how_long_a_step_ran() {
    let (url, calls) = worker(normal);
    run(&url, &fake(Some(End::Exited { code: 0 })), 60_000, |_| {}).unwrap();
    assert!(reported(&calls)["ms"].as_u64().unwrap() < 10_000);
}
