//! `inspect.pl`, the second half of fetch mode, run here without a sandbox: its paths `/in/bundle` and `/out/` moved
//! into a temporary directory. Needs `perl` and `git`, as the tools image has. The sandboxed run is in `fetch.rs`.
use executor::fetch::line_count;
use std::fs;
use std::path::Path;
use std::process::Command;

const INSPECT: &str = include_str!("../src/inspect.pl");

fn git(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .current_dir(dir)
        .args([
            "-c",
            "user.name=t",
            "-c",
            "user.email=t@t.test",
            "-c",
            "commit.gpgsign=false",
        ])
        .args(args)
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8(out.stdout).unwrap().trim().into()
}

#[test]
fn counts_the_lines_of_text_files_only() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join("repo");
    fs::create_dir_all(repo.join("dir")).unwrap();
    git(&repo, &["init", "--quiet", "-b", "snapshot"]);
    fs::write(repo.join("dir/A.lean"), "theorem x : True := sorry\n\n-- end\n").unwrap(); // 3
    fs::write(repo.join("copy.lean"), "theorem x : True := sorry\n\n-- end\n").unwrap(); // 3 again: each path counts
    fs::write(repo.join("README"), "no final newline").unwrap(); // 1
    fs::write(repo.join("crlf.txt"), "a\r\nb\r\n").unwrap(); // 2
    fs::write(repo.join("empty"), "").unwrap(); // 0
    fs::write(repo.join("binary"), b"\x89PNG\r\n\x1a\n\0\0\nmore\n").unwrap(); // binary: 0
    fs::write(repo.join("huge.txt"), "x\n".repeat(600_000)).unwrap(); // over 1 MiB: 0
    let mut late_nul = "y\n".repeat(5000).into_bytes();
    late_nul.push(0); // past the first 8000 bytes: still text, as git tells it
    fs::write(repo.join("late-nul.txt"), &late_nul).unwrap(); // 5000 + 1
    std::os::unix::fs::symlink("README", repo.join("link")).unwrap(); // a link: 0
    git(&repo, &["add", "-A"]);
    git(&repo, &["commit", "--quiet", "-m", "x"]);
    let commit = git(&repo, &["rev-parse", "HEAD"]);
    let bundle = dir.path().join("bundle");
    git(
        &repo,
        &["bundle", "create", "--quiet", bundle.to_str().unwrap(), "snapshot"],
    );

    let out = dir.path().join("out");
    fs::create_dir(&out).unwrap();
    let script = INSPECT
        .replace("/in/bundle", bundle.to_str().unwrap())
        .replace("/out/", &format!("{}/", out.display()));
    let path = dir.path().join("inspect.pl");
    fs::write(&path, script).unwrap();
    let ran = Command::new("perl")
        .arg(&path)
        .args(["https://github.com/example/x", &commit, ""])
        .env("HOME", dir.path())
        .output()
        .unwrap();
    assert!(ran.status.success(), "{}", String::from_utf8_lossy(&ran.stderr));
    let written = fs::read(out.join("lines")).unwrap();
    assert_eq!(line_count(&written), Some(3 + 3 + 1 + 2 + 5001));
}

#[test]
fn a_browsable_copy_that_cannot_be_written_is_skipped_not_fatal() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join("repo");
    fs::create_dir_all(&repo).unwrap();
    git(&repo, &["init", "--quiet", "-b", "snapshot"]);
    fs::write(repo.join("A.lean"), "theorem x : True := sorry\n").unwrap();
    git(&repo, &["add", "-A"]);
    git(&repo, &["commit", "--quiet", "-m", "x"]);
    let commit = git(&repo, &["rev-parse", "HEAD"]);
    let bundle = dir.path().join("bundle");
    git(
        &repo,
        &["bundle", "create", "--quiet", bundle.to_str().unwrap(), "snapshot"],
    );
    let out = dir.path().join("out");
    // Something in its way: the copy can't be written there.
    fs::create_dir_all(out.join("sources")).unwrap();
    let script = INSPECT
        .replace("/in/bundle", bundle.to_str().unwrap())
        .replace("/out/", &format!("{}/", out.display()));
    let path = dir.path().join("inspect.pl");
    fs::write(&path, script).unwrap();
    let ran = Command::new("perl")
        .arg(&path)
        .args(["https://github.com/example/x", &commit, ""])
        .env("HOME", dir.path())
        .output()
        .unwrap();
    assert!(ran.status.success(), "{}", String::from_utf8_lossy(&ran.stderr));
    assert!(String::from_utf8_lossy(&ran.stderr).contains("the browsable copy couldn't be written"));
    assert_eq!(line_count(&fs::read(out.join("lines")).unwrap()), Some(1));
    assert!(fs::read(out.join("digest")).is_ok());
}
