//! Hostile images, unpacked in the real sandbox. Needs `EXECUTOR_TEST_RUNSC` and
//! `EXECUTOR_TEST_GIT_ROOTFS` (the tools) and skips itself without them.
use executor::api::Api;
use executor::contract::{Copy, End, ImageLease, ImageReport};
use executor::files::sha256_hex;
use executor::images::BadCopy;
use executor::images::{Images, TOOLS, digest_of};
use executor::runsc::Runsc;
use executor::sandbox::{Run, Sandbox};
use std::fs;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};

struct Nothing;

impl Sandbox for Nothing {
    fn run(&self, _: &Run, _: &dyn Fn() -> bool) -> Option<End> {
        panic!("nothing should run")
    }
}

const IMAGE: &str = "ghcr.io/x/y@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

// `runsc` first: fields drop in order, and it unmounts what would keep `dir` from being removed.
struct Setup {
    runsc: Runsc,
    dir: tempfile::TempDir,
}

fn setup() -> Option<Setup> {
    let binary = PathBuf::from(std::env::var_os("EXECUTOR_TEST_RUNSC")?);
    let tools = PathBuf::from(std::env::var_os("EXECUTOR_TEST_GIT_ROOTFS")?);
    let dir = tempfile::tempdir().unwrap();
    let runsc = Runsc {
        binary,
        work: dir.path().join("runsc"),
    };
    fs::create_dir_all(&runsc.work).unwrap();
    fs::create_dir(dir.path().join("i")).unwrap();
    std::os::unix::fs::symlink(tools, dir.path().join("i").join(digest_of(TOOLS).unwrap())).unwrap();
    Some(Setup { dir, runsc })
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
    /// With a crane that runs this script.
    fn images(&self, crane: &str) -> Images<'_> {
        let path = self.dir.path().join("crane");
        let _ = fs::remove_file(&path);
        fs::write(&path, format!("#!/bin/sh\n{crane}\n")).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
        Images {
            dir: self.dir.path().join("i"),
            crane: path,
            max_bytes: 20 << 20,
            sandbox: &self.runsc,
        }
    }

    /// An archive that python makes.
    fn archive(&self, python: &str) -> PathBuf {
        let to = self.dir.path().join("made.tar");
        let script = format!(
            "import tarfile,io,sys\nt=tarfile.open(sys.argv[1],'w')\n\
             def f(n,d=b'x',**k):\n i=tarfile.TarInfo(n); i.size=len(d); i.mode=0o644\n for a,v in k.items(): setattr(i,a,v)\n t.addfile(i,io.BytesIO(d))\n{python}\nt.close()"
        );
        let made = Command::new("python3")
            .args(["-I", "-c", &script])
            .arg(&to)
            .status()
            .unwrap();
        assert!(made.success());
        to
    }

    fn left(&self) -> usize {
        fs::read_dir(self.dir.path().join("i")).unwrap().count()
    }
}

const GO: &dyn Fn() -> bool = &|| false;

#[test]
fn takes_images_by_digest_only() {
    let d = "a".repeat(64);
    assert_eq!(digest_of(&format!("ghcr.io/x/y@sha256:{d}")).unwrap(), d);
    for bad in [
        "x",
        "x:latest",
        "--x@sha256:",
        &format!("-x@sha256:{d}"),
        &format!("x y@sha256:{d}"),
        "x@sha256:../..",
    ] {
        assert!(digest_of(bad).is_err(), "{bad}");
    }
}

#[test]
fn leaves_nothing_behind_when_fetching_fails() {
    let dir = tempfile::tempdir().unwrap();
    let images = Images {
        dir: dir.path().into(),
        crane: "/bin/false".into(),
        max_bytes: 100,
        sandbox: &Nothing,
    };
    assert!(images.rootfs(IMAGE, None, GO).is_err());
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 0);
}

#[test]
fn refuses_an_image_that_is_too_large() {
    let s = setup!();
    assert!(s.images("exec cat /dev/zero").rootfs(IMAGE, None, GO).is_err());
    assert_eq!(s.left(), 1);
}

