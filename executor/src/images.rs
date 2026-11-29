//! Verifier images, by digest, unpacked once per node. They are hostile:
//! `crane` fetches one and checks it against its digest, and what is in it is
//! only ever unpacked inside a sandbox. Our own copy of an image is the same
//! file system as one packed file.
use crate::api::Api;
use crate::contract::{Copy, Digest, End, ImageLease, ImageReport, Limits, Resources};
use crate::files;
use crate::oci::{self, Refers, Registry};
use crate::sandbox::{Run, Sandbox};
use crate::trees;
use anyhow::{Context, Result, bail, ensure};
use std::fs::{self, File, Permissions};
use std::io::Read;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

/// bash, tar, git and perl, and nothing of ours. `buildpack-deps:bookworm-scm`.
/// Unpacked without a sandbox, as the sandbox needs it: this digest is trusted.
pub const TOOLS: &str =
    "docker.io/library/buildpack-deps@sha256:43871fe79d288129dd83926d17113fc25c44a1ef5aef1244cea470c2cf7457a7";

pub struct Images<'a> {
    pub dir: PathBuf,
    pub crane: PathBuf,
    /// An unpacked image may be this large.
    pub max_bytes: u64,
    pub sandbox: &'a dyn Sandbox,
}

/// Our copy of an image isn't what its digest says, or nothing at all.
#[derive(Debug)]
pub struct BadCopy {
    pub digest: String,
    pub sha256: String,
    why: String,
}

impl std::fmt::Display for BadCopy {
    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        write!(f, "the copy of {} is bad: {}", self.digest, self.why)
    }
}

impl std::error::Error for BadCopy {}

/// Not something tar can read.
#[derive(Debug)]
struct NoArchive(String);

impl std::fmt::Display for NoArchive {
    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for NoArchive {}

/// The digest of `name@sha256:…`. Tags are refused.
pub fn digest_of(image: &str) -> Result<&str> {
    let Some((name, digest)) = image.split_once("@sha256:") else {
        bail!("image without a digest")
    };
    let plain = |c: char| c.is_ascii_lowercase() || c.is_ascii_digit() || "._-/:".contains(c);
    ensure!(
        crate::contract::is_sha256(digest)
            && name.starts_with(|c: char| c.is_ascii_lowercase() || c.is_ascii_digit())
            && name.chars().all(plain),
        "not an image"
    );
    Ok(digest)
}

impl Images<'_> {
    /// The unpacked image, fetched if it isn't there yet: from our copy, or from its registry.
    pub fn rootfs(&self, image: &str, copy: Option<(&Copy, &Api)>, stop: &dyn Fn() -> bool) -> Result<PathBuf> {
        let digest = digest_of(image)?;
        let done = self.dir.join(digest);
        if done.is_dir() {
            // When it was last used, for `unused`.
            let _ = fs::File::open(&done).and_then(|f| f.set_modified(std::time::SystemTime::now()));
            return Ok(done);
        }
        // Before anything of this image exists.
        let tools = if image == TOOLS {
            None
        } else {
            Some(self.rootfs(TOOLS, None, stop)?)
        };
        fs::create_dir_all(&self.dir)?;
        let work = self.dir.join(format!("{digest}.tmp"));
        if work.exists() {
            remove_tree(&work)?;
        }
        fs::create_dir(&work)?;
        let made = self.make(image, copy, tools.as_deref(), &work, stop);
        let made = made.and_then(|root| Ok(fs::rename(root, &done)?));
        remove_tree(&work)?;
        made.map(|()| done)
    }

    /// Unpacked images that may go for room, with when they were last used: all but these and the tools.
    pub fn unused(&self, keep: &[&str]) -> Vec<(std::time::SystemTime, PathBuf)> {
        let Ok(entries) = fs::read_dir(&self.dir) else {
            return Vec::new();
        };
        let tools = digest_of(TOOLS).unwrap_or_default();
        entries
            .flatten()
            .filter_map(|e| {
                let name = e.file_name().into_string().ok()?;
                let used = e.metadata().ok()?.modified().ok()?;
                (crate::contract::is_sha256(&name)
                    && name != tools
                    && !keep.contains(&name.as_str())
                    && e.path().is_dir())
                .then(|| (used, e.path()))
            })
            .collect()
    }

