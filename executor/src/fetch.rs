//! Fetch mode: copies a repository at a commit, as a git bundle. Both halves
//! run in a sandbox: the first may reach one host and nothing else, the second
//! has no network and works out what was fetched. Nothing from the repository
//! is checked out or run.
use crate::api::Api;
use crate::contract::{Digest, End, FetchLease, FetchReport, Limit, Limits, Resources};
use crate::files::{self, Taken};
use crate::images::{Images, TOOLS};
use crate::net;
use crate::outdir::{self, OutDir};
use crate::sandbox::{Run, Sandbox};
use anyhow::{Context, Result, ensure};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

const MAX_BUNDLE_BYTES: u64 = 100_000_000;
const MAX_KEPT_BYTES: u64 = 512 * 1024;
/// A submodule's path, as `inspect.pl` cuts it.
const MAX_SUBMODULE_BYTES: u64 = 1024;
/// The browsable copy (`inspect.pl`): 20 MB of files, the index and their headers; the contract's `MAX_SOURCES_BYTES`.
pub const MAX_SOURCES_BYTES: u64 = 30_000_000;
/// The repository while fetching: packs and temporary files.
const DISK_MB: u64 = 400;
const FETCH_SECONDS: u64 = 120;

const FETCH: &str = include_str!("fetch.sh");
const INSPECT: &str = include_str!("inspect.pl");

pub struct Fetcher<'a> {
    pub api: &'a Api,
    pub images: &'a Images<'a>,
    pub sandbox: &'a dyn Sandbox,
    pub work: &'a Path,
}