#[test]
fn unpacks_files_links_and_modes_and_gives_it_mount_points() {
    let s = setup!();
    let tar = s.archive("f('bin/sh',mode=0o755)\nf('bin/su',mode=0o4755)\nf('etc/x')\nf('usr/dev/y')\nf('dev/z')\nf('l',b'',type=tarfile.SYMTYPE,linkname='/etc/x')\nf('in',b'',type=tarfile.SYMTYPE,linkname='/etc')");
    let images = s.images(&format!("exec cat {}", tar.display()));
    let root = images.rootfs(IMAGE, None, GO).unwrap();
    assert_eq!(fs::read_link(root.join("l")).unwrap(), Path::new("/etc/x"));
    assert!(root.join("usr/dev/y").exists() && !root.join("dev/z").exists());
    assert!(fs::symlink_metadata(root.join("in")).unwrap().is_dir());
    assert_eq!(fs::metadata(root.join("bin/sh")).unwrap().mode() & 0o777, 0o755);
    // Again without fetching.
    assert_eq!(s.images("exit 1").rootfs(IMAGE, None, GO).unwrap(), root);
}

#[test]
fn an_archive_reaches_nothing_outside() {
    let s = setup!();
    let canary = s.dir.path().join("canary");
    fs::create_dir(&canary).unwrap();
    let c = canary.display();
    for python in [
        format!("f('a',b'',type=tarfile.SYMTYPE,linkname='{c}')\nf('a/evil')"),
        format!("f('{c}/evil')"),
        "f('../../../../../../../../../../../../tmp/evil-image')".into(),
        format!("f('h',b'',type=tarfile.LNKTYPE,linkname='{c}/../made.tar')"),
    ] {
        let tar = s.archive(&python);
        let images = s.images(&format!("exec cat {}", tar.display()));
        let _ = images.rootfs(IMAGE, None, GO);
        assert_eq!(fs::read_dir(&canary).unwrap().count(), 0, "{python}");
        assert!(!Path::new("/tmp/evil-image").exists());
        assert_eq!(fs::metadata(&tar).unwrap().nlink(), 1);
        let done = s.dir.path().join("i").join("a".repeat(64));
        let _ = Command::new("chmod").args(["-R", "u+rwX"]).arg(&done).status();
        let _ = fs::remove_dir_all(done);
    }
}

/// Keeps what is put, and serves it.
fn store() -> (String, Arc<Mutex<Vec<u8>>>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let kept = Arc::new(Mutex::new(Vec::new()));
    let (base, held) = (url.clone(), kept.clone());
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let mut stream = stream.unwrap();
            let (mut data, mut buffer) = (Vec::new(), [0; 65536]);
            let at = loop {
                let n = stream.read(&mut buffer).unwrap();
                data.extend_from_slice(&buffer[..n]);
                if let Some(i) = data.windows(4).position(|w| w == b"\r\n\r\n") {
                    break i + 4;
                }
            };
            let head = String::from_utf8_lossy(&data[..at]).to_lowercase();
            let length = head.lines().find_map(|l| l.strip_prefix("content-length: "));
            let length: usize = length.map_or(0, |v| v.trim().parse().unwrap());
            while data.len() < at + length {
                let n = stream.read(&mut buffer).unwrap();
                data.extend_from_slice(&buffer[..n]);
            }
            let body = data[at..].to_vec();
            let answer = if head.starts_with("get") {
                held.lock().unwrap().clone()
            } else if head.contains("/upload ") {
                let sent: serde_json::Value = serde_json::from_slice(&body).unwrap();
                let bytes = sent["file"]["bytes"].as_u64().unwrap();
                format!(r#"{{"url":"{base}/put","headers":{{"content-length":"{bytes}"}}}}"#).into_bytes()
            } else {
                *held.lock().unwrap() = body;
                Vec::new()
            };
            let _ = write!(
                stream,
                "HTTP/1.1 200 x\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
                answer.len()
            );
            let _ = stream.write_all(&answer);
        }
    });
    (url, kept)
}

fn lease(image: &str) -> ImageLease {
    ImageLease {
        image: image.into(),
        lease_no: 1,
        token: "t".into(),
        leased_for_ms: 60_000,
    }
}