    /// The images unpacked here, by digest, the most recently used first, at most `max`.
    pub fn held(&self, max: usize) -> Vec<String> {
        held_in(&self.dir, max)
    }

    fn make(
        &self,
        image: &str,
        copy: Option<(&Copy, &Api)>,
        tools: Option<&Path>,
        work: &Path,
        stop: &dyn Fn() -> bool,
    ) -> Result<PathBuf> {
        let tar = work.join("image.tar");
        let exported = match (copy, tools) {
            (Some((copy, api)), Some(tools)) => {
                let packed = work.join("copy.tar");
                api.download(&copy.url, &copy.sha256, &packed, stop)?;
                let exported = self.export_copy(image, &packed, tools, work, &tar, stop);
                // The download was what the copy's hash says. So if it isn't an archive, or not of this
                // image, the copy itself is bad. Any other error is this node's.
                let why = match &exported {
                    Ok(Exported::NotFound | Exported::Mismatch) => Some("it isn't this image".into()),
                    Err(e) => e.downcast_ref::<NoArchive>().map(|n| n.0.clone()),
                    Ok(_) => None,
                };
                if let Some(why) = why.filter(|_| !stop()) {
                    return Err(BadCopy {
                        digest: digest_of(image)?.into(),
                        sha256: copy.sha256.clone(),
                        why,
                    }
                    .into());
                }
                exported?
            }
            _ => {
                ensure!(oci::is_public_registry(image), "not a public registry");
                self.export(image, &tar, stop)?
            }
        };
        ensure!(matches!(exported, Exported::Done), "fetching {image} failed");
        let root = work.join("root");
        match tools {
            Some(tools) => self.unpack_in_sandbox(tools, &tar, &root, work, stop)?,
            None => {
                fs::create_dir(&root)?;
                fs::set_permissions(&root, Permissions::from_mode(0o755))?;
                let unpacked = Command::new("tar")
                    .args(UNPACK)
                    .arg(&root)
                    .arg("-f")
                    .arg(&tar)
                    .status()?;
                ensure!(unpacked.success(), "unpacking {image} failed");
            }
        }
        fs::remove_file(&tar)?;
        // The mount points a read-only root can't make itself. Never through a link.
        for name in ["in", "out", "tmp", "proc", "dev"] {
            let point = root.join(name);
            if fs::symlink_metadata(&point).is_ok_and(|m| !m.is_dir()) {
                fs::remove_file(&point)?;
            }
            fs::create_dir_all(&point)?;
            fs::set_permissions(&point, Permissions::from_mode(0o755))?;
        }
        Ok(root)
    }

    /// From our copy: its blobs, served to `crane`, which checks each against the image's digest.
    fn export_copy(
        &self,
        image: &str,
        packed: &Path,
        tools: &Path,
        work: &Path,
        tar: &Path,
        stop: &dyn Fn() -> bool,
    ) -> Result<Exported> {
        let blobs = work.join("served");
        self.unpack_in_sandbox(tools, packed, &blobs, work, stop)?;
        let registry = Registry::serve(&blobs)?;
        let local = format!("{}/image@sha256:{}", registry.address, digest_of(image)?);
        let exported = self.export(&local, tar, stop)?;
        drop(registry);
        remove_tree(&blobs)?;
        Ok(exported)
    }

