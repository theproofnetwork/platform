//! Directories that steps only read, unpacked once per node and kept as long as
//! there is room: downloading and unpacking all of Mathlib takes minutes. An
//! entry is named by the hash of what was downloaded, which was checked. Steps
//! get it read-only, and nothing here changes it. An archive that a job extends
//! isn't taken from here, as the job's own copy of it grows.
use crate::api::Api;
use crate::contract::is_sha256;
use crate::{files, outdir, trees};
use anyhow::{Context, Result, ensure};
use std::collections::BTreeSet;
use std::ffi::CString;
use std::fs;
use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

pub struct Cache {
    dir: PathBuf,
}

impl Cache {
    /// Forgets what wasn't finished.
    pub fn open(dir: PathBuf) -> Result<Self> {
        fs::create_dir_all(&dir)?;
        for entry in fs::read_dir(&dir)? {
            let path = entry?.path();
            if !path.extension().is_some_and(|e| e == "bytes") && bytes_of(&path).is_none() {
                remove(&path)?;
            }
        }
        Ok(Self { dir })
    }

    /// The directory, and its size, of which at most `max_bytes` may be.
    pub fn get(
        &self,
        api: &Api,
        url: &str,
        sha256: &str,
        max_bytes: u64,
        stop: &dyn Fn() -> bool,
    ) -> Result<(PathBuf, u64)> {
        ensure!(is_sha256(sha256), "not a hash");
        let path = self.dir.join(sha256);
        if let Some(bytes) = bytes_of(&path) {
            ensure!(bytes <= max_bytes, trees::TooLarge);
            // Says when it was last used.
            fs::write(marker(&path), bytes.to_string())?;
            return Ok((path, bytes));
        }
        let (packed, work) = (
            self.dir.join(format!("{sha256}.packed")),
            self.dir.join(format!("{sha256}.tmp")),
        );
        let made = (|| {
            for left in [&packed, &work, &path] {
                remove(left)?;
            }
            api.download(url, sha256, &packed, stop)?;
            trees::unpack(&packed, &work, max_bytes, stop)?;
            fs::remove_file(&packed)?;
            let bytes = files::usage(&work, u64::MAX);
            fs::rename(&work, &path)?;
            // Last: without it, the entry doesn't count.
            fs::write(marker(&path), bytes.to_string())?;
            Ok((path, bytes))
        })();
        if made.is_err() {
            remove(&packed)?;
            remove(&work)?;
        }
        made
    }

    /// Makes room for a job: `needed` bytes, of which the entries it reads are there already. The
    /// least recently used go first, of these entries and of `more` (such as images), and never what
    /// the job reads. An error when there isn't enough even then: the node couldn't run the job.
    pub fn make_room(&self, needed: u64, reads: &BTreeSet<&str>, more: Vec<(SystemTime, PathBuf)>) -> Result<()> {
        self.make_room_in(needed, reads, more, &|| free(&self.dir))
    }

    fn make_room_in(
        &self,
        needed: u64,
        reads: &BTreeSet<&str>,
        more: Vec<(SystemTime, PathBuf)>,
        free: &dyn Fn() -> Result<u64>,
    ) -> Result<()> {
        let mut others = more;
        let mut there = 0;
        for entry in fs::read_dir(&self.dir)? {
            let path = entry?.path();
            let Some(bytes) = bytes_of(&path) else { continue };
            if path
                .file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| reads.contains(n))
            {
                there += bytes;
            } else {
                let used = fs::metadata(marker(&path)).and_then(|m| m.modified());
                others.push((used.unwrap_or(SystemTime::UNIX_EPOCH), path));
            }
        }
        others.sort();
        let wanted = needed.saturating_sub(there);
        // Nothing goes when the job can't fit even with all of it gone: it would empty the node's
        // caches and fail anyway. Counted only when something must go; an image is walked for it.
        let now = free()?;
        if now < wanted {
            let evictable = others.iter().fold(0u64, |sum, (_, path)| {
                sum.saturating_add(bytes_of(path).unwrap_or_else(|| files::usage(path, u64::MAX)))
            });
            ensure!(
                now.saturating_add(evictable) >= wanted,
                NoRoom(format!(
                    "{now} bytes free of {wanted}, and {evictable} could be made free"
                ))
            );
        }
        for (_, path) in others {
            if free()? >= wanted {
                break;
            }
            remove(&marker(&path))?;
            remove(&path)?;
        }
        let left = free()?;
        ensure!(left >= wanted, NoRoom(format!("{left} bytes free of {wanted}")));
        Ok(())
    }
}

/// The node hasn't the disk for a job, whatever it gives up: another node may have.
#[derive(Debug)]
pub struct NoRoom(pub String);

impl std::fmt::Display for NoRoom {
    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        write!(f, "no room for the job: {}", self.0)
    }
}

impl std::error::Error for NoRoom {}

fn marker(entry: &Path) -> PathBuf {
    entry.with_extension("bytes")
}