/// Makes an image as a registry has it, below `dir`, with this file in it. Returns its name.
fn registry(dir: &Path, text: &str) -> String {
    let script = r#"
import gzip,hashlib,io,json,sys,tarfile
def put(b):
    h=hashlib.sha256(b).hexdigest(); open(sys.argv[1]+'/'+h,'wb').write(b); return {'digest':'sha256:'+h,'size':len(b)}
raw=io.BytesIO(); t=tarfile.open(fileobj=raw,mode='w')
d=tarfile.TarInfo('.'); d.type=tarfile.DIRTYPE; d.mode=0o755; t.addfile(d)
i=tarfile.TarInfo('./bin/sh'); i.size=len(sys.argv[2]); i.mode=0o755; t.addfile(i,io.BytesIO(sys.argv[2].encode())); t.close()
layer=raw.getvalue()
config=put(json.dumps({'architecture':'amd64','os':'linux','config':{},'rootfs':{'type':'layers','diff_ids':['sha256:'+hashlib.sha256(layer).hexdigest()]}}).encode())
t='application/vnd.oci.image.'
m=put(json.dumps({'schemaVersion':2,'mediaType':t+'manifest.v1+json','config':{**config,'mediaType':t+'config.v1+json'},'layers':[{**put(gzip.compress(layer,mtime=0)),'mediaType':t+'layer.v1.tar+gzip'}]}).encode())
l=put(json.dumps({'schemaVersion':2,'mediaType':t+'index.v1+json','manifests':[{**m,'mediaType':t+'manifest.v1+json','platform':{'os':'linux','architecture':'amd64'}}]}).encode())
print(l['digest'])
"#;
    fs::create_dir_all(dir).unwrap();
    let out = Command::new("python3")
        .args(["-I", "-c", script])
        .arg(dir)
        .arg(text)
        .output()
        .unwrap();
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    format!("ghcr.io/x/y@{}", String::from_utf8_lossy(&out.stdout).trim())
}

/// A crane for that registry, and the real one for what a node serves itself.
fn crane(registry: &Path, real: &str) -> String {
    format!(
        "case $1 in manifest|blob) cat {}/${{2##*:}} 2>/dev/null || {{ echo MANIFEST_UNKNOWN >&2; exit 1; }};; *) exec {real} \"$@\";; esac",
        registry.display()
    )
}

#[test]
fn copies_an_image_and_trusts_only_its_digest() {
    let s = setup!();
    let Ok(real) = std::env::var("EXECUTOR_TEST_CRANE") else {
        return eprintln!("skipped: no crane");
    };
    let dir = s.dir.path().join("registry");
    let (image, other) = (registry(&dir, "shell"), registry(&dir, "evil"));
    let (url, kept) = store();
    let api = Api::new(&url, "t", true).unwrap();
    let copy_of = |image: &str| {
        let copier = s.images(&crane(&dir, &real));
        match copier.copy(&api, &lease(image), s.dir.path(), GO).unwrap() {
            ImageReport::Copied { sha256, bytes } => {
                let stored = kept.lock().unwrap().clone();
                assert_eq!((sha256_hex(&stored), stored.len() as u64), (sha256.clone(), bytes));
                (
                    Copy {
                        url: format!("{url}/get"),
                        sha256,
                    },
                    stored,
                )
            }
            report => panic!("{report:?}"),
        }
    };
    let (copy, _) = copy_of(&image);
    let only_local = format!("case $1 in export) exec {real} \"$@\";; *) exit 1;; esac");
    let root = s.images(&only_local).rootfs(&image, Some((&copy, &api)), GO).unwrap();
    assert_eq!(fs::read_to_string(root.join("bin/sh")).unwrap(), "shell");
    fs::remove_dir_all(&root).unwrap();

    // What this node gets wrong says nothing about the copy.
    for broken in ["exit 1", "echo no space left on device >&2; exit 1"] {
        let failed = s.images(broken).rootfs(&image, Some((&copy, &api)), GO).unwrap_err();
        assert!(failed.downcast_ref::<BadCopy>().is_none(), "{failed:#}");
    }
    let small = executor::images::Images {
        max_bytes: 10,
        ..s.images(&only_local)
    };
    let failed = small.rootfs(&image, Some((&copy, &api)), GO).unwrap_err();
    assert!(failed.downcast_ref::<BadCopy>().is_none(), "{failed:#}");

    // Garbage under the hash that was reported.
    let good = std::mem::replace(&mut *kept.lock().unwrap(), b"garbage".repeat(1000));
    let garbage = Copy {
        url: copy.url.clone(),
        sha256: sha256_hex(&b"garbage".repeat(1000)),
    };
    let bad = s
        .images(&only_local)
        .rootfs(&image, Some((&garbage, &api)), GO)
        .unwrap_err();
    assert!(bad.downcast_ref::<BadCopy>().is_some(), "{bad:#}");
    *kept.lock().unwrap() = good;

    // A copy of another image, though its hash is the one that was reported.
    let (wrong, stored) = copy_of(&other);
    let bad = s
        .images(&only_local)
        .rootfs(&image, Some((&wrong, &api)), GO)
        .unwrap_err();
    let bad = bad.downcast_ref::<BadCopy>().unwrap();
    assert_eq!((&bad.sha256, image.ends_with(&bad.digest)), (&wrong.sha256, true));
    // Or one with other bytes under the right names.
    let text = String::from_utf8_lossy(&stored).len();
    assert!(text > 0);
    *kept.lock().unwrap() = b"other".to_vec();
    assert!(s.images(&only_local).rootfs(&image, Some((&copy, &api)), GO).is_err());
}