    /// tar reads an archive an attacker made, so it does that where it can harm nothing but the result.
    fn unpack_in_sandbox(
        &self,
        tools: &Path,
        tar: &Path,
        root: &Path,
        work: &Path,
        stop: &dyn Fn() -> bool,
    ) -> Result<()> {
        let out = work.join("unpack");
        fs::create_dir(&out)?;
        let run = Run {
            name: "unpack".into(),
            rootfs: tools.into(),
            // Into a folder of the sandbox's own: an archive may also say what mode its top has.
            command: ["/bin/sh", "-c", "mkdir /out/root && exec /bin/tar \"$@\"", "sh"]
                .iter()
                .chain(UNPACK)
                .chain(&["/out/root", "-f", "/in/image.tar"])
                .map(ToString::to_string)
                .collect(),
            inputs: vec![("image.tar".into(), tar.into())],
            out: out.clone(),
            log: work.join("log"),
            max_log_bytes: 10_000,
            limits: Limits {
                pids: 10,
                seconds: Some(1800),
            },
            resources: Resources {
                cpus: 2,
                memory_mb: 1024,
                disk_mb: self.max_bytes / 1_000_000 + 1,
            },
            network: Default::default(),
            hosts: None,
        };
        let end = self.sandbox.run(&run, stop).context("out of time")?;
        let log = fs::read_to_string(&run.log).unwrap_or_default();
        // tar also ends so when it can't write, as on a full disk. That isn't the archive's fault.
        if matches!(end, End::Exited { code: 1..=125 }) && UNREADABLE.iter().any(|said| log.contains(said)) {
            return Err(NoArchive(format!("unpacking ended with {end:?}: {log}")).into());
        }
        // Nor is a disk that filled meanwhile: the node had no room for it. Asked of the file
        // system, not of the log, which is on the same full disk and which the archive's names
        // can put any text in.
        let failed = || anyhow::anyhow!("unpacking ended with {end:?}: {log}");
        if matches!(end, End::Exited { code: 1..=125 }) {
            // Out of bytes or of inodes. If that can't be asked, tar's own failure is what is told.
            let (bytes, inodes) = crate::cache::free_of(&out).map_err(|e| failed().context(e))?;
            if bytes < FULL_BELOW || inodes < FULL_BELOW_INODES {
                let why = format!("unpacking ended with {end:?}, {bytes} bytes and {inodes} inodes free");
                return Err(failed().context(crate::cache::NoRoom(why)));
            }
        }
        ensure!(end == (End::Exited { code: 0 }), failed());
        fs::set_permissions(out.join("root"), Permissions::from_mode(0o755))?;
        fs::rename(out.join("root"), root)?;
        Ok(fs::remove_dir(out)?)
    }

    /// `crane export` applies the layers and gives one tar of the file system.
    fn export(&self, image: &str, to: &Path, stop: &dyn Fn() -> bool) -> Result<Exported> {
        let args = ["export", "--platform", "linux/amd64", image, "-"];
        self.crane(&args, to, self.max_bytes, stop)
    }

    /// What `crane` prints, up to a size.
    fn crane(&self, args: &[&str], to: &Path, max_bytes: u64, stop: &dyn Fn() -> bool) -> Result<Exported> {
        let errors = to.with_extension("err");
        let mut crane = Command::new("timeout")
            .arg("1800")
            .arg(&self.crane)
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(File::create(&errors)?)
            .spawn()
            .context("start crane")?;
        // Counted on the way: an image may be a compression bomb.
        let mut from = crane.stdout.take().context("crane's output")?;
        let mut file = File::create(to)?;
        let mut left = max_bytes;
        let mut stopped = false;
        let whole = loop {
            let n = std::io::copy(&mut (&mut from).take(64 << 20), &mut file)?;
            stopped |= stop();
            if n == 0 {
                break true;
            }
            if n > left || stopped {
                break false;
            }
            left -= n;
        };
        if !whole {
            let _ = crane.kill();
        }
        drop(from);
        let fetched = crane.wait()?;
        ensure!(!stopped, "out of time");
        if !whole {
            return Ok(Exported::TooLarge);
        }
        if fetched.success() {
            return Ok(Exported::Done);
        }
        let said = fs::read_to_string(&errors).unwrap_or_default();
        eprintln!("crane: {}", said.chars().take(500).collect::<String>());
        if ["checksum", "does not match", "mismatch"]
            .iter()
            .any(|m| said.contains(m))
        {
            return Ok(Exported::Mismatch);
        }
        let gone = ["MANIFEST_UNKNOWN", "NAME_UNKNOWN", "DENIED", "UNAUTHORIZED", "404"];
        ensure!(
            gone.iter().any(|g| said.contains(g)),
            "fetching {} failed",
            args.join(" ")
        );
        Ok(Exported::NotFound)
    }

