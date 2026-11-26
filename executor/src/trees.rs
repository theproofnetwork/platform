//! Directories that steps make, and archives that grow from run to run. What
//! a step wrote is untrusted: only its regular files are taken, never through
//! a link. Stored as `tar.zst`.
use crate::contract::Digest;
use crate::files::{self, Taken};
use anyhow::{Context, Result, ensure};
use std::fs::{self, Permissions};
use std::io::{Read, Write};
use std::os::unix::fs::{PermissionsExt, lchown};
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::Duration;

const MAX_FILES: u64 = 500_000;
/// Deeper or longer than this, a directory isn't taken. Far below what a path can hold.
const MAX_DEPTH: usize = 64;
const MAX_PATH: usize = 2000;

/// Adds the regular files below `from` that `to` doesn't have. What is there
/// already stays as it is. Returns how many it added; `None` when the files
/// together are too many or too large, and `to` is of no use then.
pub fn add(from: &Path, to: &Path, max_bytes: u64, stop: &dyn Fn() -> bool) -> Result<Option<u64>> {
    let mut left = (max_bytes, MAX_FILES);
    let mut added = 0;
    // What is there counts too.
    let mut open = vec![to.to_path_buf()];
    while let Some(dir) = open.pop() {
        for entry in fs::read_dir(&dir)? {
            let entry = entry?;
            let meta = entry.metadata()?;
            if meta.is_dir() {
                open.push(entry.path());
            } else if left.0 < meta.len() || left.1 == 0 {
                return Ok(None);
            } else {
                left = (left.0 - meta.len(), left.1 - 1);
            }
        }
    }
    let mut open = vec![(from.to_path_buf(), to.to_path_buf(), 0)];
    while let Some((source, target, depth)) = open.pop() {
        let Ok(entries) = fs::read_dir(&source) else {
            return Ok(None);
        };
        for entry in entries {
            let entry = entry?;
            if left.1 == 0 {
                return Ok(None);
            }
            left.1 -= 1;
            let (Ok(meta), name) = (entry.metadata(), entry.file_name()) else {
                continue;
            };
            let to = target.join(&name);
            // The step chose the names, so it can't make the node fail with them.
            if depth >= MAX_DEPTH || to.as_os_str().len() > MAX_PATH {
                return Ok(None);
            }
            let there = fs::symlink_metadata(&to).ok();
            if meta.is_dir() {
                if there.is_none() {
                    fs::create_dir(&to)?;
                    fs::set_permissions(&to, Permissions::from_mode(0o755))?;
                } else if !there.is_some_and(|m| m.is_dir()) {
                    continue;
                }
                open.push((entry.path(), to, depth + 1));
            } else if meta.is_file() && there.is_none() {
                match files::take(&entry.path(), &to, left.0, stop)? {
                    Taken::Ok { bytes, .. } => {
                        let mode = if meta.permissions().mode() & 0o111 == 0 {
                            0o644
                        } else {
                            0o755
                        };
                        fs::set_permissions(&to, Permissions::from_mode(mode))?;
                        left.0 -= bytes;
                        added += 1;
                    }
                    Taken::Refused if meta.len() > left.0 => return Ok(None),
                    // Not a plain file.
                    Taken::Refused | Taken::Missing => {}
                }
            }
        }
    }
    Ok(Some(added))
}

/// A copy that the sandbox's user may change.
pub fn copy_for_step(from: &Path, to: &Path, user: Option<u32>) -> Result<()> {
    fs::create_dir(to)?;
    fs::set_permissions(to, Permissions::from_mode(0o755))?;
    for entry in fs::read_dir(from)? {
        let entry = entry?;
        let target = to.join(entry.file_name());
        if entry.file_type()?.is_dir() {
            copy_for_step(&entry.path(), &target, user)?;
        } else {
            fs::copy(entry.path(), &target)?;
            lchown(&target, user, user)?;
        }
    }
    Ok(lchown(to, user, user)?)
}

