//! Verifier images, by digest, unpacked once per node. `crane` fetches and
//! checks them against the digest; nothing in an image is run outside a sandbox.
use anyhow::{Context, Result, bail, ensure};
use std::fs;
use std::io::Read;
use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use std::process::{Command, Stdio};

pub struct Images {
    pub dir: PathBuf,
    pub crane: PathBuf,
    /// An unpacked image may be this large.
    pub max_bytes: u64,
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

impl Images {
    /// The unpacked image, fetched if it isn't there yet.
    pub fn rootfs(&self, image: &str) -> Result<PathBuf> {
        let digest = digest_of(image)?;
        let done = self.dir.join(digest);
        if done.is_dir() {
            return Ok(done);
        }
        fs::create_dir_all(&self.dir)?;
        let tmp = self.dir.join(format!("{digest}.tmp"));
        if tmp.exists() {
            remove_tree(&tmp)?;
        }
        fs::create_dir(&tmp)?;
        fs::set_permissions(&tmp, fs::Permissions::from_mode(0o755))?;
        // `crane export` applies the layers and gives one tar of the file system.
        let mut crane = Command::new(&self.crane)
            .args(["export", "--platform", "linux/amd64", image, "-"])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .spawn()
            .context("start crane")?;
        let mut tar = Command::new("tar")
            .args([
                "-x",
                "--no-same-owner",
                "--preserve-permissions",
                "--exclude=dev/*",
                "--delay-directory-restore",
                "-C",
            ])
            .arg(&tmp)
            .stdin(Stdio::piped())
            .spawn()
            .context("start tar")?;
        // Counted on the way: an image is untrusted, and may be a compression bomb.
        let mut from = crane.stdout.take().context("crane's output")?.take(self.max_bytes + 1);
        let copied = std::io::copy(&mut from, &mut tar.stdin.take().context("tar's input")?);
        let too_large = matches!(copied, Ok(n) if n > self.max_bytes);
        if too_large || copied.is_err() {
            let _ = crane.kill();
        }
        drop(from);
        let (fetched, unpacked) = (crane.wait()?, tar.wait()?);
        if too_large || copied.is_err() || !fetched.success() || !unpacked.success() {
            remove_tree(&tmp)?;
            bail!("fetching {image} failed");
        }
        // The mount points a read-only root can't make itself.
        for name in ["in", "out", "tmp", "proc", "dev"] {
            let point = tmp.join(name);
            if fs::symlink_metadata(&point).is_ok_and(|m| !m.is_dir()) {
                fs::remove_file(&point)?;
            }
            fs::create_dir_all(&point)?;
            fs::set_permissions(&point, fs::Permissions::from_mode(0o755))?;
        }
        fs::rename(&tmp, &done)?;
        Ok(done)
    }
}

/// Removes a tree whose directories may be read-only.
fn remove_tree(dir: &std::path::Path) -> Result<()> {
    Command::new("chmod").args(["-R", "u+rwX"]).arg(dir).status()?;
    Ok(fs::remove_dir_all(dir)?)
}

#[cfg(test)]
mod tests {
    use super::*;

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
        };
        assert!(images.rootfs(&format!("x/y@sha256:{}", "a".repeat(64))).is_err());
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 0);
    }

    #[test]
    fn refuses_an_image_that_is_too_large() {
        let dir = tempfile::tempdir().unwrap();
        let endless = dir.path().join("crane");
        fs::write(&endless, "#!/bin/sh\nexec cat /dev/zero\n").unwrap();
        Command::new("chmod").arg("+x").arg(&endless).status().unwrap();
        let images = Images {
            dir: dir.path().join("i"),
            crane: endless,
            max_bytes: 1 << 20,
        };
        assert!(images.rootfs(&format!("x/y@sha256:{}", "a".repeat(64))).is_err());
        assert_eq!(fs::read_dir(dir.path().join("i")).unwrap().count(), 0);
    }

    #[test]
    fn unpacks_for_any_user_whatever_the_umask() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("root");
        fs::create_dir(&root).unwrap();
        fs::write(root.join("f"), "x").unwrap();
        fs::set_permissions(root.join("f"), fs::Permissions::from_mode(0o644)).unwrap();
        let tar = dir.path().join("t.tar");
        Command::new("tar")
            .args(["-cf"])
            .arg(&tar)
            .arg("-C")
            .arg(&root)
            .arg("f")
            .status()
            .unwrap();
        let crane = dir.path().join("crane");
        fs::write(&crane, format!("#!/bin/sh\nexec cat {}\n", tar.display())).unwrap();
        fs::set_permissions(&crane, fs::Permissions::from_mode(0o755)).unwrap();
        let images = Images {
            dir: dir.path().join("i"),
            crane,
            max_bytes: 1 << 20,
        };
        // SAFETY: umask can't fail. Other tests set the modes they need themselves.
        let before = unsafe { libc::umask(0o077) };
        let unpacked = images.rootfs(&format!("x/y@sha256:{}", "a".repeat(64)));
        unsafe { libc::umask(before) };
        let unpacked = unpacked.unwrap();
        let mode = |p: &std::path::Path| fs::metadata(p).unwrap().permissions().mode() & 0o777;
        assert_eq!(
            (mode(&unpacked), mode(&unpacked.join("in")), mode(&unpacked.join("f"))),
            (0o755, 0o755, 0o644)
        );
    }
}