/// The size of a finished entry.
fn bytes_of(entry: &Path) -> Option<u64> {
    let name = entry.file_name()?.to_str()?;
    (is_sha256(name) && entry.is_dir()).then_some(())?;
    fs::read_to_string(marker(entry)).ok()?.parse().ok()
}

fn remove(path: &Path) -> Result<()> {
    match fs::symlink_metadata(path) {
        Err(_) => Ok(()),
        Ok(m) if m.is_dir() => {
            outdir::sweep(path);
            // An image's directories may be read-only.
            std::process::Command::new("chmod")
                .args(["-R", "u+rwX"])
                .arg(path)
                .status()?;
            Ok(fs::remove_dir_all(path)?)
        }
        Ok(_) => Ok(fs::remove_file(path)?),
    }
}

fn free(dir: &Path) -> Result<u64> {
    let path = CString::new(dir.as_os_str().as_bytes())?;
    // SAFETY: a valid path, and a struct of the right type, which the call fills in.
    let stat = unsafe {
        let mut stat: libc::statvfs = std::mem::zeroed();
        (libc::statvfs(path.as_ptr(), &mut stat) == 0).then_some(stat)
    };
    let stat = stat.context("statvfs")?;
    Ok(stat.f_bavail as u64 * stat.f_frsize as u64)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    fn entry(cache: &Cache, c: &str, bytes: u64, age: u64) -> PathBuf {
        let path = cache.dir.join(c.repeat(64));
        fs::create_dir(&path).unwrap();
        fs::write(marker(&path), bytes.to_string()).unwrap();
        let used = SystemTime::now() - Duration::from_secs(age);
        fs::File::options()
            .write(true)
            .open(marker(&path))
            .unwrap()
            .set_modified(used)
            .unwrap();
        path
    }

    #[test]
    fn makes_room_by_dropping_what_was_least_recently_used() {
        let d = tempfile::tempdir().unwrap();
        let cache = Cache::open(d.path().join("c")).unwrap();
        let (old, newer, newest) = (
            entry(&cache, "a", 10, 30),
            entry(&cache, "b", 10, 20),
            entry(&cache, "c", 10, 10),
        );
        let reads = "a".repeat(64);
        let reads = BTreeSet::from([reads.as_str()]);
        // 5 are free, and what is dropped comes on top.
        let free = || Ok(5 + [&old, &newer, &newest].iter().filter(|p| !p.exists()).count() as u64 * 10);
        cache.make_room_in(15, &reads, Vec::new(), &free).unwrap();
        assert!(
            old.exists() && newer.exists() && newest.exists(),
            "10 of the 15 are the job's own entry"
        );
        cache.make_room_in(25, &reads, Vec::new(), &free).unwrap();
        assert!(old.exists() && !newer.exists() && newest.exists());
        // Not enough, whatever goes: the node can't run the job, and keeps what it has.
        assert!(cache.make_room_in(1000, &reads, Vec::new(), &free).is_err());
        assert!(old.exists() && newest.exists());
        assert!(super::free(d.path()).unwrap() > 0);
    }

    #[test]
    fn evicts_nothing_for_a_job_that_cannot_fit() {
        let d = tempfile::tempdir().unwrap();
        let cache = Cache::open(d.path().join("c")).unwrap();
        let (a, b) = (entry(&cache, "a", 10, 20), entry(&cache, "b", 10, 10));
        let image = d.path().join("image");
        fs::create_dir(&image).unwrap();
        fs::write(image.join("f"), [0u8; 4096]).unwrap();
        let more = || vec![(SystemTime::UNIX_EPOCH, image.clone())];
        let free = || Ok(5 + [&a, &b, &image].iter().filter(|p| !p.exists()).count() as u64 * 10);
        // 5 free, 20 in entries, and the image: still short of a million.
        let err = cache
            .make_room_in(1_000_000, &BTreeSet::new(), more(), &free)
            .unwrap_err();
        assert!(err.is::<NoRoom>() && err.to_string().contains("no room for the job"));
        assert!(a.exists() && b.exists() && image.exists());
        // When it fits with them gone, they go, the least recently used first.
        cache.make_room_in(25, &BTreeSet::new(), more(), &free).unwrap();
        assert!(!image.exists() && !a.exists() && b.exists());
    }

    #[test]
    fn forgets_what_was_not_finished() {
        let d = tempfile::tempdir().unwrap();
        let cache = Cache::open(d.path().join("c")).unwrap();
        let whole = entry(&cache, "a", 1, 0);
        let half = entry(&cache, "b", 1, 0);
        fs::remove_file(marker(&half)).unwrap();
        fs::create_dir(cache.dir.join("x.tmp")).unwrap();
        Cache::open(cache.dir.clone()).unwrap();
        let left = fs::read_dir(&cache.dir).unwrap().count();
        assert!(whole.exists() && !half.exists() && left == 2);
    }
}