/// Writes a directory into one file, the same way every time. Only until `stop`.
pub fn pack(dir: &Path, to: &Path, stop: &dyn Fn() -> bool) -> Result<Digest> {
    let mut tar = Command::new("tar")
        .args([
            "-c",
            "--sort=name",
            "--mtime=@0",
            "--owner=0",
            "--group=0",
            "--numeric-owner",
            "--mode=u=rwX,go=rX",
        ])
        .arg("--format=gnu")
        .arg("-C")
        .arg(dir)
        .arg(".")
        .stdout(Stdio::piped())
        .spawn()
        .context("start tar")?;
    let mut zstd = Command::new("zstd")
        .args(["-q", "-T0", "-3", "-f", "-o"])
        .arg(to)
        .stdin(tar.stdout.take().context("tar's output")?)
        .spawn()
        .context("start zstd")?;
    let packed = loop {
        if let Some(status) = zstd.try_wait()? {
            break status.success();
        }
        if stop() {
            let _ = (zstd.kill(), tar.kill());
            let _ = zstd.wait();
            break false;
        }
        std::thread::sleep(Duration::from_millis(10));
    };
    ensure!(tar.wait()?.success() && packed, "packing a directory failed");
    digest(to)
}

pub fn digest(path: &Path) -> Result<Digest> {
    let (sha256, bytes) = files::digest(path)?;
    Ok(Digest { sha256, bytes })
}

/// The inputs of a job are more than its group has room for. Whoever made them is to blame, not the node.
#[derive(Debug)]
pub struct TooLarge;

impl std::fmt::Display for TooLarge {
    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        f.write_str("a directory takes more space than there is")
    }
}

impl std::error::Error for TooLarge {}

/// The opposite, of a file whose hash was checked. For anyone to read. A small
/// file can be a large directory: at most `max_bytes`, and only until `stop`.
pub fn unpack(file: &Path, to: &Path, max_bytes: u64, stop: &dyn Fn() -> bool) -> Result<()> {
    fs::create_dir(to)?;
    fs::set_permissions(to, Permissions::from_mode(0o755))?;
    let mut zstd = Command::new("zstd")
        .args(["-q", "-d", "-c"])
        .arg(file)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .spawn()
        .context("start zstd")?;
    let mut tar = Command::new("tar")
        .args(["-x", "--no-same-owner", "--preserve-permissions", "-C"])
        .arg(to)
        .stdin(Stdio::piped())
        .spawn()
        .context("start tar")?;
    let mut from = zstd.stdout.take().context("zstd's output")?;
    let mut into = tar.stdin.take().context("tar's input")?;
    // tar's own headers come on top of the files.
    let mut left = max_bytes + max_bytes / 4 + (8 << 20);
    let mut buffer = vec![0; 256 * 1024];
    let copied = loop {
        let n = match from.read(&mut buffer) {
            Ok(0) => break Ok(()),
            Ok(n) => n as u64,
            Err(e) => break Err(e.into()),
        };
        if n > left {
            break Err(TooLarge.into());
        }
        if stop() {
            break Err(anyhow::anyhow!("unpacking a directory takes too much time"));
        }
        left -= n;
        if let Err(e) = into.write_all(&buffer[..n as usize]) {
            // tar stops at the end of the archive, whatever padding follows. It says itself if that was too early.
            if e.kind() == std::io::ErrorKind::BrokenPipe {
                let _ = std::io::copy(&mut (&mut from).take(left), &mut std::io::sink());
                break Ok(());
            }
            break Err(e.into());
        }
    };
    if copied.is_err() {
        let _ = zstd.kill();
        let _ = tar.kill();
    }
    drop((from, into));
    let (read, unpacked) = (zstd.wait()?, tar.wait()?);
    copied?;
    ensure!(read.success() && unpacked.success(), "unpacking a directory failed");
    // Exactly, now that it can be counted.
    ensure!(files::usage(to, max_bytes) <= max_bytes, TooLarge);
    Ok(())
}

