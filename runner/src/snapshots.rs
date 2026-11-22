//! Where challenges and submissions come from: snapshots the platform stored as git
//! bundles, named by the sha256 of the bundle's bytes. The runner reads them, checks
//! that the bytes hash to the job's `bundleSha256`, and puts them into the machine's
//! `/in`. So a run never depends on anyone's repository still existing, the machine
//! needs no network at all, and every run of a job sees the same bytes (pen-test round
//! 5, F1).
//!
//! In production the store is an S3 bucket with Object Lock (written only by the
//! platform, read only by the runner); for development, a local folder; for tests,
//! memory (feature `test-support`).

#[cfg(feature = "test-support")]
use std::collections::HashMap;
use std::path::{Path, PathBuf};
#[cfg(feature = "test-support")]
use std::sync::{Arc, Mutex};

use crate::contract::{Sha256, sha256_hex};
use crate::machines::InfrastructureError;

/// A snapshot larger than this is refused (a Lean package without build output is
/// far smaller).
pub const MAX_SNAPSHOT_BYTES: u64 = 100_000_000;

/// The object key of a snapshot, in every store: the sha256 of the bundle's bytes.
pub fn key(bundle_sha256: &Sha256) -> String {
    format!("snapshots/{bundle_sha256}.bundle")
}

#[derive(Clone)]
pub enum SnapshotStore {
    S3 {
        client: aws_sdk_s3::Client,
        bucket: String,
    },
    /// `<dir>/snapshots/<bundleSha256>.bundle`, for local development.
    Dir(PathBuf),
    /// For tests (feature `test-support`).
    #[cfg(feature = "test-support")]
    Memory(Arc<Mutex<HashMap<String, Vec<u8>>>>),
}

impl std::fmt::Debug for SnapshotStore {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            SnapshotStore::S3 { bucket, .. } => write!(f, "S3({bucket})"),
            SnapshotStore::Dir(dir) => write!(f, "Dir({})", dir.display()),
            #[cfg(feature = "test-support")]
            SnapshotStore::Memory(_) => write!(f, "Memory"),
        }
    }
}

impl SnapshotStore {
    /// `s3://<bucket>` (on `aws`, the configuration `main` loads once) or `dir:<path>`.
    pub fn from_spec(spec: &str, aws: &aws_config::SdkConfig) -> Result<Self, String> {
        if let Some(bucket) = spec.strip_prefix("s3://") {
            if bucket.is_empty() || bucket.contains('/') {
                return Err(format!("not a bucket: {spec:?}"));
            }
            Ok(SnapshotStore::S3 {
                client: aws_sdk_s3::Client::new(aws),
                bucket: bucket.to_owned(),
            })
        } else if let Some(dir) = spec.strip_prefix("dir:") {
            Ok(SnapshotStore::Dir(PathBuf::from(dir)))
        } else {
            Err(format!(
                "snapshot store {spec:?}: use s3://<bucket> or dir:<path>"
            ))
        }
    }

    #[cfg(feature = "test-support")]
    pub fn memory() -> Self {
        SnapshotStore::Memory(Arc::default())
    }

    /// Adds a snapshot under its bundle hash, which it returns (memory store only; for tests).
    #[cfg(feature = "test-support")]
    pub fn insert(&self, bundle: Vec<u8>) -> Sha256 {
        let name = Sha256::try_from(sha256_hex(&bundle)).expect("sha256_hex is a sha256");
        if let SnapshotStore::Memory(map) = self {
            map.lock().unwrap().insert(key(&name), bundle);
        }
        name
    }

