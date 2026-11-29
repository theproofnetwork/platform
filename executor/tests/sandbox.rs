//! Hostile programs in the real sandbox. Needs `EXECUTOR_TEST_RUNSC` and
//! `EXECUTOR_TEST_ROOTFS` (an unpacked busybox) and skips itself without them.
use executor::contract::{End, Limit, Limits, Resources};
use executor::runsc::Runsc;
use executor::sandbox::{Run, Sandbox};
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

// The sandbox first: fields drop in order, and it unmounts what would keep `dir` from being removed.
struct Box_ {
    sandbox: Runsc,
    dir: tempfile::TempDir,
    rootfs: PathBuf,
}

fn setup() -> Option<Box_> {
    let binary = PathBuf::from(std::env::var_os("EXECUTOR_TEST_RUNSC")?);
    let rootfs = PathBuf::from(std::env::var_os("EXECUTOR_TEST_ROOTFS")?);
    let dir = tempfile::tempdir().unwrap();
    let sandbox = Runsc {
        binary,
        work: dir.path().join("runsc"),
    };
    fs::create_dir_all(&sandbox.work).unwrap();
    Some(Box_ { dir, sandbox, rootfs })
}

const LIMITS: Limits = Limits {
    pids: 50,
    seconds: None,
};
const RESOURCES: Resources = Resources {
    cpus: 1,
    memory_mb: 128,
    disk_mb: 8,
};

impl Box_ {
    fn run_until(&self, script: &str, limits: Limits, stop: &dyn Fn() -> bool) -> (Option<End>, String, PathBuf) {
        self.run_saving(script, limits, stop, &|| false)
    }

    fn run_saving(
        &self,
        script: &str,
        limits: Limits,
        stop: &dyn Fn() -> bool,
        save: &dyn Fn() -> bool,
    ) -> (Option<End>, String, PathBuf) {
        let out = self
            .dir
            .path()
            .join(format!("out{}", fs::read_dir(self.dir.path()).unwrap().count()));
        fs::create_dir(&out).unwrap();
        let input = self.dir.path().join("input");
        let _ = fs::remove_file(&input);
        fs::write(&input, "data").unwrap();
        // As a node with a strict umask would leave them.
        fs::set_permissions(&input, fs::Permissions::from_mode(0o600)).unwrap();
        fs::set_permissions(&out, fs::Permissions::from_mode(0o700)).unwrap();
        let run = Run {
            name: "t".into(),
            rootfs: self.rootfs.clone(),
            command: vec!["/bin/sh".into(), "-c".into(), script.into()],
            inputs: vec![("job.x".into(), input)],
            out: out.clone(),
            log: out.with_extension("log"),
            max_log_bytes: 10_000,
            limits,
            resources: RESOURCES,
            network: Default::default(),
            hosts: None,
        };
        let end = self.sandbox.run_saving(&run, stop, save);
        (end, fs::read_to_string(&run.log).unwrap_or_default(), out)
    }

    fn run(&self, script: &str) -> (End, String, PathBuf) {
        let (end, log, out) = self.run_until(script, LIMITS, &|| false);
        (end.unwrap(), log, out)
    }
}

macro_rules! sandbox {
    () => {
        match setup() {
            Some(b) => b,
            None => return eprintln!("skipped: no sandbox"),
        }
    };
}

fn ok() -> End {
    End::Exited { code: 0 }
}

#[test]
fn runs_and_reports_the_exit_code() {
    let b = sandbox!();
    let (end, log, out) = b.run("cat /in/job.x > /out/o && echo said; echo err >&2");
    assert_eq!(
        (end, fs::read_to_string(out.join("o")).unwrap().as_str()),
        (ok(), "data"),
        "{log}"
    );
    assert!(log.contains("said") && log.contains("err"));
    for code in [1, 42, 127] {
        assert_eq!(b.run(&format!("exit {code}")).0, End::Exited { code });
    }
    // Killed by its own signal: the step failed, the sandbox didn't.
    assert_eq!(b.run("kill -9 $$").0, End::Exited { code: 137 });
    assert_eq!(b.run("exit 128").0, End::Exited { code: 128 });
}

#[test]
fn has_no_network() {
    let b = sandbox!();
    let (end, log, _) = b.run(
        "ip addr; for a in 1.1.1.1 169.254.169.254 10.0.0.1; do timeout 3 nc -w 2 $a 80 </dev/null && echo REACHED; done; \
         timeout 3 nslookup example.com && echo REACHED; true",
    );
    assert_eq!(end, ok());
    assert!(!log.contains("REACHED") && !log.contains("eth0"), "{log}");
}

