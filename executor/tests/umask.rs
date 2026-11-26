//! A process of its own: the umask is everyone's.
use executor::contract::End;
use executor::images::{Images, TOOLS};
use executor::sandbox::{Run, Sandbox};
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::process::Command;

struct None_;

impl Sandbox for None_ {
    fn run(&self, _: &Run, _: &dyn Fn() -> bool) -> Option<End> {
        unreachable!("the tools are unpacked without one")
    }
}

#[test]
fn unpacks_for_any_user_whatever_the_umask() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("root");
    fs::create_dir(&root).unwrap();
    fs::write(root.join("f"), "x").unwrap();
    fs::set_permissions(root.join("f"), fs::Permissions::from_mode(0o644)).unwrap();
    let tar = dir.path().join("t.tar");
    Command::new("tar")
        .args(["-cf"])
        .arg(&tar)
        .arg("-C")
        .arg(&root)
        .arg("f")
        .status()
        .unwrap();
    let crane = dir.path().join("crane");
    fs::write(&crane, format!("#!/bin/sh\nexec cat {}\n", tar.display())).unwrap();
    fs::set_permissions(&crane, fs::Permissions::from_mode(0o755)).unwrap();
    let images = Images {
        dir: dir.path().join("i"),
        crane,
        max_bytes: 1 << 20,
        sandbox: &None_,
    };
    // SAFETY: umask can't fail.
    let before = unsafe { libc::umask(0o077) };
    let unpacked = images.rootfs(TOOLS, None, &|| false);
    unsafe { libc::umask(before) };
    let unpacked = unpacked.unwrap();
    let mode = |p: &std::path::Path| fs::metadata(p).unwrap().permissions().mode() & 0o777;
    assert_eq!(
        (mode(&unpacked), mode(&unpacked.join("in")), mode(&unpacked.join("f"))),
        (0o755, 0o755, 0o644)
    );
}