    /// The bundle whose bytes hash to `bundle_sha256`. A missing, oversized or
    /// different snapshot is an infrastructure error: the platform should have stored
    /// it before sending the job. What is inside is checked by the verifier (the
    /// commit's tree digest must be the snapshot's `sha256`).
    pub async fn get(&self, bundle_sha256: &Sha256) -> Result<Vec<u8>, InfrastructureError> {
        let key = key(bundle_sha256);
        let infra = |what: String| InfrastructureError(format!("snapshot {bundle_sha256}: {what}"));
        let bytes = match self {
            SnapshotStore::S3 { client, bucket } => {
                let object = client
                    .get_object()
                    .bucket(bucket)
                    .key(&key)
                    .send()
                    .await
                    .map_err(|e| infra(aws_sdk_s3::error::DisplayErrorContext(e).to_string()))?;
                let length = announced_length(object.content_length()).map_err(infra)?;
                // Read at most what was announced (and never past the limit), whatever
                // the stream then delivers.
                let mut bytes = Vec::with_capacity(length as usize);
                let mut body = object.body;
                while let Some(chunk) = body
                    .try_next()
                    .await
                    .map_err(|e| infra(format!("reading failed: {e}")))?
                {
                    if (bytes.len() + chunk.len()) as u64 > length {
                        return Err(infra("longer than its announced length".into()));
                    }
                    bytes.extend_from_slice(&chunk);
                }
                bytes
            }
            SnapshotStore::Dir(dir) => read_regular_file(&dir.join(&key)).await.map_err(infra)?,
            #[cfg(feature = "test-support")]
            SnapshotStore::Memory(map) => map
                .lock()
                .unwrap()
                .get(&key)
                .cloned()
                .ok_or_else(|| infra("not in the store".into()))?,
        };
        if bytes.len() as u64 > MAX_SNAPSHOT_BYTES {
            return Err(infra("larger than the limit".into()));
        }
        // The bytes, not only the name: an object replaced under the same key (a new
        // S3 version, a swapped file) is refused.
        let actual = sha256_hex(&bytes);
        if actual != bundle_sha256.as_str() {
            return Err(infra(format!("the stored bytes hash to {actual}")));
        }
        Ok(bytes)
    }
}

/// An S3 answer's announced size, within the limit. An answer without one is refused
/// rather than read to its end first (pen-test round 5, F2).
fn announced_length(content_length: Option<i64>) -> Result<u64, String> {
    let length = content_length
        .and_then(|l| u64::try_from(l).ok())
        .ok_or_else(|| "the store announced no size".to_owned())?;
    if length > MAX_SNAPSHOT_BYTES {
        return Err("larger than the limit".into());
    }
    Ok(length)
}

/// Reads a regular file of at most `MAX_SNAPSHOT_BYTES`. The checks are made on the
/// opened file (`fstat`), not on the path, so a file swapped in between can't be
/// followed; a symlink in the last component isn't opened, and a named pipe doesn't
/// block the open (pen-test round 5, F2; the same pattern as `output::read_regular`).
async fn read_regular_file(path: &Path) -> Result<Vec<u8>, String> {
    use tokio::io::AsyncReadExt;
    let file = tokio::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
        .await
        .map_err(|e| format!("{}: {e}", path.display()))?;
    let meta = file
        .metadata()
        .await
        .map_err(|e| format!("{}: {e}", path.display()))?;
    if !meta.is_file() || meta.len() > MAX_SNAPSHOT_BYTES {
        return Err("not a regular file within the limit".into());
    }
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    // One byte more than the limit, so a file that grew after the fstat is noticed.
    file.take(MAX_SNAPSHOT_BYTES + 1)
        .read_to_end(&mut bytes)
        .await
        .map_err(|e| format!("{}: {e}", path.display()))?;
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Pen-test round 5, F2: an S3 answer without a size is refused, not read fully.
    #[test]
    fn f003_s3_refuses_an_answer_without_a_size_or_over_the_limit() {
        assert!(announced_length(None).is_err());
        assert!(announced_length(Some(-1)).is_err());
        assert!(announced_length(Some(MAX_SNAPSHOT_BYTES as i64 + 1)).is_err());
        assert_eq!(announced_length(Some(42)), Ok(42));
    }
}