    /// Fetch mode: copies an image into our store. An error is the node's failure.
    pub fn copy(&self, api: &Api, lease: &ImageLease, work: &Path, stop: &dyn Fn() -> bool) -> Result<ImageReport> {
        lease.check()?;
        let dir = work.join("image");
        if dir.exists() {
            fs::remove_dir_all(&dir)?;
        }
        fs::create_dir_all(&dir)?;
        let made = self.copy_in(api, lease, &dir, stop);
        remove_tree(&dir)?;
        made
    }

    fn copy_in(&self, api: &Api, lease: &ImageLease, dir: &Path, stop: &dyn Fn() -> bool) -> Result<ImageReport> {
        let blobs = dir.join("blobs");
        fs::create_dir(&blobs)?;
        ensure!(oci::is_public_registry(&lease.image), "not a public registry");
        let (name, digest) = lease.image.split_once("@sha256:").context("no digest")?;
        // A list of manifests, its manifest, and that one's blobs.
        let mut left = crate::contract::MAX_IMAGE_BYTES;
        let mut manifest = digest.to_owned();
        let refers = loop {
            match self.get(&["manifest"], name, &manifest, &blobs, &mut left, stop)? {
                Got::Done => {}
                Got::Not(report) => return Ok(report),
            }
            let bytes = files::read_small(&blobs.join(&manifest), 4 << 20).unwrap_or_default();
            match oci::refers(&bytes) {
                Ok(Refers::Manifest(next)) if next != manifest && !blobs.join(&next).exists() => manifest = next,
                Ok(Refers::Blobs(blobs)) => break blobs,
                Err(e) => {
                    eprintln!("image {}: {e:#}", lease.image);
                    return Ok(ImageReport::refused("image_invalid"));
                }
                Ok(Refers::Manifest(_)) => return Ok(ImageReport::refused("image_invalid")),
            }
        };
        for blob in refers {
            if !blobs.join(&blob).exists()
                && let Got::Not(report) = self.get(&["blob"], name, &blob, &blobs, &mut left, stop)?
            {
                return Ok(report);
            }
        }
        let packed = dir.join("copy.tar");
        let done = Command::new("tar")
            .args([
                "-c",
                "--sort=name",
                "--mtime=@0",
                "--owner=0",
                "--group=0",
                "--numeric-owner",
            ])
            .args(["--format=gnu", "--mode=u=rw,go=r", "--no-recursion", "-f"])
            .arg(&packed)
            .arg("-C")
            .arg(&blobs)
            .args(fs::read_dir(&blobs)?.flatten().map(|e| e.file_name()))
            .status()
            .context("start tar")?;
        ensure!(done.success(), "packing {} failed", lease.image);
        // That it can be used, before anyone relies on it.
        let tools = self.rootfs(TOOLS, None, stop)?;
        let tried = (|| {
            let tar = dir.join("image.tar");
            let exported = self.export_copy(&lease.image, &packed, &tools, dir, &tar, stop)?;
            if matches!(exported, Exported::TooLarge) {
                return Ok(Some(ImageReport::refused("image_too_large")));
            }
            ensure!(matches!(exported, Exported::Done), "the copy can't be read");
            self.unpack_in_sandbox(&tools, &tar, &dir.join("root"), dir, stop)?;
            Ok(None)
        })();
        match tried {
            Ok(None) => {}
            Ok(Some(report)) => return Ok(report),
            Err(e) => {
                ensure!(!stop(), "out of time");
                eprintln!("image {}: {e:#}", lease.image);
                return Ok(ImageReport::refused("image_invalid"));
            }
        }
        let digest: Digest = trees::digest(&packed)?;
        if digest.bytes > crate::contract::MAX_IMAGE_BYTES {
            return Ok(ImageReport::refused("image_too_large"));
        }
        api.upload_image(lease, &digest, &packed, stop)?;
        Ok(ImageReport::Copied {
            sha256: digest.sha256,
            bytes: digest.bytes,
        })
    }