impl Fetcher<'_> {
    /// `asked` is when the lease was asked for.
    pub fn run(&self, lease: &FetchLease, asked: Instant) -> Result<()> {
        let dir = self.work.join("fetch");
        if dir.exists() {
            outdir::sweep(&dir);
            fs::remove_dir_all(&dir)?;
        }
        fs::create_dir_all(&dir)?;
        let until = asked + Duration::from_millis(lease.leased_for_ms);
        let told = match self.copy(lease, &dir, &|| Instant::now() >= until) {
            Ok(report) => self.api.fetch_report(lease, &report),
            Err(e) => {
                eprintln!("fetch {}: {e:#}", lease.fetch_id);
                self.api.fetch_failed(lease)
            }
        };
        let _ = std::process::Command::new("chmod")
            .args(["-R", "u+rwX"])
            .arg(&dir)
            .status();
        fs::remove_dir_all(&dir)?;
        told.map(|_| ())
    }

    /// Fails unless this node can fetch. Its network may be the problem, and
    /// must not be reported as that of somebody's repository.
    pub fn check(&self) -> Result<()> {
        let lease = FetchLease {
            fetch_id: "00000000-0000-0000-0000-000000000000".into(),
            lease_no: 1,
            token: String::new(),
            leased_for_ms: 0,
            repo_url: "https://github.com/octocat/Hello-World".into(),
            commit: "7fd1a60b01f91b314f59955a4e4d4e80d8edf11d".into(),
            keep_file: None,
            bundle: None,
        };
        let dir = self.work.join("fetch-check");
        if dir.exists() {
            outdir::sweep(&dir);
            fs::remove_dir_all(&dir)?;
        }
        fs::create_dir_all(&dir)?;
        let host = lease.host()?;
        let addresses = net::public_addresses(host).context("no address of github.com")?;
        let rootfs = self.images.rootfs(TOOLS, None, &|| false)?;
        let (end, out, log) = self.first_half(&lease, &dir, &rootfs, host, &addresses, &|| false)?;
        ensure!(end == (End::Exited { code: 0 }), "fetching ended with {end:?}: {log}");
        drop(out);
        Ok(fs::remove_dir_all(&dir)?)
    }

    fn first_half(
        &self,
        lease: &FetchLease,
        dir: &Path,
        rootfs: &Path,
        host: &str,
        addresses: &[std::net::Ipv4Addr],
        stop: &dyn Fn() -> bool,
    ) -> Result<(End, OutDir, String)> {
        let hosts = dir.join("hosts");
        // The sandbox has no DNS: this is the only name it knows.
        fs::write(
            &hosts,
            addresses.iter().map(|a| format!("{a} {host}\n")).collect::<String>(),
        )?;
        let fetch = Step {
            name: "fetch",
            script: FETCH,
            network: true,
            hosts: Some(hosts),
            bundle: None,
        };
        self.step(lease, dir, rootfs, &fetch, addresses, stop)
    }

    /// An error is the node's failure.
    fn copy(&self, lease: &FetchLease, dir: &Path, stop: &dyn Fn() -> bool) -> Result<FetchReport> {
        lease.check()?;
        let rootfs = self.images.rootfs(TOOLS, None, stop)?;
        let bundle = dir.join("bundle");
        let (sha256, bytes) = match &lease.bundle {
            // Stored by an earlier fetch of this commit, which kept another file (#126).
            Some(stored) => {
                self.api.download(&stored.url, &stored.sha256, &bundle, stop)?;
                let bytes = fs::metadata(&bundle)?.len();
                ensure!(bytes == stored.bytes, "not the stored bundle");
                (stored.sha256.clone(), bytes)
            }
            None => match self.fetch(lease, dir, &rootfs, &bundle, stop)? {
                Ok(fetched) => fetched,
                Err(refused) => return Ok(refused),
            },
        };

        let inspect = Step {
            name: "inspect",
            script: INSPECT,
            network: false,
            hosts: None,
            bundle: Some(bundle.clone()),
        };
        let (end, out, log) = self.step(lease, dir, &rootfs, &inspect, &[], stop)?;
        match end {
            End::Exited { code: 0 } => {}
            End::Exited { code: 13 } | End::Limit { .. } => return Ok(FetchReport::refused("repository_too_large")),
            end => anyhow::bail!("inspecting ended with {end:?}: {log}"),
        }
        let digest = files::read_small(&out.path.join("digest"), 100).context("no digest")?;
        let digest = String::from_utf8(digest)?.trim().to_string();
        ensure!(crate::contract::is_sha256(&digest), "not a digest");
        let kept = files::read_small(&out.path.join("kept"), MAX_KEPT_BYTES)
            .map(|b| String::from_utf8_lossy(&b).replace('\0', ""));
        let line_count = files::read_small(&out.path.join("lines"), 20).and_then(|b| line_count(&b));
        // The first submodule's path (#176): the platform refuses one in a challenge or a submission.
        let submodule = files::read_small(&out.path.join("submodule"), MAX_SUBMODULE_BYTES)
            .filter(|b| !b.is_empty())
            .map(|b| String::from_utf8_lossy(&b).into_owned());
        ensure!(!stop(), "out of time");
        if lease.bundle.is_none() {
            self.api.upload_bundle(
                lease,
                &Digest {
                    sha256: sha256.clone(),
                    bytes,
                },
                &bundle,
                stop,
            )?;
        }
        let sources = self.sources(lease, dir, &out.path.join("sources"), stop);
        Ok(FetchReport::Fetched {
            sha256: digest,
            bundle_sha256: sha256,
            bytes,
            kept_file: kept,
            line_count,
            sources,
            submodule,
        })
    }

    /// Uploads the browsable copy, if the inspection made one that fits. Without it the fetch still counts: the
    /// bundle is what runs, the copy only what pages show (#148).
    fn sources(&self, lease: &FetchLease, dir: &Path, made: &Path, stop: &dyn Fn() -> bool) -> Option<Digest> {
        let path = dir.join("sources");
        let digest = match files::take(made, &path, MAX_SOURCES_BYTES, stop) {
            Ok(Taken::Ok { sha256, bytes }) if bytes > 0 => Digest { sha256, bytes },
            other => {
                eprintln!("fetch {}: no browsable copy: {other:?}", lease.fetch_id);
                return None;
            }
        };
        match self.api.upload_sources(lease, &digest, &path, stop) {
            Ok(()) => Some(digest),
            Err(e) => {
                eprintln!("fetch {}: the browsable copy wasn't stored: {e:#}", lease.fetch_id);
                None
            }
        }
    }

    /// The repository at the commit, as a bundle: its hash and size, or why it was refused.
    fn fetch(
        &self,
        lease: &FetchLease,
        dir: &Path,
        rootfs: &Path,
        bundle: &Path,
        stop: &dyn Fn() -> bool,
    ) -> Result<std::result::Result<(String, u64), FetchReport>> {
        let host = lease.host()?;
        let Some(addresses) = net::public_addresses(host) else {
            return Ok(Err(FetchReport::refused("repository_unreachable")));
        };
        let (end, out, log) = self.first_half(lease, dir, rootfs, host, &addresses, stop)?;
        let refused = |error| Ok(Err(FetchReport::refused(error)));
        match end {
            End::Exited { code: 0 } => {}
            End::Exited { code: 10 } => return refused("repository_unreachable"),
            End::Exited { code: 11 } => return refused("commit_not_found"),
            // Whose fault it is, this node can tell by fetching something that surely works.
            End::Limit { limit: Limit::Time } | End::Exited { code: 1 } if self.check().is_ok() => {
                return refused("repository_unreachable");
            }
            End::Limit { limit: Limit::Time } => anyhow::bail!("fetching took too long"),
            End::Limit { .. } => return refused("repository_too_large"),
            end => anyhow::bail!("fetching ended with {end:?}: {log}"),
        }
        match files::take(&out.path.join("bundle"), bundle, MAX_BUNDLE_BYTES, stop)? {
            Taken::Ok { sha256, bytes } if bytes > 0 => Ok(Ok((sha256, bytes))),
            Taken::Refused => refused("repository_too_large"),
            other => anyhow::bail!("the bundle is {other:?}"),
        }
    }

    fn step(
        &self,
        lease: &FetchLease,
        dir: &Path,
        rootfs: &Path,
        step: &Step,
        allow: &[std::net::Ipv4Addr],
        stop: &dyn Fn() -> bool,
    ) -> Result<(End, OutDir, String)> {
        let out = dir.join(format!("out-{}", step.name));
        let held = OutDir::create(&out, DISK_MB)?;
        let script = dir.join(format!("script-{}", step.name));
        fs::write(&script, step.script)?;
        let mut inputs = vec![("script".to_string(), script)];
        if let Some(bundle) = &step.bundle {
            inputs.push(("bundle".into(), bundle.clone()));
        }
        let interpreter = if step.script.starts_with("#!/usr/bin/perl") {
            "/usr/bin/perl"
        } else {
            "/bin/bash"
        };
        let run = Run {
            name: step.name.into(),
            rootfs: rootfs.into(),
            // As arguments, never as part of the script.
            command: vec![
                interpreter.into(),
                "/in/script".into(),
                lease.repo_url.clone(),
                lease.commit.clone(),
                lease.keep_file.clone().unwrap_or_default(),
            ],
            inputs,
            out: held.path.clone(),
            log: dir.join(format!("log-{}", step.name)),
            max_log_bytes: 20_000,
            limits: Limits {
                pids: 100,
                seconds: Some(FETCH_SECONDS),
            },
            resources: Resources {
                cpus: 1,
                memory_mb: 1024,
                disk_mb: DISK_MB,
            },
            network: if step.network {
                net::Allow::Https(allow.to_vec())
            } else {
                net::Allow::Nothing
            },
            hosts: step.hosts.clone(),
        };
        let end = self.sandbox.run(&run, stop).context("out of time")?;
        let log: String = fs::read_to_string(&run.log)
            .unwrap_or_default()
            .chars()
            .take(2000)
            .collect();
        Ok((end, held, log))
    }
}

