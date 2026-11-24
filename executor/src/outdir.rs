//! A step's `/out`. As root, a file system of its own, so a step can't fill
//! the node whatever it does. Its limit is enforced by looking at it (`runsc.rs`);
//! this is the wall behind that, a little further out.
use anyhow::{Context, Result, ensure};
use std::fs::{self, File, Permissions};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

pub struct OutDir {
    pub path: PathBuf,
    image: Option<PathBuf>,
}

impl OutDir {
    pub fn create(path: &Path, disk_mb: u64) -> Result<Self> {
        fs::create_dir(path)?;
        // SAFETY: geteuid has no preconditions and can't fail.
        if unsafe { libc::geteuid() } != 0 {
            return Ok(Self {
                path: path.into(),
                image: None,
            });
        }
        let image = path.with_extension("img");
        // Sparse. Room for the limit, for what is written between two looks, and for the file system itself.
        File::create(&image)?.set_len((disk_mb + disk_mb / 8 + 64) * 1024 * 1024)?;
        // From here on, dropping it cleans up.
        let out = Self {
            path: path.into(),
            image: Some(image.clone()),
        };
        tool(
            Command::new("mkfs.ext4")
                .args(["-q", "-F", "-m", "0", "-i", "8192", "-O", "^has_journal"])
                .arg(&image),
        )?;
        tool(
            Command::new("mount")
                .args(["-o", "loop,nosuid,nodev,noatime"])
                .arg(&image)
                .arg(path),
        )?;
        fs::remove_dir(path.join("lost+found"))?;
        fs::set_permissions(path, Permissions::from_mode(0o755))?;
        Ok(out)
    }
}

impl Drop for OutDir {
    fn drop(&mut self) {
        let Some(image) = &self.image else {
            // A step's own files may have any mode.
            let _ = Command::new("chmod").args(["-R", "u+rwX"]).arg(&self.path).status();
            let _ = fs::remove_dir_all(&self.path);
            return;
        };
        unmount(&self.path);
        let _ = fs::remove_file(image);
        let _ = fs::remove_dir(&self.path);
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
    for at in mounts.lines().filter_map(|l| l.split(' ').nth(1)) {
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