    /// A manifest or a blob, by its hash, into a folder.
    fn get(
        &self,
        command: &[&str],
        name: &str,
        digest: &str,
        blobs: &Path,
        left: &mut u64,
        stop: &dyn Fn() -> bool,
    ) -> Result<Got> {
        let to = blobs.join("incoming");
        let mut args = command.to_vec();
        let reference = format!("{name}@sha256:{digest}");
        args.push(&reference);
        let most = if command == ["manifest"] { 4 << 20 } else { u64::MAX };
        Ok(match self.crane(&args, &to, most.min(*left), stop)? {
            Exported::Done => {
                let file = oci::keep(blobs, digest, &to)?;
                *left -= fs::metadata(file)?.len();
                Got::Done
            }
            Exported::Mismatch => bail!("a blob isn't what its digest says"),
            Exported::NotFound => Got::Not(ImageReport::refused("image_not_found")),
            Exported::TooLarge => Got::Not(ImageReport::refused("image_too_large")),
        })
    }
}

enum Got {
    Done,
    Not(ImageReport),
}

/// Followed by where to. Nothing keeps its owner, and devices aren't made.
const UNPACK: &[&str] = &[
    "-x",
    "--no-same-owner",
    "--preserve-permissions",
    "--anchored",
    "--exclude=dev/*",
    "--delay-directory-restore",
    "-C",
];

/// Less free than this when tar fails, and the disk was full.
const FULL_BELOW: u64 = 64 << 20;
const FULL_BELOW_INODES: u64 = 1024;

/// What tar says of an archive it can't read.
const UNREADABLE: &[&str] = &[
    "This does not look like a tar archive",
    "Skipping to next header",
    "Unexpected EOF in archive",
    "Malformed extended header",
    " where numeric ",
];

enum Exported {
    Done,
    NotFound,
    /// Not what its digest says.
    Mismatch,
    TooLarge,
}

/// Of `Images::held`: finished images only, which are directories named by their digest.
fn held_in(dir: &Path, max: usize) -> Vec<String> {
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut found: Vec<_> = entries
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().into_string().ok()?;
            let meta = fs::symlink_metadata(e.path()).ok()?;
            (crate::contract::is_sha256(&name) && meta.is_dir()).then_some((meta.modified().ok()?, name))
        })
        .collect();
    crate::cache::newest_first(&mut found, max)
}

/// Removes a tree whose directories may be read-only.
fn remove_tree(dir: &Path) -> Result<()> {
    Command::new("chmod").args(["-R", "u+rwX"]).arg(dir).status()?;
    Ok(fs::remove_dir_all(dir)?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, SystemTime};

    #[test]
    fn says_which_images_it_has_unpacked_the_most_recently_used_first() {
        let d = tempfile::tempdir().unwrap();
        for (c, age) in [("a", 30), ("b", 10), ("c", 20)] {
            let image = d.path().join(c.repeat(64));
            fs::create_dir(&image).unwrap();
            let used = SystemTime::now() - Duration::from_secs(age);
            File::open(&image).unwrap().set_modified(used).unwrap();
        }
        // Being unpacked, or not an image.
        fs::create_dir(d.path().join(format!("{}.tmp", "d".repeat(64)))).unwrap();
        fs::write(d.path().join("e".repeat(64)), "").unwrap();
        std::os::unix::fs::symlink(d.path().join("a".repeat(64)), d.path().join("f".repeat(64))).unwrap();
        assert_eq!(held_in(d.path(), 10), ["b", "c", "a"].map(|c| c.repeat(64)));
        assert_eq!(held_in(d.path(), 1), ["b".repeat(64)]);
        assert!(held_in(&d.path().join("none"), 10).is_empty());
    }
}
