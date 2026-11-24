//! Verifier images, by digest, unpacked once per node. They are hostile:
//! `crane` fetches one and checks it against its digest, and what is in it is
//! only ever unpacked inside a sandbox. Our own copy of an image is the same
//! file system as one packed file.
use crate::api::Api;
use crate::contract::{Copy, Digest, End, ImageLease, ImageReport, Limits, Resources};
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

    fn make(
        &self,
        image: &str,
        copy: Option<(&Copy, &Api)>,
        tools: Option<&Path>,
        work: &Path,
        stop: &dyn Fn() -> bool,
    ) -> Result<PathBuf> {
        let tar = work.join("image.tar");
        match copy {
            Some((copy, api)) => {
                let packed = work.join("packed");
                api.download(&copy.url, &copy.sha256, &packed, stop)?;
                let unpacked = Command::new("zstd")
                    .args(["-q", "-d", "-o"])
                    .arg(&tar)
                    .arg(&packed)
                    .status()
                    .context("start zstd")?;
                ensure!(unpacked.success(), "our copy of {image} can't be unpacked");
                fs::remove_file(packed)?;
            }
            None => match self.export(image, &tar, stop)? {
                Exported::Done => {}
                Exported::NotFound | Exported::TooLarge => bail!("fetching {image} failed"),
            },
        }
        let root = work.join("root");
        fs::create_dir(&root)?;
        fs::set_permissions(&root, Permissions::from_mode(0o755))?;
        match tools {
            Some(tools) => self.unpack_in_sandbox(tools, &tar, &root, work, stop)?,
            None => {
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

    /// tar reads an archive an attacker made, so it does that where it can harm nothing but the result.
    fn unpack_in_sandbox(
        &self,
        tools: &Path,
        tar: &Path,
        root: &Path,
        work: &Path,
        stop: &dyn Fn() -> bool,
    ) -> Result<()> {
        let run = Run {
            name: "unpack".into(),
            rootfs: tools.into(),
            command: ["/bin/tar"]
                .iter()
                .chain(UNPACK)
                .chain(&["/out", "-f", "/in/image.tar"])
                .map(ToString::to_string)
                .collect(),
            inputs: vec![("image.tar".into(), tar.into())],
            out: root.into(),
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
        ensure!(end == (End::Exited { code: 0 }), "unpacking ended with {end:?}: {log}");
        // The sandbox made it writable for its user, so as to write into it.
        Ok(fs::set_permissions(root, Permissions::from_mode(0o755))?)
    }

    /// `crane export` applies the layers and gives one tar of the file system.
    fn export(&self, image: &str, to: &Path, stop: &dyn Fn() -> bool) -> Result<Exported> {
        let errors = to.with_extension("err");
        let mut crane = Command::new("timeout")
            .arg("1800")
            .arg(&self.crane)
            .args(["export", "--platform", "linux/amd64", image, "-"])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(File::create(&errors)?)
            .spawn()
            .context("start crane")?;
        // Counted on the way: an image may be a compression bomb.
        let mut from = crane.stdout.take().context("crane's output")?;
        let mut file = File::create(to)?;
        let mut left = self.max_bytes;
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
        let gone = ["MANIFEST_UNKNOWN", "NAME_UNKNOWN", "DENIED", "UNAUTHORIZED", "404"];
        ensure!(gone.iter().any(|g| said.contains(g)), "fetching {image} failed");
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
        fs::remove_dir_all(&dir)?;
        made
    }

    fn copy_in(&self, api: &Api, lease: &ImageLease, dir: &Path, stop: &dyn Fn() -> bool) -> Result<ImageReport> {
        let (tar, packed) = (dir.join("image.tar"), dir.join("packed"));
        match self.export(&lease.image, &tar, stop)? {
            Exported::Done => {}
            Exported::NotFound => return Ok(ImageReport::refused("image_not_found")),
            Exported::TooLarge => return Ok(ImageReport::refused("image_too_large")),
        }
        let done = Command::new("zstd")
            .args(["-q", "-T0", "-6", "-o"])
            .arg(&packed)
            .arg(&tar)
            .status()
            .context("start zstd")?;
        ensure!(done.success(), "packing {} failed", lease.image);
        // That it can be unpacked, before anyone relies on it.
        let tools = self.rootfs(TOOLS, None, stop)?;
        let root = dir.join("root");
        fs::create_dir(&root)?;
        let tried = self.unpack_in_sandbox(&tools, &tar, &root, dir, stop);
        let emptied = remove_tree(&root);
        if let Err(e) = tried {
            ensure!(!stop(), "out of time");
            eprintln!("image {}: {e:#}", lease.image);
            return Ok(ImageReport::refused("image_invalid"));
        }
        emptied?;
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

enum Exported {
    Done,
    NotFound,
    TooLarge,
}

/// Removes a tree whose directories may be read-only.
fn remove_tree(dir: &Path) -> Result<()> {
    Command::new("chmod").args(["-R", "u+rwX"]).arg(dir).status()?;
    Ok(fs::remove_dir_all(dir)?)
}
