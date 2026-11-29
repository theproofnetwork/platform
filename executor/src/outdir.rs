//! A step's `/out`. As root, a file system of its own, so a step can't fill
//! the node whatever it does. Its limit is enforced by looking at it (`runsc.rs`);
//! this is the wall behind that, a little further out.
use crate::trees;
use anyhow::{Context, Result, ensure};
use std::fs::{self, File, Permissions};
use std::os::fd::AsRawFd;
use std::os::unix::fs::{PermissionsExt, chown};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

pub struct OutDir {
    /// What the step gets.
    pub path: PathBuf,
    /// The file system it is on, and the file that holds that.
    device: Option<(PathBuf, PathBuf)>,
}

impl OutDir {
    pub fn create(path: &Path, disk_mb: u64) -> Result<Self> {
        // SAFETY: geteuid has no preconditions and can't fail.
        if unsafe { libc::geteuid() } != 0 {
            fs::create_dir(path)?;
            return Ok(Self {
                path: path.into(),
                device: None,
            });
        }
        let (image, mount) = (path.with_extension("img"), path.with_extension("fs"));
        // Room for the limit, for what is written between two looks, and for the file system itself.
        // All of it now: if the node has no room, that is its own failure, and not the step's later.
        let bytes = (disk_mb + disk_mb / 8 + 64) * 1024 * 1024;
        let file = File::create(&image)?;
        // SAFETY: the descriptor is open, and the call touches no memory of ours.
        let full = unsafe { libc::posix_fallocate(file.as_raw_fd(), 0, bytes as libc::off_t) };
        if full != 0 {
            drop(file);
            fs::remove_file(&image)?;
            let why = format!("no room for /out: {}", std::io::Error::from_raw_os_error(full));
            // Before anything of the step ran, and sized by the job's resources: the node's lack.
            if full == libc::ENOSPC {
                return Err(crate::cache::NoRoom(why).into());
            }
            anyhow::bail!(why);
        }
        fs::create_dir(&mount)?;
        // From here on, dropping it cleans up.
        let out = Self {
            path: mount.join("out"),
            device: Some((mount.clone(), image.clone())),
        };
        tool(
            Command::new("mkfs.ext4")
                .args([
                    "-q",
                    "-F",
                    "-E",
                    "nodiscard",
                    "-m",
                    "0",
                    "-i",
                    "8192",
                    "-O",
                    "^has_journal",
                ])
                .arg(&image),
        )?;
        tool(
            Command::new("mount")
                .args(["-o", "loop,nosuid,nodev,noatime"])
                .arg(&image)
                .arg(&mount),
        )?;
        fs::create_dir(&out.path)?;
        fs::set_permissions(&out.path, Permissions::from_mode(0o755))?;
        Ok(out)
    }

    /// A directory in it that starts as `base`, which stays as it is. What the
    /// step adds is below the directory this returns.
    pub fn grow(&self, name: &str, base: &Path) -> Result<PathBuf> {
        let at = self.path.join(name);
        let Some((mount, _)) = &self.device else {
            trees::copy_for_step(base, &at, None)?;
            return Ok(at);
        };
        // On top of the base instead of a copy: an archive can have many gigabytes.
        let (upper, work) = (mount.join("upper"), mount.join("work"));
        for dir in [&upper, &work, &at] {
            fs::create_dir(dir)?;
        }
        chown(&upper, Some(crate::runsc::USER), Some(crate::runsc::USER))?;
        // The step may add files anywhere in it. What is below stays out of its reach.
        let owner = format!("{0}:{0}", crate::runsc::USER);
        tool(Command::new("chown").args(["-R", "-h", &owner]).arg(base))?;
        let option = |p: &Path| -> Result<String> {
            let p = p.to_str().context("an odd path")?;
            ensure!(!p.contains([',', ':', '\\']), "an odd path");
            Ok(p.to_owned())
        };
        let options = format!(
            "nosuid,nodev,lowerdir={},upperdir={},workdir={}",
            option(base)?,
            option(&upper)?,
            option(&work)?
        );
        tool(
            Command::new("mount")
                .args(["-t", "overlay", "overlay", "-o", &options])
                .arg(&at),
        )?;
        Ok(upper)
    }
}

impl Drop for OutDir {
    fn drop(&mut self) {
        let Some((mount, image)) = &self.device else {
            // A step's own files may have any mode.
            let _ = Command::new("chmod").args(["-R", "u+rwX"]).arg(&self.path).status();
            let _ = fs::remove_dir_all(&self.path);
            return;
        };
        sweep(mount);
        let _ = fs::remove_file(image);
        let _ = fs::remove_dir(mount);
    }
}

fn unmount(path: &Path) {
    // Lazily: nothing can hold it up.
    let _ = Command::new("umount")
        .arg("-l")
        .arg(path)
        .stderr(Stdio::null())
        .status();
}

/// Unmounts what a crash left behind below a directory, so it can be removed.
pub fn sweep(dir: &Path) {
    let mounts = fs::read_to_string("/proc/self/mounts").unwrap_or_default();
    // The last mounted first: one can be on top of another.
    for at in mounts.lines().rev().filter_map(|l| l.split(' ').nth(1)) {
        if Path::new(at).starts_with(dir) {
            unmount(Path::new(at));
        }
    }
}

fn tool(command: &mut Command) -> Result<()> {
    let out = command.stdin(Stdio::null()).output().context("start a tool for /out")?;
    ensure!(out.status.success(), "/out: {}", String::from_utf8_lossy(&out.stderr));
    Ok(())
}
