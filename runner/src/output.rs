//! Reading what a verifier left in `/out`. Everything there is untrusted: a verifier
//! bug, or prover code that escaped the verifier's jails, may have written it
//! (pen-test 2026-11-21, Opus H1, H2, M5).
//!
//! - Every step gets its own, empty `/out` (`out/prepare`, `out/check`), so a
//!   container can only write the verdict while `check` runs and `sources.json` while
//!   `prepare` runs.
//! - Only regular files are read: no symlinks (they would resolve on the runner's
//!   side), no named pipes or devices (they would block or never end).
//! - Every read has a size limit, and there are limits on the number and total
//!   size of log files.
//! - Verifier logs are named `<step>/<path>`; the runner's own logs are
//!   `runner/<step>.log`, so a verifier can't overwrite them.
//!
//! Limits of this: on AWS the verifier's container runs as root with the jail
//! permissions (docker_commands.rs), so code that escapes the verifier's own jails
//! controls the machine and could write any of these files. What stops that is the
//! verifier's jails; what bounds the damage is the throwaway VM, its closed network
//! and the runner reading everything here as untrusted.

use std::collections::BTreeMap;
use std::io::Read;
use std::os::unix::fs::OpenOptionsExt;
use std::path::Path;
use std::time::Duration;

use crate::machines::Step;

/// `verdict.json` and `sources.json`. Larger files are cut, so they fail to parse.
pub const MAX_FILE_BYTES: u64 = 1_000_000;
pub const MAX_LOG_FILES: usize = 100;
pub const MAX_LOG_FILE_BYTES: u64 = 1_000_000;
pub const MAX_LOG_TOTAL_BYTES: u64 = 10_000_000;
/// Folder depth below `/out/logs` that is still read.
pub const MAX_LOG_DEPTH: usize = 8;
/// Reading a machine's output never takes longer than this.
pub const READ_TIMEOUT: Duration = Duration::from_secs(120);

/// `text` cut to at most `max` bytes, on a character boundary.
pub fn truncate(text: &str, max: usize) -> &str {
    &text[..text.floor_char_boundary(max)]
}

/// Every folder of a machine, relative to its own folder: the inputs, the work folder,
/// and each step's `/out` with its `logs`. One list for both Docker-based adapters and
/// the re-run script.
pub const MACHINE_DIRS: [&str; 4] = ["in", "work", "out/prepare/logs", "out/check/logs"];

/// The name of the runner's own log of a step (the `docker run` output), apart from
/// the verifier's logs (`<step>/<path>`).
pub fn runner_log_name(step: Step) -> String {
    format!("runner/{}.log", step.as_str())
}

/// The folder a step's `/out` is mounted from, relative to the machine's folder.
pub fn out_dir(step: Step) -> String {
    format!("out/{}", step.as_str())
}

/// Reads one regular file, at most `max` bytes. `None` for a missing file, a
/// symlink, a named pipe, a device, a folder, or anything unreadable.
pub fn read_regular(path: &Path, max: u64) -> Option<String> {
    let file = std::fs::OpenOptions::new()
        .read(true)
        // Don't follow a symlink in the last component; don't block opening a pipe.
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
        .ok()?;
    if !file.metadata().ok()?.is_file() {
        return None;
    }
    let mut buf = Vec::new();
    file.take(max).read_to_end(&mut buf).ok()?;
    Some(String::from_utf8_lossy(&buf).into_owned())
}

/// Adds the regular files below each `(dir, prefix)` as `<prefix>/<relative path>`,
/// all within one set of limits. Symlinked folders aren't entered.
pub fn read_logs(dirs: &[(&Path, &str)], logs: &mut BTreeMap<String, String>) {
    let mut budget = Budget::default();
    for (dir, prefix) in dirs {
        walk(dir, dir, prefix, 0, &mut budget, logs);
    }
}

#[derive(Default)]
struct Budget {
    files: usize,
    bytes: u64,
}

fn walk(
    root: &Path,
    dir: &Path,
    prefix: &str,
    depth: usize,
    budget: &mut Budget,
    logs: &mut BTreeMap<String, String>,
) {
    if depth > MAX_LOG_DEPTH {
        return;
    }
    // The root itself must be a real folder, not a symlink to one.
    if !std::fs::symlink_metadata(dir).is_ok_and(|m| m.is_dir()) {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let mut entries: Vec<_> = entries.flatten().collect();
    entries.sort_by_key(|e| e.file_name());
    for entry in entries {
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        let path = entry.path();
        if kind.is_dir() {
            walk(root, &path, prefix, depth + 1, budget, logs);
        } else if kind.is_file() {
            if budget.files >= MAX_LOG_FILES || budget.bytes >= MAX_LOG_TOTAL_BYTES {
                return;
            }
            let max = MAX_LOG_FILE_BYTES.min(MAX_LOG_TOTAL_BYTES - budget.bytes);
            if let Some(content) = read_regular(&path, max) {
                budget.files += 1;
                budget.bytes += content.len() as u64;
                let name = path.strip_prefix(root).unwrap_or(&path).to_string_lossy();
                logs.insert(format!("{prefix}/{name}"), content);
            }
        }
    }
}

/// Applies the same limits to logs that arrived another way (e.g. over SSH).
pub fn cap_logs(logs: BTreeMap<String, String>) -> BTreeMap<String, String> {
    let mut budget = Budget::default();
    let mut capped = BTreeMap::new();
    for (name, mut content) in logs {
        if budget.files >= MAX_LOG_FILES || budget.bytes >= MAX_LOG_TOTAL_BYTES {
            break;
        }
        let max = MAX_LOG_FILE_BYTES.min(MAX_LOG_TOTAL_BYTES - budget.bytes) as usize;
        let keep = truncate(&content, max).len();
        content.truncate(keep);
        budget.files += 1;
        budget.bytes += content.len() as u64;
        capped.insert(name, content);
    }
    capped
}

/// The most `remote_logs_script` prints: the logs' limit in base64 (4/3 the size), plus
/// the names and separators.
pub const REMOTE_LOGS_MAX_BYTES: u64 = MAX_LOG_TOTAL_BYTES / 3 * 4 + 4096;

/// A shell script for a remote machine that prints each regular file below `dir`
/// as `relative path NUL base64(content) NUL`, within the limits. File names can't
/// contain NUL and base64 has none, so a log can't fake entries. `find` doesn't
/// follow symlinks (not even `dir` itself), and `-type f` skips pipes and devices.
pub fn remote_logs_script(dir: &str) -> String {
    format!(
        "find {dir} -mindepth 1 -maxdepth {depth} -type f -print0 2>/dev/null | sort -z | head -z -n {files} \
         | while IFS= read -r -d '' f; do printf '%s\\0' \"${{f#{dir}/}}\"; head -c {each} -- \"$f\" | base64 -w0; printf '\\0'; done \
         | head -c {total}",
        depth = MAX_LOG_DEPTH + 1,
        files = MAX_LOG_FILES,
        each = MAX_LOG_FILE_BYTES,
        total = REMOTE_LOGS_MAX_BYTES,
    )
}

/// A shell command that prints one regular file (not a symlink), at most `max` bytes.
pub fn remote_file_script(path: &str, max: u64) -> String {
    format!("if [ -f {path} ] && [ ! -L {path} ]; then head -c {max} -- {path}; else exit 3; fi")
}