#[test]
fn cannot_write_where_it_may_not() {
    let b = sandbox!();
    let (end, log, _) = b.run(
        "for f in /x /bin/x /etc/x /in/x /in/job.x /proc/sys/kernel/hostname /dev/x; do (echo y > $f) 2>/dev/null && echo WROTE $f; done; \
         rm -f /in/job.x 2>/dev/null && echo REMOVED; mount -t tmpfs x /in 2>/dev/null && echo MOUNTED; true",
    );
    assert_eq!(end, ok());
    for bad in [
        "WROTE /x",
        "WROTE /bin",
        "WROTE /etc",
        "WROTE /in",
        "REMOVED",
        "MOUNTED",
        "WROTE /proc",
    ] {
        assert!(!log.contains(bad), "{log}");
    }
    assert_eq!(fs::read_to_string(b.dir.path().join("input")).unwrap(), "data");
    assert!(!b.rootfs.join("x").exists());
}

/// Issue #19: gVisor caches the inputs (`cache=fscache`), and nothing of `/out`, whose size
/// the node looks at while the step runs (`cache=remote_revalidating`).
#[test]
fn caches_the_inputs_but_not_out() {
    let b = sandbox!();
    let (end, log, _) = b.run("cat /proc/self/mountinfo");
    assert_eq!(end, ok(), "{log}");
    let options = |at: &str| {
        log.lines()
            .find(|l| l.split(' ').nth(4) == Some(at))
            .unwrap_or_else(|| panic!("no {at}: {log}"))
            .to_owned()
    };
    assert!(options("/in/job.x").contains("cache=fscache"), "{log}");
    assert!(options("/out").contains("cache=remote_revalidating"), "{log}");
}

/// Cached or not, an input directory can't be changed, and nothing is added to it on the node.
#[test]
fn an_input_directory_stays_as_it_was() {
    let b = sandbox!();
    let input = b.dir.path().join("tree");
    fs::create_dir_all(input.join("sub")).unwrap();
    fs::write(input.join("sub/f"), "old").unwrap();
    let out = b.dir.path().join("o");
    fs::create_dir(&out).unwrap();
    let script = "cd /in/tree; cat sub/f; cat sub/f; for f in sub/f sub/new new; do (echo y > $f) 2>/dev/null && echo WROTE $f; done; \
        mkdir sub/d 2>/dev/null && echo MADE; rm sub/f 2>/dev/null && echo REMOVED; mv sub/f sub/g 2>/dev/null && echo MOVED; \
        chmod 777 sub/f 2>/dev/null && echo CHANGED; touch -d 2000-01-01 sub/f 2>/dev/null && echo TOUCHED; cat sub/f";
    let run = Run {
        name: "t".into(),
        rootfs: b.rootfs.clone(),
        command: ["/bin/sh", "-c", script].map(String::from).into(),
        inputs: vec![("tree".into(), input.clone())],
        out: out.clone(),
        log: b.dir.path().join("log"),
        max_log_bytes: 10_000,
        limits: LIMITS,
        resources: RESOURCES,
        network: Default::default(),
        hosts: None,
    };
    let modified = fs::metadata(input.join("sub/f")).unwrap().modified().unwrap();
    assert_eq!(b.sandbox.run(&run, &|| false), Some(ok()));
    let log = fs::read_to_string(&run.log).unwrap();
    assert_eq!(log.trim(), "oldoldold", "{log}");
    let names = |dir: &Path| {
        let mut n: Vec<_> = fs::read_dir(dir).unwrap().map(|e| e.unwrap().file_name()).collect();
        n.sort();
        n
    };
    assert_eq!(names(&input), ["sub"]);
    assert_eq!(names(&input.join("sub")), ["f"]);
    assert_eq!(fs::read_to_string(input.join("sub/f")).unwrap(), "old");
    assert_eq!(fs::metadata(input.join("sub/f")).unwrap().modified().unwrap(), modified);
}

#[test]
fn has_no_capabilities() {
    let b = sandbox!();
    let (_, log, _) = b.run("id -u; grep -E '^(Cap|NoNewPrivs)' /proc/self/status; true");
    // SAFETY: geteuid can't fail.
    let uid = if unsafe { libc::geteuid() } == 0 { "65534" } else { "0" };
    assert!(log.starts_with(uid), "{log}");
    for line in log.lines().filter(|l| l.starts_with("Cap")) {
        assert!(line.ends_with("0000000000000000"), "{log}");
    }
}