/// The most lines the contract takes (`lineCount`): a Postgres `integer`.
pub const MAX_LINE_COUNT: u64 = 2_147_483_647;

/// `/out/lines` as `inspect.pl` writes it: digits and a newline. Anything else, or more than the contract
/// takes, is no count: the report then has none, as from a node from before it.
pub fn line_count(written: &[u8]) -> Option<u64> {
    let text = std::str::from_utf8(written).ok()?.strip_suffix('\n')?;
    if text.is_empty() || !text.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    text.parse().ok().filter(|n| *n <= MAX_LINE_COUNT)
}

struct Step<'a> {
    name: &'a str,
    script: &'a str,
    network: bool,
    hosts: Option<PathBuf>,
    bundle: Option<PathBuf>,
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_line_count_and_nothing_else() {
        assert_eq!(line_count(b"0\n"), Some(0));
        assert_eq!(line_count(b"12345\n"), Some(12345));
        assert_eq!(line_count(b"2147483647\n"), Some(MAX_LINE_COUNT));
        for bad in [
            &b""[..],
            b"\n",
            b"12",
            b"-1\n",
            b"+1\n",
            b"1 2\n",
            b"1e3\n",
            b"2147483648\n",
            b"\xff\n",
        ] {
            assert_eq!(line_count(bad), None, "{bad:?}");
        }
    }
}