#[test]
fn says_why_an_image_is_refused_and_when_it_is_our_fault() {
    let s = setup!();
    let api = Api::new("http://127.0.0.1:1", "t", true).unwrap();
    let copy = |crane: &str| s.images(crane).copy(&api, &lease(IMAGE), s.dir.path(), GO);
    for (crane, error) in [
        ("echo MANIFEST_UNKNOWN >&2; exit 1", "image_not_found"),
        ("exec cat /dev/zero", "image_too_large"),
    ] {
        assert_eq!(copy(crane).unwrap(), ImageReport::refused(error), "{crane}");
    }
    for crane in ["echo 'connection refused' >&2; exit 1", "echo '{}'"] {
        assert!(copy(crane).is_err());
    }
    let elsewhere = lease(&IMAGE.replace("ghcr.io", "127.0.0.1:5000"));
    assert!(s.images("exit 1").copy(&api, &elsewhere, s.dir.path(), GO).is_err());
}

/// A fault of the node while it unpacks: what the sandbox ends with, and what tar said.
struct Broken(Option<End>, &'static str);

impl Sandbox for Broken {
    fn run(&self, run: &Run, _: &dyn Fn() -> bool) -> Option<End> {
        fs::write(&run.log, self.1).unwrap();
        self.0.clone()
    }
}

/// What `rootfs` says of a good-looking copy (its hash is right) when the node fails with `sandbox`.
fn unpacked_on(sandbox: &Broken) -> anyhow::Error {
    let dir = tempfile::tempdir().unwrap();
    fs::create_dir_all(dir.path().join(digest_of(TOOLS).unwrap())).unwrap();
    let (url, kept) = store();
    *kept.lock().unwrap() = b"a copy that nothing ever read".to_vec();
    let copy = Copy {
        url: format!("{url}/get"),
        sha256: sha256_hex(&kept.lock().unwrap()),
    };
    let api = Api::new(&url, "t", true).unwrap();
    let images = Images {
        dir: dir.path().into(),
        crane: "/bin/false".into(),
        max_bytes: 20 << 20,
        sandbox,
    };
    images.rootfs(IMAGE, Some((&copy, &api)), GO).unwrap_err()
}

// `copies_an_image_and_trusts_only_its_digest` covers crane failing and a too small `max_bytes`; these two
// cover the unpacking sandbox: it can't start, or the node's disk is full while tar writes.
#[test]
fn re8_2_a_copy_is_not_blamed_when_the_node_cant_start_a_sandbox() {
    let err = unpacked_on(&Broken(None, ""));
    assert!(err.downcast_ref::<BadCopy>().is_none(), "{err:#}");
}

/// GNU tar exits 2 both for an archive it can't read and for one it can't write out (ENOSPC on `/out`,
/// which is a bind mount of the node's own disk). Only the first is the copy's fault.
#[test]
fn re8_2_a_copy_is_not_blamed_when_the_node_s_disk_is_full() {
    // What GNU tar 1.35 says when it fills a 1 MB tmpfs with a good 3 MB archive (it exits 2).
    let said = "tar: root/bin/sh: Wrote only 5632 of 10240 bytes\n\
                tar: Exiting with failure status due to previous errors\n";
    let err = unpacked_on(&Broken(Some(End::Exited { code: 2 }), said));
    assert!(err.downcast_ref::<BadCopy>().is_none(), "{err:#}");
}

impl Setup {
    /// What `rootfs` says of an image that unpacks `python`'s archive, here that it can't.
    fn unpack_fails(&self, python: &str) -> anyhow::Error {
        let tar = self.archive(python);
        self.images(&format!("exec cat {}", tar.display()))
            .rootfs(IMAGE, None, GO)
            .unwrap_err()
    }
}

/// A small tmpfs under the images folder, for real: needs root, else the test skips. Unmounted when dropped.
struct Small(PathBuf);

impl Small {
    /// `None` skips the test, except where CI says it runs as root (`EXECUTOR_TEST_REQUIRE_ROOT`):
    /// there a skip would pass unseen, so it fails instead.
    fn mount(s: &Setup, options: &str) -> Option<Small> {
        let small = Self::try_mount(s, options);
        assert!(
            small.is_some() || std::env::var_os("EXECUTOR_TEST_REQUIRE_ROOT").is_none(),
            "EXECUTOR_TEST_REQUIRE_ROOT is set, but no tmpfs ({options}) or no EXECUTOR_TEST_GIT_ROOTFS"
        );
        small
    }

    fn try_mount(s: &Setup, options: &str) -> Option<Small> {
        let at = s.dir.path().join("i");
        let root = fs::metadata("/proc/self").is_ok_and(|m| m.uid() == 0);
        let args = ["-t", "tmpfs", "-o", options, "tmpfs"];
        let small = (root && Command::new("mount").args(args).arg(&at).status().ok()?.success()).then(|| Small(at))?;
        let tools = std::env::var_os("EXECUTOR_TEST_GIT_ROOTFS")?;
        std::os::unix::fs::symlink(tools, small.0.join(digest_of(TOOLS).unwrap())).unwrap();
        Some(small)
    }
}

impl Drop for Small {
    fn drop(&mut self) {
        let _ = Command::new("umount").arg(&self.0).status();
    }
}

/// RE8-2 on a real disk: the node's disk is what fails tar, so that is `NoRoom`, from bytes or from inodes.
#[test]
fn re8_2_tar_on_a_full_disk_is_no_room() {
    for (disk, python) in [
        // 2,500 files take 10 MB of pages, from a 2.5 MB archive.
        ("size=4m", "[f('d/%d'%i) for i in range(2500)]"),
        // Room for bytes, not for 600 files.
        ("size=128m,nr_inodes=300", "[f('d/%d'%i,b'') for i in range(600)]"),
    ] {
        let s = setup!();
        let Some(_small) = Small::mount(&s, disk) else {
            return eprintln!("skipped: no root or tmpfs");
        };
        let err = s.unpack_fails(python);
        assert!(
            err.is::<executor::cache::NoRoom>() && err.downcast_ref::<BadCopy>().is_none(),
            "{disk}: {err:#}"
        );
    }
}

/// With room, a failing unpack is the archive's fault, not the node's.
#[test]
fn re8_2_a_bad_archive_on_a_roomy_disk_is_not_no_room() {
    let s = setup!();
    let err = s.unpack_fails("f('x')\nf('x/y')");
    assert!(!err.is::<executor::cache::NoRoom>(), "{err:#}");
}