/// Whether a wanted file is there.
pub fn has(dir: &Path, path: &str) -> bool {
    let mut at = dir.to_path_buf();
    for part in path.split('/') {
        if part.is_empty() || part == "." || part == ".." {
            return false;
        }
        at.push(part);
    }
    fs::symlink_metadata(at).is_ok_and(|m| m.is_file())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs::File;
    use std::os::unix::fs::{MetadataExt, symlink};

    fn dirs() -> (tempfile::TempDir, std::path::PathBuf, std::path::PathBuf) {
        let d = tempfile::tempdir().unwrap();
        let (a, b) = (d.path().join("a"), d.path().join("b"));
        fs::create_dir(&a).unwrap();
        fs::create_dir(&b).unwrap();
        (d, a, b)
    }

    #[test]
    fn adds_new_regular_files_only() {
        let (_d, from, to) = dirs();
        fs::create_dir_all(from.join("x/y")).unwrap();
        fs::write(from.join("x/y/new"), "new").unwrap();
        fs::write(from.join("old"), "changed").unwrap();
        fs::write(to.join("old"), "old").unwrap();
        fs::create_dir(from.join("file")).unwrap();
        fs::write(from.join("file/in"), "x").unwrap();
        fs::write(to.join("file"), "a file, not a directory").unwrap();
        symlink("/etc", from.join("link")).unwrap();
        symlink("/etc/passwd", from.join("x/passwd")).unwrap();
        fs::write(from.join("one"), "1").unwrap();
        fs::hard_link(from.join("one"), from.join("two")).unwrap();
        Command::new("mkfifo").arg(from.join("fifo")).status().unwrap();
        fs::write(from.join("run"), "#!").unwrap();
        fs::set_permissions(from.join("run"), Permissions::from_mode(0o6711)).unwrap();
        assert_eq!(add(&from, &to, 1000, &|| false).unwrap(), Some(2));
        assert_eq!(fs::read_to_string(to.join("old")).unwrap(), "old");
        assert_eq!(fs::read_to_string(to.join("x/y/new")).unwrap(), "new");
        assert_eq!(fs::read_to_string(to.join("file")).unwrap(), "a file, not a directory");
        assert_eq!(fs::metadata(to.join("run")).unwrap().mode() & 0o7777, 0o755);
        assert_eq!(fs::metadata(to.join("x/y/new")).unwrap().mode() & 0o7777, 0o644);
        for no in ["link", "x/passwd", "one", "two", "fifo"] {
            assert!(fs::symlink_metadata(to.join(no)).is_err(), "{no}");
        }
        assert!(has(&to, "x/y/new") && !has(&to, "x/y") && !has(&to, "../a/one") && !has(&to, "x//y/new"));
    }

    #[test]
    fn refuses_names_that_are_too_deep_or_long() {
        for (parts, name) in [(70, "a".to_string()), (15, "a".repeat(200))] {
            let (_d, from, to) = dirs();
            let deep = (0..parts).fold(from.clone(), |p, _| p.join(&name));
            fs::create_dir_all(&deep).unwrap();
            fs::write(deep.join("f"), "x").unwrap();
            assert_eq!(add(&from, &to, 1000, &|| false).unwrap(), None, "{parts}");
        }
    }

    #[test]
    fn keeps_to_the_size_of_everything_together() {
        let (_d, from, to) = dirs();
        fs::write(to.join("there"), "12345").unwrap();
        fs::write(from.join("a"), "12345").unwrap();
        assert_eq!(add(&from, &to, 10, &|| false).unwrap(), Some(1));
        fs::write(from.join("b"), "1").unwrap();
        assert_eq!(add(&from, &to, 10, &|| false).unwrap(), None);
        assert_eq!(add(&from, &to, 9, &|| false).unwrap(), None);
    }

    #[test]
    fn unpacks_only_so_much_and_only_so_long() {
        let (d, from, _) = dirs();
        File::create(from.join("zeros")).unwrap().set_len(100 << 20).unwrap();
        let packed = d.path().join("p");
        assert!(pack(&from, &packed, &|| false).unwrap().bytes < 100_000);
        let small = unpack(&packed, &d.path().join("s"), 1 << 20, &|| false).unwrap_err();
        assert!(small.is::<TooLarge>(), "{small:#}");
        // What comes with a tar doesn't count, what is in it does.
        let near = unpack(&packed, &d.path().join("e"), 99 << 20, &|| false).unwrap_err();
        assert!(near.is::<TooLarge>(), "{near:#}");
        assert!(pack(&from, &d.path().join("f"), &|| true).is_err());
        assert!(unpack(&packed, &d.path().join("t"), 1 << 30, &|| true).is_err());
        assert!(unpack(&packed, &d.path().join("c"), 1 << 30, &|| false).is_ok());
    }

    #[test]
    fn packs_the_same_bytes_every_time_and_unpacks_them() {
        let (d, from, to) = dirs();
        fs::create_dir(from.join("x")).unwrap();
        fs::write(from.join("x/f"), "data").unwrap();
        add(&from, &to, 1000, &|| false).unwrap();
        let (one, two) = (d.path().join("1"), d.path().join("2"));
        let digest = pack(&to, &one, &|| false).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(20));
        fs::write(from.join("x/f"), "data").unwrap();
        let again = d.path().join("c");
        copy_for_step(&to, &again, None).unwrap();
        assert_eq!(pack(&again, &two, &|| false).unwrap(), digest);
        let out = d.path().join("out");
        unpack(&one, &out, 100_000, &|| false).unwrap();
        assert_eq!(fs::read_to_string(out.join("x/f")).unwrap(), "data");
        assert!(unpack(&from.join("x/f"), &d.path().join("no"), 1000, &|| false).is_err());
    }
}
