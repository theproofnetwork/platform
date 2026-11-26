//! Reading what untrusted code wrote: regular files only, never through a
//! symlink, up to a size.
use anyhow::{Context, Result, ensure};
use sha2::{Digest as _, Sha256};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::Path;

#[derive(Debug, PartialEq, Eq)]
pub enum Taken {
    Missing,
    /// Not a plain file, or too large.
    Refused,
    Ok {
        sha256: String,
        bytes: u64,
    },
}

pub fn open_plain(path: &Path) -> std::io::Result<Option<File>> {
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC)
        .open(path)?;
    let meta = file.metadata()?;
    // A second hard link could change the file after it was read.
    Ok((meta.is_file() && meta.nlink() == 1).then_some(file))
}

/// A file's hash and size.
pub fn digest(path: &Path) -> Result<(String, u64)> {
    let mut file = File::open(path)?;
    let mut hash = Sha256::new();
    let mut buffer = vec![0; 64 * 1024];
    let mut bytes = 0;
    loop {
        let n = file.read(&mut buffer)?;
        if n == 0 {
            return Ok((hex(&hash.finalize()), bytes));
        }
        bytes += n as u64;
        hash.update(&buffer[..n]);
    }
}

/// Copies a file that untrusted code made to a place it can't reach.
pub fn take(from: &Path, to: &Path, max_bytes: u64, stop: &dyn Fn() -> bool) -> Result<Taken> {
    let file = match open_plain(from) {
        Ok(Some(file)) => file,
        Ok(None) => return Ok(Taken::Refused),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Taken::Missing),
        Err(_) => return Ok(Taken::Refused),
    };
    let mut out = File::create(to).context("create output")?;
    let mut hash = Sha256::new();
    let mut reader = file.take(max_bytes + 1);
    let mut buffer = vec![0; 64 * 1024];
    let mut bytes = 0;
    loop {
        let n = reader.read(&mut buffer).context("read output")?;
        if n == 0 {
            break;
        }
        ensure!(!stop(), "out of time");
        bytes += n as u64;
        if bytes > max_bytes {
            drop(out);
            fs::remove_file(to)?;
            return Ok(Taken::Refused);
        }
        hash.update(&buffer[..n]);
        out.write_all(&buffer[..n])?;
    }
    Ok(Taken::Ok {
        sha256: hex(&hash.finalize()),
        bytes,
    })
}

/// A small file, or nothing.
pub fn read_small(path: &Path, max_bytes: u64) -> Option<Vec<u8>> {
    let file = open_plain(path).ok()??;
    let mut data = Vec::new();
    file.take(max_bytes + 1).read_to_end(&mut data).ok()?;
    (data.len() as u64 <= max_bytes).then_some(data)
}

/// Bytes on disk below a directory. Stops counting past `limit`. What can't be
/// counted counts as too much: a path can be too long to open, and hide files.
pub fn usage(dir: &Path, limit: u64) -> u64 {
    let mut total = 0;
    let mut open = vec![dir.to_path_buf()];
    while let Some(d) = open.pop() {
        let entries = match fs::read_dir(&d) {
            Ok(entries) => entries,
            // It may go away while the step runs.
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(_) => return limit.saturating_add(1),
        };
        for entry in entries {
            let Ok(entry) = entry else {
                return limit.saturating_add(1);
            };
            let meta = match entry.metadata() {
                Ok(meta) => meta,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                Err(_) => return limit.saturating_add(1),
            };
            // An inode costs something too, so a flood of empty files counts.
            // A file with holes counts as what it says it has: that is what a copy of it takes.
            total += (meta.blocks() * 512).max(if meta.is_dir() { 0 } else { meta.len() }) + 512;
            if meta.is_dir() {
                open.push(entry.path());
            }
            if total > limit {
                return total;
            }
        }
    }
    total
}

pub fn sha256_hex(data: &[u8]) -> String {
    hex(&Sha256::digest(data))
}

pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    #[test]
    fn takes_plain_files_only() {
        let d = tempfile::tempdir().unwrap();
        let (a, to) = (d.path().join("a"), d.path().join("to"));
        assert_eq!(take(&a, &to, 10, &|| false).unwrap(), Taken::Missing);
        fs::write(&a, "hello").unwrap();
        assert_eq!(
            take(&a, &to, 5, &|| false).unwrap(),
            Taken::Ok {
                sha256: sha256_hex(b"hello"),
                bytes: 5
            }
        );
        assert_eq!(take(&a, &to, 4, &|| false).unwrap(), Taken::Refused);
        let link = d.path().join("link");
        symlink("/etc/passwd", &link).unwrap();
        assert_eq!(take(&link, &to, 1 << 20, &|| false).unwrap(), Taken::Refused);
        assert!(read_small(&link, 1 << 20).is_none());
        assert_eq!(take(d.path(), &to, 10, &|| false).unwrap(), Taken::Refused);
        fs::hard_link(&a, d.path().join("b")).unwrap();
        assert_eq!(take(&a, &to, 10, &|| false).unwrap(), Taken::Refused);
        let fifo = d.path().join("fifo");
        std::process::Command::new("mkfifo").arg(&fifo).status().unwrap();
        assert_eq!(take(&fifo, &to, 10, &|| false).unwrap(), Taken::Refused);
    }

    #[test]
    fn counts_what_it_cannot_open_as_too_much() {
        let d = tempfile::tempdir().unwrap();
        let mut at = d.path().join("leaf");
        fs::create_dir(&at).unwrap();
        // Built from the inside out, as a step can with short paths.
        for i in 0..60 {
            let outer = d.path().join(format!("{i}{}", "a".repeat(99)));
            fs::create_dir(&outer).unwrap();
            fs::rename(&at, outer.join(at.file_name().unwrap())).unwrap();
            at = outer;
        }
        assert!(usage(d.path(), 1 << 40) > 1 << 40);
        fs::remove_dir_all(d.path()).unwrap();
    }

    #[test]
    fn counts_empty_files_and_stops_early() {
        let d = tempfile::tempdir().unwrap();
        for i in 0..100 {
            fs::write(d.path().join(i.to_string()), "").unwrap();
        }
        assert!(usage(d.path(), u64::MAX) >= 100 * 512);
        assert!(usage(d.path(), 1000) < 10_000);
    }
}
