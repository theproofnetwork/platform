//! The snapshot store: where submissions come from.

use proofexchange_runner::contract::{Sha256, sha256_hex};
use proofexchange_runner::snapshots::{MAX_SNAPSHOT_BYTES, SnapshotStore, key};

fn sha(c: char) -> Sha256 {
    Sha256::try_from(c.to_string().repeat(64)).unwrap()
}

/// An empty AWS configuration; the folder store doesn't use it.
fn aws() -> aws_config::SdkConfig {
    aws_config::SdkConfig::builder().build()
}

fn name_of(bytes: &[u8]) -> Sha256 {
    Sha256::try_from(sha256_hex(bytes)).unwrap()
}

#[tokio::test]
async fn f003_a_folder_store_reads_snapshots_by_their_bundle_hash() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(dir.path().join("snapshots")).unwrap();
    std::fs::write(dir.path().join(key(&name_of(b"bundle"))), b"bundle").unwrap();
    let store = SnapshotStore::from_spec(&format!("dir:{}", dir.path().display()), &aws()).unwrap();
    assert_eq!(store.get(&name_of(b"bundle")).await.unwrap(), b"bundle");
    assert!(store.get(&sha('b')).await.is_err());
}

/// Pen-test round 5, F1: the name is the hash of the bytes, and the bytes are checked.
#[tokio::test]
async fn f003_a_folder_store_refuses_bytes_that_dont_match_the_name() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(dir.path().join("snapshots")).unwrap();
    std::fs::write(dir.path().join(key(&name_of(b"bundle"))), b"swapped").unwrap();
    let store = SnapshotStore::Dir(dir.path().to_owned());
    let error = store.get(&name_of(b"bundle")).await.unwrap_err();
    assert!(error.0.contains(&sha256_hex(b"swapped")), "{error}");
}

#[tokio::test]
async fn f003_a_folder_store_refuses_symlinks_and_oversized_snapshots() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(dir.path().join("snapshots")).unwrap();
    std::os::unix::fs::symlink("/etc/passwd", dir.path().join(key(&sha('a')))).unwrap();
    let big = std::fs::File::create(dir.path().join(key(&sha('b')))).unwrap();
    big.set_len(MAX_SNAPSHOT_BYTES + 1).unwrap();
    let store = SnapshotStore::Dir(dir.path().to_owned());
    assert!(store.get(&sha('a')).await.is_err());
    assert!(store.get(&sha('b')).await.is_err());
}

/// Pen-test round 5, F2: the checks are made on the opened file, and opening a named
/// pipe neither blocks nor reads it.
#[tokio::test]
async fn f003_a_folder_store_refuses_a_named_pipe_without_blocking() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(dir.path().join("snapshots")).unwrap();
    let fifo = dir.path().join(key(&sha('c')));
    let made = std::process::Command::new("mkfifo")
        .arg(&fifo)
        .status()
        .unwrap();
    assert!(made.success());
    let store = SnapshotStore::Dir(dir.path().to_owned());
    let read = tokio::time::timeout(std::time::Duration::from_secs(5), store.get(&sha('c')))
        .await
        .expect("opening a named pipe must not block");
    assert!(read.is_err());
}

#[tokio::test]
async fn f003_only_s3_and_folder_stores_are_configurable() {
    for bad in [
        "",
        "https://example.com/x",
        "s3://",
        "s3://bucket/path",
        "/tmp/x",
    ] {
        assert!(SnapshotStore::from_spec(bad, &aws()).is_err(), "{bad}");
    }
}