#[test]
fn sees_neither_the_node_nor_other_steps() {
    let b = sandbox!();
    let secret = b.dir.path().join("secret");
    fs::write(&secret, "SECRET").unwrap();
    let (_, log, _) = b.run(&format!(
        "cat {s} 2>/dev/null; cat /proc/1/root{s} 2>/dev/null; cat /out/../{s} 2>/dev/null; env; ps; ls /home /root /var/lib 2>/dev/null; true",
        s = secret.display()
    ));
    for bad in ["SECRET", "systemd", "EXECUTOR", "CARGO"] {
        assert!(!log.contains(bad), "{log}");
    }
}

#[test]
fn a_link_in_out_reaches_nothing_on_the_node() {
    let b = sandbox!();
    let (end, _, out) = b.run("ln -s /etc/passwd /out/o; ln -s / /out/root; true");
    assert_eq!(end, ok());
    let to = b.dir.path().join("taken");
    assert_eq!(
        executor::files::take(&out.join("o"), &to, 1 << 20, &|| false).unwrap(),
        executor::files::Taken::Refused
    );
    // The scan of its size doesn't follow it either.
    assert!(executor::files::usage(&out, u64::MAX) < 1 << 20);
}

#[test]
fn memory_is_limited() {
    let b = sandbox!();
    let (end, log, _) = b.run("head -c 1000000000 /dev/zero | tail");
    assert_eq!(end, End::Limit { limit: Limit::Memory }, "{log}");
}

#[test]
fn disk_is_limited() {
    let b = sandbox!();
    let started = Instant::now();
    let (end, log, out) = b.run("cat /dev/zero > /out/o");
    assert_eq!(end, End::Limit { limit: Limit::Disk }, "{log}");
    assert!(started.elapsed() < Duration::from_secs(10));
    assert!(fs::metadata(out.join("o")).unwrap().len() < 4 << 30);
    let (end, log, _) = b.run("i=0; while true; do : > /out/f$i; i=$((i+1)); done");
    assert_eq!(end, End::Limit { limit: Limit::Disk }, "{log}");
    // Deleted files that are still open take space too, until the step ends.
    let (end, _, _) = b.run("cat /dev/zero > /tmp/o");
    assert_ne!(end, ok());
}

#[test]
fn processes_are_limited() {
    let b = sandbox!();
    let started = Instant::now();
    let stop = || started.elapsed() > Duration::from_secs(20);
    let (end, log, _) = b.run_until("f() { f | f & }; f; sleep 5; exit 7", LIMITS, &stop);
    assert_ne!(end, Some(ok()), "{log}");
    // The node is fine: the next step runs.
    assert_eq!(b.run("true").0, ok());
}

#[test]
fn output_is_cut_and_never_blocks() {
    let b = sandbox!();
    let (end, log, _) = b.run("head -c 3000000 /dev/zero | tr '\\0' x; exit 0");
    assert_eq!(end, ok());
    assert_eq!(log.len(), 10_000);
}

#[test]
fn stops_at_once_and_leaves_nothing_running() {
    let b = sandbox!();
    let started = Instant::now();
    let stop = || started.elapsed() > Duration::from_secs(1);
    let (end, _, _) = b.run_until(
        "trap '' TERM INT HUP; (while true; do :; done) & while true; do :; done",
        LIMITS,
        &stop,
    );
    assert_eq!(end, None);
    assert!(started.elapsed() < Duration::from_secs(6), "{:?}", started.elapsed());
    std::thread::sleep(Duration::from_millis(300));
    let ps = std::process::Command::new("ps").args(["-eo", "args"]).output().unwrap();
    let needle = b.dir.path().display().to_string();
    let text = String::from_utf8_lossy(&ps.stdout);
    assert!(!text.lines().any(|l| l.contains(&needle)), "{text}");
}

#[test]
fn a_step_that_leaves_processes_behind_still_ends() {
    let b = sandbox!();
    let started = Instant::now();
    assert_eq!(b.run("(sleep 100 &) ; exit 0").0, ok());
    assert!(started.elapsed() < Duration::from_secs(10));
}

#[test]
fn steps_do_not_share_tmp() {
    let b = sandbox!();
    b.run("echo x > /tmp/left");
    let (_, log, _) = b.run("ls /tmp");
    assert!(!log.contains("left"));
}

