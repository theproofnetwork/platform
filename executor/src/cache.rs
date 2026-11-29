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

    /// The finished entries by hash, the most recently used first, at most `max`: what a job can
    /// read here without downloading it.
    pub fn held(&self, max: usize) -> Vec<String> {
        let Ok(entries) = fs::read_dir(&self.dir) else {
            return Vec::new();
        };
        let mut found: Vec<_> = entries
            .flatten()
            .filter_map(|e| {
                let path = e.path();
                bytes_of(&path)?;
                let used = fs::metadata(marker(&path)).and_then(|m| m.modified()).ok()?;
                Some((used, e.file_name().into_string().ok()?))
            })
            .collect();
        newest_first(&mut found, max)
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
            let mut seen = BTreeSet::new();
            let evictable = others.iter().fold(0u64, |sum, (_, path)| {
                sum.saturating_add(bytes_of(path).unwrap_or_else(|| freeable(path, &mut seen)))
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

/// The names, the most recently used first, at most `max`.
pub(crate) fn newest_first(found: &mut [(SystemTime, String)], max: usize) -> Vec<String> {
    found.sort_by(|a, b| b.cmp(a));
    found.iter().take(max).map(|(_, name)| name.clone()).collect()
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

/// `NoRoom` for an error that came of a full disk, as when writing an image the job needs: the
/// reserve didn't hold, which is the node's lack and none of the job's.
pub fn no_room_if_full(e: anyhow::Error) -> anyhow::Error {
    let full = e
        .chain()
        .filter_map(|c| c.downcast_ref::<std::io::Error>())
        .any(|io| io.kind() == std::io::ErrorKind::StorageFull);
    if full && !e.is::<NoRoom>() {
        anyhow::Error::new(NoRoom(format!("{e:#}")))
    } else {
        e
    }
}

/// What removing `dir` would give back, at most: its blocks, a file with several links counted once
/// (`seen`, across directories), and what can't be read as nothing. Unlike `files::usage`, which
/// counts what a copy would take and errs high, this errs low, so that nothing goes for a job that
/// can't fit.
fn freeable(dir: &Path, seen: &mut BTreeSet<(u64, u64)>) -> u64 {
    use std::os::unix::fs::MetadataExt;
    let mut total = 0u64;
    let mut open = vec![dir.to_path_buf()];
    while let Some(d) = open.pop() {
        let Ok(entries) = fs::read_dir(&d) else { continue };
        for entry in entries.flatten() {
            // Never through a link.
            let Ok(meta) = fs::symlink_metadata(entry.path()) else {
                continue;
            };
            if seen.insert((meta.dev(), meta.ino())) {
                total = total.saturating_add(meta.blocks() * 512);
            }
            if meta.is_dir() {
                open.push(entry.path());
            }
        }
    }
    total
}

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

pub(crate) fn free(dir: &Path) -> Result<u64> {
    Ok(free_of(dir)?.0)
}

/// Bytes and inodes free to us below `dir`.
pub(crate) fn free_of(dir: &Path) -> Result<(u64, u64)> {
    let path = CString::new(dir.as_os_str().as_bytes())?;
    // SAFETY: a valid path, and a struct of the right type, which the call fills in.
    let stat = unsafe {
        let mut stat: libc::statvfs = std::mem::zeroed();
        (libc::statvfs(path.as_ptr(), &mut stat) == 0).then_some(stat)
    };
    let stat = stat.context("statvfs")?;
    Ok((stat.f_bavail as u64 * stat.f_frsize as u64, stat.f_favail as u64))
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
    fn counts_what_eviction_gives_back_low() {
        let d = tempfile::tempdir().unwrap();
        let (one, two) = (d.path().join("one"), d.path().join("two"));
        fs::create_dir_all(one.join("sub")).unwrap();
        fs::create_dir(&two).unwrap();
        fs::write(one.join("sub/data"), vec![1u8; 1 << 20]).unwrap();
        // The same file, linked in both, and a sparse file of a gigabyte.
        for (i, at) in [one.join("link"), two.join("link")].iter().enumerate() {
            fs::hard_link(one.join("sub/data"), at).unwrap();
            std::os::unix::fs::symlink(one.join("sub/data"), two.join(format!("sym{i}"))).unwrap();
        }
        fs::File::create(two.join("sparse")).unwrap().set_len(1 << 30).unwrap();
        let mut seen = BTreeSet::new();
        let bytes = freeable(&one, &mut seen) + freeable(&two, &mut seen);
        // A megabyte of data, and the blocks of three directories, the links and the sparse file.
        assert!((1 << 20..(1 << 20) + (1 << 18)).contains(&bytes), "{bytes}");
        assert!(files::usage(&two, u64::MAX) > 1 << 30);
        // Gone meanwhile: nothing to give back.
        assert_eq!(freeable(&d.path().join("gone"), &mut BTreeSet::new()), 0);
    }

    #[test]
    fn a_full_disk_is_no_room() {
        let full = anyhow::Error::new(std::io::Error::from(std::io::ErrorKind::StorageFull)).context("fetching x");
        assert!(no_room_if_full(full).is::<NoRoom>());
        let other = no_room_if_full(anyhow::Error::new(std::io::Error::other("gone")));
        assert!(!other.is::<NoRoom>());
        // As the context of what failed, which stays in the message.
        let unpacking = anyhow::anyhow!("tar: x").context(NoRoom("0 bytes free".into()));
        assert!(unpacking.is::<NoRoom>() && format!("{unpacking:#}").contains("tar: x"));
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
    fn says_what_it_holds_the_most_recently_used_first() {
        let d = tempfile::tempdir().unwrap();
        let cache = Cache::open(d.path().join("c")).unwrap();
        entry(&cache, "a", 1, 30);
        entry(&cache, "b", 1, 10);
        entry(&cache, "c", 1, 20);
        // Not finished, or not an entry: not there for a job.
        fs::remove_file(marker(&entry(&cache, "d", 1, 0))).unwrap();
        fs::create_dir(cache.dir.join(format!("{}.tmp", "e".repeat(64)))).unwrap();
        fs::write(cache.dir.join("f".repeat(64)), "").unwrap();
        let held = cache.held(10);
        assert_eq!(held, ["b", "c", "a"].map(|c| c.repeat(64)));
        assert_eq!(cache.held(2), held[..2]);
        assert!(Cache::open(d.path().join("empty")).unwrap().held(10).is_empty());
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
