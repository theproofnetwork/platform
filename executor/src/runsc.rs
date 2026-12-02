//! gVisor. Each step gets a fresh sandbox in its own systemd scope, which
//! carries the CPU, memory and process limits; the root file system is
//! read-only, and there is no network.
use crate::contract::{End, Limit};
use crate::files;
use crate::net::{Allow, Namespace};
use crate::sandbox::{Run, Sandbox};
use anyhow::{Context, Result};
use serde_json::json;
use std::fs::{self, File};
use std::io::{Read, Write};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::process::ExitStatusExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::thread;
use std::time::{Duration, Instant};

/// Unmounts what runsc keeps mounted under `work` when dropped (see [`Runsc::release`]).
pub struct Runsc {
    pub binary: PathBuf,
    /// Bundles and runsc's own state.
    pub work: PathBuf,
}

/// Who a step runs as.
pub const USER: u32 = 65534;

static NEXT: AtomicU64 = AtomicU64::new(0);
/// gVisor's own threads, on top of the step's processes.
const OWN_TASKS: u64 = 300;
/// gVisor's own memory, on top of the step's.
const OWN_MEMORY_MB: u64 = 128;

impl Runsc {
    fn rootless() -> bool {
        // SAFETY: geteuid has no preconditions and can't fail.
        unsafe { libc::geteuid() != 0 }
    }

    fn systemd(tool: &str) -> Command {
        let mut c = Command::new(tool);
        if Self::rootless() {
            c.arg("--user");
        }
        c
    }

    /// Ends what an earlier executor on this node left running.
    pub fn sweep(&self) -> Result<()> {
        Self::systemd("systemctl")
            .args(["stop", "pxstep-*.scope"])
            .stderr(Stdio::null())
            .status()?;
        if !Self::rootless() {
            Namespace::sweep();
        }
        if self.work.exists() {
            crate::outdir::sweep(&self.work);
            fs::remove_dir_all(&self.work)?;
        }
        Ok(fs::create_dir_all(&self.work)?)
    }

    /// As root, runsc keeps one empty network namespace for all sandboxes of a `--root`:
    /// it bind-mounts it on this file (gVisor's `null-netns`) and leaves it mounted.
    fn null_netns(&self) -> PathBuf {
        self.work.join("state").join("null-netns")
    }

    /// Unmounts the namespace runsc keeps (`null_netns`), so `work` can be removed
    /// and nothing is left mounted on the host. A later step mounts it again.
    pub fn release(&self) {
        let path = self.null_netns();
        let Ok(c) = std::ffi::CString::new(path.as_os_str().as_encoded_bytes()) else {
            return;
        };
        // runsc doesn't lock it, so sandboxes started at once can stack mounts on it:
        // unmount until none is left (bounded, should one never fail).
        for _ in 0..64 {
            // SAFETY: `c` is a valid C string; umount2 only reads it. Lazily, so
            // nothing can hold it up; no symlink is followed.
            if unsafe { libc::umount2(c.as_ptr(), libc::MNT_DETACH | libc::UMOUNT_NOFOLLOW) } != 0 {
                break;
            }
        }
        let _ = fs::remove_file(&path);
    }

    fn command(&self, network: bool) -> Command {
        let mut c = Command::new(&self.binary);
        c.arg(format!("--root={}", self.work.join("state").display())).args([
            if network { "--network=sandbox" } else { "--network=none" },
            "--platform=systrap",
            "--overlay2=none",
            // gVisor may cache what it reads from the inputs instead of asking the host again
            // each time (issue #19). Nothing changes them while a step runs, and they are
            // read-only either way. `/out` stays as it was (`out_hint`).
            // This depends on nothing changing an input mid-step: with it, a file the host adds
            // to an input during a step isn't seen in the sandbox (M1ngXU's review of #159).
            // Whoever adds parallel writers to a step's inputs must revisit it.
            "--file-access-mounts=exclusive",
            "--ignore-cgroups",
        ]);
        if Self::rootless() {
            c.arg("--rootless");
        }
        c
    }

