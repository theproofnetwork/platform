//! Where submissions come from: snapshots the platform stored as git bundles when they
//! were submitted, named by their content's sha256. The runner reads them and puts
//! them into the machine's `/in`, so a run never depends on anyone's repository still
//! existing, and the machine needs no network at all. (The challenge is a single file
//! carried in the job.)
//!
//! In production the store is an S3 bucket with Object Lock (written only by the
//! platform, read only by the runner); for development and tests, a local folder or
//! memory.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use crate::contract::Sha256;
use crate::machines::InfrastructureError;

/// A snapshot larger than this is refused (a Lean package without build output is
/// far smaller).
pub const MAX_SNAPSHOT_BYTES: u64 = 100_000_000;

/// The object key of a snapshot, in every store.
pub fn key(sha256: &Sha256) -> String {
    format!("snapshots/{sha256}.bundle")
}

#[derive(Clone)]
pub enum SnapshotStore {
    S3 {
        client: aws_sdk_s3::Client,
        bucket: String,
    },
    /// `<dir>/snapshots/<sha256>.bundle`, for local development.
    Dir(PathBuf),
    /// For tests.
    Memory(Arc<Mutex<HashMap<String, Vec<u8>>>>),
}

impl std::fmt::Debug for SnapshotStore {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            SnapshotStore::S3 { bucket, .. } => write!(f, "S3({bucket})"),
            SnapshotStore::Dir(dir) => write!(f, "Dir({})", dir.display()),
            SnapshotStore::Memory(_) => write!(f, "Memory"),
        }
    }
}

impl SnapshotStore {
    /// `s3://<bucket>` (credentials and region from the usual AWS variables) or
    /// `dir:<path>`.
    pub async fn from_spec(spec: &str) -> Result<Self, String> {
        if let Some(bucket) = spec.strip_prefix("s3://") {
            if bucket.is_empty() || bucket.contains('/') {
                return Err(format!("not a bucket: {spec:?}"));
            }
            let config = aws_config::load_from_env().await;
            Ok(SnapshotStore::S3 {
                client: aws_sdk_s3::Client::new(&config),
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

    pub fn memory() -> Self {
        SnapshotStore::Memory(Arc::default())
    }

    /// Adds a snapshot (memory store only; for tests).
    pub fn insert(&self, sha256: &Sha256, bundle: Vec<u8>) {
        if let SnapshotStore::Memory(map) = self {
            map.lock().unwrap().insert(key(sha256), bundle);
        }
    }

    /// The bundle named `sha256`. A missing or oversized snapshot is an infrastructure
    /// error: the platform should have stored it before sending the job. The content
    /// itself is checked by the verifier (its tree digest must be `sha256`).
    pub async fn get(&self, sha256: &Sha256) -> Result<Vec<u8>, InfrastructureError> {
        let key = key(sha256);
        let infra = |what: String| InfrastructureError(format!("snapshot {sha256}: {what}"));
        let bytes = match self {
            SnapshotStore::S3 { client, bucket } => {
                let object = client
                    .get_object()
                    .bucket(bucket)
                    .key(&key)
                    .send()
                    .await
                    .map_err(|e| infra(aws_sdk_s3::error::DisplayErrorContext(e).to_string()))?;
                if object.content_length().unwrap_or(0) as u64 > MAX_SNAPSHOT_BYTES {
                    return Err(infra("larger than the limit".into()));
                }
                object
                    .body
                    .collect()
                    .await
                    .map_err(|e| infra(format!("reading failed: {e}")))?
                    .into_bytes()
                    .to_vec()
            }
            SnapshotStore::Dir(dir) => {
                let path = dir.join(&key);
                let meta = tokio::fs::symlink_metadata(&path)
                    .await
                    .map_err(|e| infra(format!("{}: {e}", path.display())))?;
                if !meta.is_file() || meta.len() > MAX_SNAPSHOT_BYTES {
                    return Err(infra("not a regular file within the limit".into()));
                }
                tokio::fs::read(&path)
                    .await
                    .map_err(|e| infra(format!("{}: {e}", path.display())))?
            }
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
        Ok(bytes)
    }
}
