//! Where submissions come from: snapshots the platform stored as git bundles when they
//! were submitted, named by the sha256 of the bundle's bytes. The runner reads them,
//! checks that the bytes hash to the job's `bundleSha256`, and puts them into the
//! machine's `/in`. So a run never depends on anyone's repository still existing, the
//! machine needs no network at all, and every run of a job sees the same bytes
//! (pen-test round 5, F1). (The challenge is a single file carried in the job.)
//!
//! In production the store is an S3 bucket with Object Lock (written only by the
//! platform, read only by the runner); for development and tests, a local folder or
//! memory.

use std::collections::HashMap;
use std::path::PathBuf;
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

    /// Adds a snapshot under its bundle hash, which it returns (memory store only; for tests).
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
        // The bytes, not only the name: an object replaced under the same key (a new
        // S3 version, a swapped file) is refused.
        let actual = sha256_hex(&bytes);
        if actual != bundle_sha256.as_str() {
            return Err(infra(format!("the stored bytes hash to {actual}")));
        }
        Ok(bytes)
    }
}
