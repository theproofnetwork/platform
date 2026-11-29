//! Configuration, all from the environment:
//!   EXECUTOR_URL         the verification Worker, https
//!   EXECUTOR_TOKEN_FILE  a file with this node's token
//!   EXECUTOR_ACCESS_ID, EXECUTOR_ACCESS_SECRET   Cloudflare Access, if it is in front of the Worker
//!   EXECUTOR_WORK        a directory of its own (default /var/lib/proofexchange)
//!   EXECUTOR_RUNSC, EXECUTOR_CRANE   the binaries (default: from PATH)
//!   EXECUTOR_IDLE_EXIT_SECONDS       exit after this long without a job
//!   EXECUTOR_MAX_AGE_SECONDS         lease nothing after this age
//!   EXECUTOR_MODE=fetch              copy repositories instead of running verifiers; needs root
//!   EXECUTOR_ALLOW_HTTP=1            development only
use anyhow::{Context, Result};
use executor::contract::{Held, MAX_HELD_IMAGES, MAX_HELD_TREES};
use executor::{api::Api, cache::Cache, fetch::Fetcher, images::Images, job::Runner, runsc::Runsc, selftest};
use std::env;
use std::path::PathBuf;
use std::time::{Duration, Instant};

fn seconds(name: &str) -> Result<Option<Duration>> {
    env::var(name)
        .ok()
        .map(|v| Ok(Duration::from_secs(v.parse().with_context(|| name.to_string())?)))
        .transpose()
}

fn path(name: &str, default: &str) -> PathBuf {
    env::var_os(name).map_or_else(|| default.into(), PathBuf::from)
}

fn main() -> Result<()> {
    let args: Vec<String> = env::args().collect();
    if let [_, flag, what] = args.as_slice()
        && flag == selftest::CHILD
    {
        std::process::exit(selftest::child(what));
    }
    // SAFETY: umask has no preconditions and can't fail.
    unsafe { libc::umask(0o022) };
    let token = std::fs::read_to_string(env::var("EXECUTOR_TOKEN_FILE").context("EXECUTOR_TOKEN_FILE")?)?;
    let allow_http = env::var("EXECUTOR_ALLOW_HTTP").is_ok_and(|v| v == "1");
    let mut api = Api::new(
        &env::var("EXECUTOR_URL").context("EXECUTOR_URL")?,
        token.trim(),
        allow_http,
    )?;
    if let (Ok(id), Ok(secret)) = (env::var("EXECUTOR_ACCESS_ID"), env::var("EXECUTOR_ACCESS_SECRET")) {
        api = api.with_access(&id, &secret);
    }
    let work = path("EXECUTOR_WORK", "/var/lib/proofexchange");
    std::fs::create_dir_all(&work)?;
    let sandbox = Runsc {
        binary: path("EXECUTOR_RUNSC", "runsc"),
        work: work.join("runsc"),
    };
    let images = Images {
        dir: work.join("images"),
        crane: path("EXECUTOR_CRANE", "crane"),
        max_bytes: 30 << 30,
        sandbox: &sandbox,
    };
    sandbox.sweep()?;
    selftest::run(&sandbox, &work, &env::current_exe()?).context("this node leases nothing")?;
    let heartbeat = seconds("EXECUTOR_HEARTBEAT_SECONDS")?.unwrap_or(Duration::from_secs(60));
    let idle_exit = seconds("EXECUTOR_IDLE_EXIT_SECONDS")?;
    let max_age = seconds("EXECUTOR_MAX_AGE_SECONDS")?;
    let cache = Cache::open(work.join("cache"))?;
    let runner = Runner {
        api: &api,
        images: &images,
        sandbox: &sandbox,
        cache: &cache,
        work: &work,
        heartbeat,
    };

    let fetch = env::var("EXECUTOR_MODE").is_ok_and(|m| m == "fetch");
    let fetcher = Fetcher {
        api: &api,
        images: &images,
        sandbox: &sandbox,
        work: &work,
    };

    if fetch {
        fetcher.check().context("this node fetches nothing")?;
    }

    let started = Instant::now();
    let mut last_job = Instant::now();
    let mut failures = 0;
    loop {
        if max_age.is_some_and(|d| started.elapsed() >= d) || idle_exit.is_some_and(|d| last_job.elapsed() >= d) {
            return Ok(());
        }
        let asked = Instant::now();
        if fetch {
            match api.fetch_lease() {
                Ok(Some(lease)) => {
                    println!("fetch {} lease {}", lease.fetch_id, lease.lease_no);
                    if let Err(e) = fetcher.run(&lease, asked) {
                        eprintln!("fetch {}: {e:#}", lease.fetch_id);
                    }
                    last_job = Instant::now();
                }
                Ok(None) => match copy_image(&api, &images, &work) {
                    Ok(true) => last_job = Instant::now(),
                    Ok(false) => std::thread::sleep(Duration::from_secs(3)),
                    Err(e) => {
                        eprintln!("image: {e:#}");
                        std::thread::sleep(Duration::from_secs(3));
                    }
                },
                Err(e) => {
                    eprintln!("lease: {e:#}");
                    std::thread::sleep(Duration::from_secs(3));
                }
            }
            continue;
        }
        let held = Held {
            images: images.held(MAX_HELD_IMAGES),
            trees: cache.held(MAX_HELD_TREES),
        };
        match api.lease(&held) {
            Ok(Some(lease)) => {
                println!("job {} lease {}", lease.job_id, lease.lease_no);
                match runner.run(&lease, asked) {
                    Ok(()) => failures = 0,
                    Err(e) => {
                        eprintln!("job {}: {e:#}", lease.job_id);
                        // A node that can't work mustn't use up the tries of every job.
                        std::thread::sleep(Duration::from_secs(5 << failures));
                        failures = 6.min(failures + 1);
                    }
                }
                last_job = Instant::now();
                continue;
            }
            Ok(None) => {}
            Err(e) => eprintln!("lease: {e:#}"),
        }
        std::thread::sleep(Duration::from_secs(3));
    }
}

/// Copies an image that waits for it. False when none does.
fn copy_image(api: &Api, images: &Images, work: &std::path::Path) -> Result<bool> {
    let asked = Instant::now();
    let Some(lease) = api.image_lease()? else {
        return Ok(false);
    };
    println!("image {} lease {}", lease.image, lease.lease_no);
    let until = asked + Duration::from_millis(lease.leased_for_ms.min(86_400_000));
    match images.copy(api, &lease, work, &|| Instant::now() >= until) {
        Ok(report) => api.image_report(&lease, &report)?,
        Err(e) => {
            eprintln!("image {}: {e:#}", lease.image);
            api.image_failed(&lease)?
        }
    };
    Ok(true)
}
