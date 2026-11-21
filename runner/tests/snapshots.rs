//! The snapshot store: where challenges and submissions come from.

use proofexchange_runner::contract::Sha256;
use proofexchange_runner::snapshots::{MAX_SNAPSHOT_BYTES, SnapshotStore, key};

fn sha(c: char) -> Sha256 {
    Sha256::try_from(c.to_string().repeat(64)).unwrap()
}

#[tokio::test]
async fn f003_a_folder_store_reads_snapshots_by_their_hash() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(dir.path().join("snapshots")).unwrap();
    std::fs::write(dir.path().join(key(&sha('a'))), b"bundle").unwrap();
    let store = SnapshotStore::from_spec(&format!("dir:{}", dir.path().display()))
        .await
        .unwrap();
    assert_eq!(store.get(&sha('a')).await.unwrap(), b"bundle");
    assert!(store.get(&sha('b')).await.is_err());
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

#[tokio::test]
async fn f003_only_s3_and_folder_stores_are_configurable() {
    for bad in [
        "",
        "https://example.com/x",
        "s3://",
        "s3://bucket/path",
        "/tmp/x",
    ] {
        assert!(SnapshotStore::from_spec(bad).await.is_err(), "{bad}");
    }
}