    fn spec(run: &Run, namespace: Option<String>) -> serde_json::Value {
        let mut mounts = vec![
            json!({"destination": "/proc", "type": "proc", "source": "proc"}),
            json!({"destination": "/dev", "type": "tmpfs", "source": "tmpfs", "options": ["nosuid", "noexec", "size=65536"]}),
            json!({"destination": "/tmp", "type": "tmpfs", "source": "tmpfs",
                   "options": ["nosuid", "nodev", "mode=1777", format!("size={}m", run.resources.disk_mb)]}),
            json!({"destination": "/in", "type": "tmpfs", "source": "tmpfs", "options": ["ro", "nosuid", "nodev", "size=65536"]}),
            json!({"destination": "/out", "type": "bind", "source": run.out, "options": ["rbind", "rw", "nosuid", "nodev"]}),
        ];
        for (name, path) in &run.inputs {
            mounts.push(
                json!({"destination": format!("/in/{name}"), "type": "bind", "source": path,
                               "options": ["rbind", "ro", "nosuid", "nodev"]}),
            );
        }
        if let Some(hosts) = &run.hosts {
            mounts.push(json!({"destination": "/etc/hosts", "type": "bind", "source": hosts, "options": ["rbind", "ro", "nosuid", "nodev"]}));
        }
        let network = match namespace {
            Some(path) => json!({"type": "network", "path": path}),
            None => json!({"type": "network"}),
        };
        let none: [&str; 0] = [];
        // Without root (development), the sandbox can only make files as its own uid 0,
        // which is this user on the host. It has no capabilities either way.
        let user = if Self::rootless() { 0 } else { USER };
        json!({
            "ociVersion": "1.0.2",
            "hostname": "sandbox",
            "annotations": out_hint(&run.out),
            "root": {"path": run.rootfs, "readonly": true},
            "process": {
                "terminal": false,
                "user": {"uid": user, "gid": user},
                "args": run.command,
                "cwd": "/",
                "env": ["PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", "HOME=/tmp", "LANG=C.UTF-8"],
                "noNewPrivileges": true,
                "capabilities": {"bounding": none, "effective": none, "inheritable": none, "permitted": none, "ambient": none},
                "rlimits": [
                    {"type": "RLIMIT_NPROC", "soft": run.limits.pids, "hard": run.limits.pids},
                    {"type": "RLIMIT_CORE", "soft": 0, "hard": 0},
                    {"type": "RLIMIT_NOFILE", "soft": 65536, "hard": 65536},
                ],
            },
            "mounts": mounts,
            "linux": {"namespaces": [{"type": "pid"}, network, {"type": "ipc"}, {"type": "uts"}, {"type": "mount"}]},
        })
    }