#[test]
fn a_broken_image_is_a_sandbox_error_or_a_failed_step() {
    let b = sandbox!();
    let empty = b.dir.path().join("empty");
    fs::create_dir(&empty).unwrap();
    let broken = Box_ {
        rootfs: empty,
        dir: tempfile::tempdir().unwrap(),
        sandbox: Runsc {
            binary: b.sandbox.binary.clone(),
            work: b.dir.path().join("w2"),
        },
    };
    let end = broken.run("true").0;
    // Nothing that could count against a submission (`decide`: codes 1 to 125).
    assert!(!matches!(end, End::Exited { code: 0..=125 }), "{end:?}");
}

#[test]
fn time_is_limited_when_the_verifier_says_so() {
    let b = sandbox!();
    let started = Instant::now();
    let limits = Limits {
        seconds: Some(1),
        ..LIMITS
    };
    let (end, _, _) = b.run_until("while true; do :; done", limits, &|| false);
    assert_eq!(end, Some(End::Limit { limit: Limit::Time }));
    assert!(started.elapsed() < Duration::from_secs(8));
}

#[test]
fn the_self_test_passes_here() {
    let b = sandbox!();
    executor::selftest::run(
        &b.sandbox,
        b.dir.path(),
        env!("CARGO_BIN_EXE_proofexchange-executor").as_ref(),
    )
    .unwrap();
}

/// A sandbox that isn't one.
struct Broken(fn(&Run) -> Option<End>);

impl Sandbox for Broken {
    fn run(&self, run: &Run, _: &dyn Fn() -> bool) -> Option<End> {
        (self.0)(run)
    }
}

#[test]
fn the_self_test_fails_on_a_broken_node() {
    let program = env!("CARGO_BIN_EXE_proofexchange-executor");
    let cases: [fn(&Run) -> Option<End>; 4] = [
        // Inputs can't be read.
        |_| Some(End::Exited { code: 1 }),
        // Claims success and makes nothing.
        |_| Some(End::Exited { code: 0 }),
        // No limits: every step just ends.
        |r| {
            fs::write(r.out.join("o"), "a file from outside").unwrap();
            Some(End::Exited {
                code: if r.name == "fail" { 7 } else { 0 },
            })
        },
        |_| {
            Some(End::SandboxError {
                message: "no runsc".into(),
            })
        },
    ];
    for case in cases {
        let dir = tempfile::tempdir().unwrap();
        assert!(executor::selftest::run(&Broken(case), dir.path(), program.as_ref()).is_err());
    }
}

/// Built from the inside out, so every path the step uses is short, and the file is out of our reach.
#[test]
fn disk_is_limited_however_deep_the_files_are() {
    let b = sandbox!();
    let script = "cd /out; mkdir leaf; exec 3> leaf/big; cur=leaf; i=0; \
        while [ $i -lt 60 ]; do n=$(printf 'a%.0s' $(seq 1 99))$i; mkdir $n && mv $cur $n/ || exit 3; cur=$n; i=$((i+1)); done; \
        mv $cur /out/nest; dd if=/dev/zero bs=1M count=300 >&3";
    let (end, log, _) = b.run(script);
    assert_eq!(end, End::Limit { limit: Limit::Disk }, "{log}");
}

/// As root: a step that outruns every look at its files still can't fill the node.
#[test]
fn out_is_a_file_system_of_its_own() {
    // SAFETY: geteuid can't fail.
    if unsafe { libc::geteuid() } != 0 {
        return eprintln!("skipped: not root");
    }
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("out");
    let out = executor::outdir::OutDir::create(&path, 8).unwrap();
    let full = fs::write(out.path.join("big"), vec![1; 200 << 20]);
    assert!(full.is_err(), "200 MB fit into 8");
    drop(out);
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 0);
}

/// As root, an archive isn't copied: the step works on top of it.
#[test]
fn an_archive_grows_without_being_changed() {
    let b = sandbox!();
    let base = b.dir.path().join("base");
    fs::create_dir_all(base.join("sub")).unwrap();
    for (name, text) in [("old", "old"), ("sub/old", "old")] {
        fs::write(base.join(name), text).unwrap();
    }
    let out = executor::outdir::OutDir::create(&b.dir.path().join("o"), 8).unwrap();
    let added = out.grow("lib", &base).unwrap();
    let run = Run {
        name: "t".into(),
        rootfs: b.rootfs.clone(),
        command: [
            "/bin/sh",
            "-c",
            "cd /out/lib; cat old sub/old; echo evil > old; rm sub/old; echo new > sub/new; mkdir d; echo x > d/y",
        ]
        .map(String::from)
        .into(),
        inputs: vec![],
        out: out.path.clone(),
        log: b.dir.path().join("log"),
        max_log_bytes: 1000,
        limits: LIMITS,
        resources: RESOURCES,
        network: Default::default(),
        hosts: None,
    };
    assert_eq!(b.sandbox.run(&run, &|| false), Some(ok()));
    assert_eq!(fs::read_to_string(&run.log).unwrap().trim(), "oldold");
    assert_eq!(executor::trees::add(&added, &base, 1000, &|| false).unwrap(), Some(2));
    for (name, text) in [("old", "old"), ("sub/old", "old"), ("sub/new", "new\n"), ("d/y", "x\n")] {
        assert_eq!(fs::read_to_string(base.join(name)).unwrap(), text, "{name}");
    }
    drop(out);
    assert!(!b.dir.path().join("o.fs").exists() && !b.dir.path().join("o").exists());
}

