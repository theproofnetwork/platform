//! Before a node leases anything, it checks that its own sandbox does what a
//! verdict relies on. A node where a step can't read its input would reject
//! valid submissions; one whose sandbox has a network or no memory limit isn't safe.
//!
//! The sandbox runs this very program with `CHILD`, from a root file system
//! made of it and the libraries it has loaded, so nothing needs fetching.
use crate::contract::{End, Limit, Limits, Resources};
use crate::files::{self, Taken};
use crate::outdir::OutDir;
use crate::sandbox::{Run, Sandbox};
use crate::trees;
use anyhow::{Context, Result, ensure};
use std::fs;
use std::net::{SocketAddr, TcpStream};
use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::time::{Duration, Instant};

pub const CHILD: &str = "--self-test";
const TEXT: &str = "a file from outside";

/// What the sandboxed side does. Returns its exit code.
pub fn child(what: &str) -> i32 {
    match what {
        "memory" => {
            let mut hoard = Vec::new();
            loop {
                hoard.push(vec![1u8; 1 << 20]);
            }
        }
        "fail" => 7,
        _ => match checks() {
            Ok(()) => 0,
            Err(e) => {
                println!("{e:#}");
                1
            }
        },
    }
}

fn checks() -> Result<()> {
    ensure!(
        fs::read_to_string("/in/job.x").context("read the input")? == TEXT,
        "another input"
    );
    ensure!(
        fs::read_to_string("/in/job.tree/f").context("read a directory")? == TEXT,
        "another file"
    );
    ensure!(fs::write("/in/job.tree/g", "y").is_err(), "a directory can be written");
    fs::write("/out/o", TEXT).context("write the output")?;
    fs::write("/tmp/t", "x").context("write to /tmp")?;
    ensure!(fs::write("/in/job.x", "y").is_err(), "the input can be written");
    ensure!(fs::write("/x", "y").is_err(), "the root can be written");
    for address in ["1.1.1.1:443", "169.254.169.254:80"] {
        let address: SocketAddr = address.parse()?;
        ensure!(
            TcpStream::connect_timeout(&address, Duration::from_secs(2)).is_err(),
            "there is a network"
        );
    }
    Ok(())
}

/// Fails unless the sandbox behaves. `program` is this program.
pub fn run(sandbox: &dyn Sandbox, work: &Path, program: &Path) -> Result<()> {
    let dir = work.join("selftest");
    if dir.exists() {
        crate::outdir::sweep(&dir);
        fs::remove_dir_all(&dir)?;
    }
    let rootfs = dir.join("rootfs");
    make_rootfs(&rootfs, program)?;
    let input = dir.join("input");
    fs::write(&input, TEXT)?;
    // A directory, as it comes from the store.
    let (made, packed, tree) = (dir.join("made"), dir.join("packed"), dir.join("tree"));
    fs::create_dir(&made)?;
    fs::write(made.join("f"), TEXT)?;
    trees::pack(&made, &packed, &|| false).context("self-test: pack a directory")?;
    trees::unpack(&packed, &tree, 1 << 20, &|| false).context("self-test: unpack a directory")?;

    let started = Instant::now();
    let go = |what: &str| -> Result<(Option<End>, OutDir, String)> {
        let out = dir.join(format!("{what}.out"));
        let held = OutDir::create(&out, 8)?;
        let run = Run {
            name: what.into(),
            rootfs: rootfs.clone(),
            command: vec!["/self".into(), CHILD.into(), what.into()],
            inputs: vec![("job.x".into(), input.clone()), ("job.tree".into(), tree.clone())],
            out: held.path.clone(),
            log: dir.join(format!("{what}.log")),
            max_log_bytes: 10_000,
            limits: Limits {
                pids: 50,
                seconds: Some(60),
            },
            resources: Resources {
                cpus: 1,
                memory_mb: 64,
                disk_mb: 8,
            },
            network: Default::default(),
            hosts: None,
        };
        let end = sandbox.run(&run, &|| started.elapsed() > Duration::from_secs(180));
        Ok((end, held, fs::read_to_string(&run.log).unwrap_or_default()))
    };
    let (end, out, log) = go("check")?;
    ensure!(end == Some(End::Exited { code: 0 }), "self-test: {end:?}: {log}");
    let taken = files::take(&out.path.join("o"), &dir.join("o"), 100, &|| false)?;
    let sha256 = files::sha256_hex(TEXT.as_bytes());
    ensure!(
        taken
            == Taken::Ok {
                sha256,
                bytes: TEXT.len() as u64
            },
        "self-test: the output is {taken:?}"
    );
    drop(out);
    let (end, _, log) = go("fail")?;
    ensure!(
        end == Some(End::Exited { code: 7 }),
        "self-test: a failure is {end:?}: {log}"
    );
    let (end, _, log) = go("memory")?;
    ensure!(
        end == Some(End::Limit { limit: Limit::Memory }),
        "self-test: too much memory is {end:?}: {log}"
    );
    fs::remove_dir_all(&dir)?;
    Ok(())
}

/// This program, what it has loaded, and the mount points.
fn make_rootfs(rootfs: &Path, program: &Path) -> Result<()> {
    fs::create_dir_all(rootfs)?;
    for point in ["in", "out", "tmp", "proc", "dev"] {
        fs::create_dir(rootfs.join(point))?;
    }
    fs::copy(program, rootfs.join("self"))?;
    let maps = fs::read_to_string("/proc/self/maps")?;
    let mut libraries: Vec<&str> = maps
        .lines()
        .filter_map(|l| l.split_whitespace().nth(5))
        .filter(|p| p.starts_with('/') && p.contains(".so"))
        .collect();
    // The loader is named in the program itself.
    libraries.push("/lib64/ld-linux-x86-64.so.2");
    libraries.sort_unstable();
    libraries.dedup();
    for library in libraries {
        let to = rootfs.join(library.trim_start_matches('/'));
        fs::create_dir_all(to.parent().context("a library without a folder")?)?;
        fs::copy(library, &to)?;
        // Found there whatever folder the loader looks in first.
        let name = Path::new(library).file_name().context("a library without a name")?;
        fs::create_dir_all(rootfs.join("lib64"))?;
        let plain = rootfs.join("lib64").join(name);
        if !plain.exists() {
            fs::copy(library, plain)?;
        }
    }
    let mut open = vec![rootfs.to_path_buf()];
    while let Some(path) = open.pop() {
        fs::set_permissions(&path, fs::Permissions::from_mode(0o755))?;
        if path.is_dir() {
            open.extend(fs::read_dir(&path)?.flatten().map(|e| e.path()));
        }
    }
    Ok(())
}