    fn try_run(&self, run: &Run, stop: &dyn Fn() -> bool, save: &dyn Fn() -> bool) -> Result<Option<End>> {
        let id = format!("pxstep-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed));
        let bundle = self.work.join(&id);
        fs::create_dir_all(&bundle)?;
        // The step runs as nobody. What it may read must not depend on the node's umask:
        // a step that can't read its input fails, and that may count against a submission.
        fs::set_permissions(&run.out, fs::Permissions::from_mode(0o777))?;
        for input in run.inputs.iter().map(|(_, path)| path).chain(&run.hosts) {
            let mode = if input.is_dir() { 0o755 } else { 0o444 };
            fs::set_permissions(input, fs::Permissions::from_mode(mode))?;
        }
        let facts = bundle.join("facts");
        // gVisor writes it once the sandbox exists.
        let pid_file = bundle.join("pid");

        let namespace = match &run.network {
            Allow::Nothing => None,
            Allow::Https(addresses) => Some(Namespace::create(addresses)?),
        };
        let spec = Self::spec(run, namespace.as_ref().map(Namespace::path));
        fs::write(bundle.join("config.json"), spec.to_string())?;
        let runsc = self.command(namespace.is_some());
        let mut c = Self::systemd("systemd-run");
        c.args(["--scope", "--quiet", "--collect"])
            .arg(format!("--unit={id}"))
            .arg(format!("--property=MemoryMax={}M", run.resources.memory_mb + OWN_MEMORY_MB))
            .arg("--property=MemorySwapMax=0")
            .args(oom_policy())
            .arg(format!("--property=TasksMax={}", run.limits.pids + OWN_TASKS))
            .arg(format!("--property=CPUQuota={}%", u64::from(run.resources.cpus) * 100))
            // The shell is in the scope, so it can read what the limits did after the sandbox is gone.
            .args(["--", "/bin/sh", "-c"])
            .arg(concat!(
                "f=$1; shift; \"$@\"; rc=$?; ",
                "g=/sys/fs/cgroup$(sed -n 's/^0:://p' /proc/self/cgroup); ",
                "{ echo end $rc; sed 's/^/memory /' $g/memory.events; sed 's/^/pids /' $g/pids.events; } > \"$f\" 2>/dev/null; ",
                "exit $rc"
            ))
            .arg("sh")
            .arg(&facts)
            .arg(runsc.get_program())
            .args(runsc.get_args())
            .arg("run")
            .arg(format!("--pid-file={}", pid_file.display()))
            .arg(format!("--bundle={}", bundle.display()))
            .arg(&id)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let mut child = c.spawn().context("start systemd-run")?;
        let readers = collect_log(&mut child, &run.log, run.max_log_bytes)?;

        let limit = run.resources.disk_mb * 1024 * 1024;
        let over = run.limits.seconds.map(|s| Instant::now() + Duration::from_secs(s));
        let mut next_look = Instant::now();
        let mut ended: Option<End> = None;
        let mut stopped = false;
        let mut asked = false;
        let mut next_ask = Instant::now();
        let status = loop {
            if let Some(status) = child.try_wait()? {
                break status;
            }
            if stop() {
                stopped = true;
            } else if over.is_some_and(|t| Instant::now() >= t) {
                ended = Some(End::Limit { limit: Limit::Time });
            } else if Instant::now() >= next_look {
                // A look takes time on a large directory; keep it a small share of the run.
                let started = Instant::now();
                if files::usage(&run.out, limit) > limit {
                    ended = Some(End::Limit { limit: Limit::Disk });
                }
                next_look = Instant::now() + Duration::from_millis(100) + started.elapsed() * 10;
            }
            if !asked && Instant::now() >= next_ask && save() {
                // Tried again while the sandbox is still starting.
                asked = self.terminate(&id);
                next_ask = Instant::now() + Duration::from_secs(1);
            }
            if stopped || ended.is_some() {
                self.kill(&id, &mut child);
                break child.wait()?;
            }
            thread::sleep(Duration::from_millis(20));
        };
        for reader in readers {
            let _ = reader.join();
        }
        self.kill(&id, &mut child);
        let started = pid_file.exists();
        let facts = fs::read_to_string(&facts).unwrap_or_default();
        let _ = fs::remove_dir_all(&bundle);
        if stopped {
            return Ok(None);
        }
        Ok(Some(match ended {
            Some(end) => end,
            None if files::usage(&run.out, limit) > limit => End::Limit { limit: Limit::Disk },
            None => interpret(&facts, started, status.code(), status.signal()),
        }))
    }

    /// Lets a step know that it should end.
    fn terminate(&self, id: &str) -> bool {
        let mut c = self.command(false);
        c.args(["kill", id, "TERM"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        c.status().is_ok_and(|s| s.success())
    }

    /// Ends everything of a step: the scope holds gVisor and all it started.
    fn kill(&self, id: &str, child: &mut Child) {
        let quiet = |mut c: Command| {
            let _ = c
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status();
        };
        let mut scope = Self::systemd("systemctl");
        scope.args(["kill", "--signal=KILL", &format!("{id}.scope")]);
        quiet(scope);
        let _ = child.kill();
        let mut delete = self.command(false);
        delete.args(["delete", "--force", id]);
        quiet(delete);
    }
}

/// `/out` without gVisor's cache, whatever `--file-access-mounts` says: the node looks at
/// its size while the step runs. A mount hint, found by its source; "shared" changes
/// nothing else about the mount (gVisor's `runsc/boot/sentryapi/mount_hints.go`).
fn out_hint(out: &Path) -> serde_json::Value {
    json!({
        "dev.gvisor.spec.mount.out.source": out,
        "dev.gvisor.spec.mount.out.type": "bind",
        "dev.gvisor.spec.mount.out.share": "shared",
    })
}

/// systemd 253 and newer end a whole scope when one process runs out of memory,
/// which would hide from us what happened. Older ones don't know the property.
fn oom_policy() -> Option<&'static str> {
    static VERSION: std::sync::OnceLock<u32> = std::sync::OnceLock::new();
    let version = *VERSION.get_or_init(|| {
        let out = Command::new("systemctl")
            .arg("--version")
            .output()
            .map(|o| o.stdout)
            .unwrap_or_default();
        String::from_utf8_lossy(&out)
            .split_whitespace()
            .nth(1)
            .and_then(|v| v.parse().ok())
            .unwrap_or(0)
    });
    (version >= 253).then_some("--property=OOMPolicy=continue")
}

/// What a step's end means. `facts` is what its scope saw; without them the
/// scope itself was killed, and only its limits or the node do that. gVisor
/// exits with 128 for its own errors, so 128 is the step's only once it started.
fn interpret(facts: &str, started: bool, code: Option<i32>, signal: Option<i32>) -> End {
    let count = |key: &str| {
        facts
            .lines()
            .find_map(|l| l.strip_prefix(key))
            .and_then(|v| v.trim().parse::<u64>().ok())
            .unwrap_or(0)
    };
    if count("memory oom_kill ") > 0 {
        return End::Limit { limit: Limit::Memory };
    }
    if count("pids max ") > 0 && code != Some(0) {
        return End::Limit { limit: Limit::Pids };
    }
    match code {
        Some(code @ 0..=255) if started && !facts.is_empty() => End::Exited { code: code as u8 },
        _ => End::SandboxError {
            message: format!("the sandbox ended with code {code:?}, signal {signal:?}"),
        },
    }
}

fn collect_log(child: &mut Child, path: &Path, max: u64) -> Result<Vec<thread::JoinHandle<()>>> {
    let log = std::sync::Arc::new(std::sync::Mutex::new((File::create(path)?, 0u64)));
    let out: Box<dyn Read + Send> = Box::new(child.stdout.take().context("stdout")?);
    let err: Box<dyn Read + Send> = Box::new(child.stderr.take().context("stderr")?);
    Ok([out, err]
        .into_iter()
        .map(|mut stream| {
            let log = log.clone();
            thread::spawn(move || {
                let mut buffer = [0; 16 * 1024];
                // Reads to the end even past the cut, so a step never blocks on a full pipe.
                while let Ok(n) = stream.read(&mut buffer) {
                    if n == 0 {
                        break;
                    }
                    let mut log = log.lock().unwrap_or_else(|e| e.into_inner());
                    let keep = (max - log.1).min(n as u64);
                    if log.0.write_all(&buffer[..keep as usize]).is_ok() {
                        log.1 += keep;
                    }
                }
            })
        })
        .collect())
}

impl Drop for Runsc {
    fn drop(&mut self) {
        self.release();
    }
}

impl Sandbox for Runsc {
    fn run(&self, run: &Run, stop: &dyn Fn() -> bool) -> Option<End> {
        self.run_saving(run, stop, &|| false)
    }

    fn run_saving(&self, run: &Run, stop: &dyn Fn() -> bool, save: &dyn Fn() -> bool) -> Option<End> {
        self.try_run(run, stop, save).unwrap_or_else(|e| {
            Some(End::SandboxError {
                message: format!("{e:#}").chars().take(500).collect(),
            })
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::contract::{Limits, Resources};

    /// Issue #19: gVisor caches what it reads of the inputs, and nothing of `/out`.
    #[test]
    fn caches_the_inputs_but_not_out() {
        let sandbox = Runsc {
            binary: "runsc".into(),
            work: "/w".into(),
        };
        let args: Vec<_> = sandbox.command(false).get_args().map(|a| a.to_owned()).collect();
        assert!(args.iter().any(|a| a == "--file-access-mounts=exclusive"), "{args:?}");
        let run = Run {
            name: "t".into(),
            rootfs: "/r".into(),
            command: vec!["true".into()],
            inputs: vec![("a".into(), "/i/a".into()), ("b".into(), "/i/b".into())],
            out: "/o/out".into(),
            log: "/o/log".into(),
            max_log_bytes: 1,
            limits: Limits { pids: 1, seconds: None },
            resources: Resources {
                cpus: 1,
                memory_mb: 1,
                disk_mb: 1,
            },
            network: Default::default(),
            hosts: Some("/i/hosts".into()),
        };
        let spec = Runsc::spec(&run, None);
        assert_eq!(
            spec["annotations"],
            json!({
                "dev.gvisor.spec.mount.out.source": "/o/out",
                "dev.gvisor.spec.mount.out.type": "bind",
                "dev.gvisor.spec.mount.out.share": "shared",
            })
        );
        let out = spec["mounts"]
            .as_array()
            .unwrap()
            .iter()
            .find(|m| m["destination"] == "/out");
        assert_eq!(out.unwrap()["source"], "/o/out");
    }

    #[test]
    fn reads_what_the_limits_did() {
        let ok = "end 0\nmemory oom_kill 0\npids max 0\n";
        assert_eq!(interpret(ok, true, Some(0), None), End::Exited { code: 0 });
        assert_eq!(
            interpret("end 3\nmemory oom_kill 0\n", true, Some(3), None),
            End::Exited { code: 3 }
        );
        let oom = "end 137\nmemory oom 1\nmemory oom_kill 1\n";
        assert_eq!(
            interpret(oom, true, Some(137), None),
            End::Limit { limit: Limit::Memory }
        );
        // A step that survives a refused fork isn't at its limit.
        assert_eq!(
            interpret("end 0\npids max 4\n", true, Some(0), None),
            End::Exited { code: 0 }
        );
        assert_eq!(
            interpret("end 1\npids max 4\n", true, Some(1), None),
            End::Limit { limit: Limit::Pids }
        );
        assert!(matches!(interpret("", true, None, Some(9)), End::SandboxError { .. }));
        assert!(matches!(
            interpret("end 128\n", false, Some(128), None),
            End::SandboxError { .. }
        ));
    }
}