/// A file with holes takes no space here, but a copy of it does.
#[test]
fn disk_is_limited_for_files_with_holes_too() {
    let b = sandbox!();
    let (end, log, _) = b.run("truncate -s 20G /out/big || dd if=/dev/zero of=/out/big bs=1 count=1 seek=20G; exit 0");
    assert_eq!(end, End::Limit { limit: Limit::Disk }, "{log}");
}

#[test]
fn tells_a_step_once_to_save_what_it_has() {
    let b = sandbox!();
    let started = Instant::now();
    let save = || started.elapsed() > Duration::from_secs(2);
    let stop = || started.elapsed() > Duration::from_secs(30);
    // Whatever it was running at the time, and however long it then takes.
    let script = "n=0; trap 'n=$((n+1)); echo told >> /out/o; sleep 2; exit 75' TERM; while true; do sleep 0.1; done";
    let (end, log, out) = b.run_saving(script, LIMITS, &stop, &save);
    assert_eq!(end, Some(End::Exited { code: 75 }), "{log}");
    assert_eq!(fs::read_to_string(out.join("o")).unwrap(), "told\n");
}

/// Namespace files (`nsfs`) mounted at or below `dir`, from `/proc/self/mountinfo`.
/// Only below `dir`: other tests run sandboxes at the same time.
fn namespaces_mounted_under(dir: &Path) -> usize {
    let info = fs::read_to_string("/proc/self/mountinfo").unwrap();
    info.lines()
        .filter(|l| {
            let Some((mount, fs)) = l.split_once(" - ") else {
                return false;
            };
            let at = mount.split(' ').nth(4).unwrap_or_default();
            fs.starts_with("nsfs ") && Path::new(at).starts_with(dir)
        })
        .count()
}

fn root() -> bool {
    // SAFETY: geteuid has no preconditions and can't fail.
    unsafe { libc::geteuid() == 0 }
}

/// #90: as root, runsc leaves an empty network namespace mounted under its state
/// directory (`null-netns`). Once the sandbox is dropped, nothing of it is left.
#[test]
fn a_sandbox_leaves_no_namespace_mounted() {
    let b = sandbox!();
    let dir = b.dir.path().to_path_buf();
    assert_eq!(namespaces_mounted_under(&dir), 0);
    assert_eq!(b.run("true").0, ok());
    // Without root, runsc mounts it in a mount namespace of its own, gone with runsc.
    if root() {
        assert!(
            namespaces_mounted_under(&dir) > 0,
            "runsc mounted no namespace, so this test checks nothing"
        );
    }
    drop(b);
    assert_eq!(namespaces_mounted_under(&dir), 0);
    assert!(!dir.exists(), "the test's directory could not be removed");
}

/// #90: sandboxes started at once can stack mounts of the namespace; all of them go.
/// Needs root, not runsc.
#[test]
fn stacked_namespace_mounts_all_go() {
    if !root() {
        return eprintln!("skipped: not root");
    }
    let dir = tempfile::tempdir().unwrap();
    let sandbox = Runsc {
        binary: "runsc".into(),
        work: dir.path().join("runsc"),
    };
    let at = sandbox.work.join("state").join("null-netns");
    fs::create_dir_all(at.parent().unwrap()).unwrap();
    fs::write(&at, "").unwrap();
    for _ in 0..3 {
        let bind = std::process::Command::new("mount")
            .args(["--bind", "/proc/self/ns/net"])
            .arg(&at)
            .status()
            .unwrap();
        assert!(bind.success());
    }
    assert_eq!(namespaces_mounted_under(dir.path()), 3);
    drop(sandbox);
    assert_eq!(namespaces_mounted_under(dir.path()), 0);
    assert!(!at.exists());
}
