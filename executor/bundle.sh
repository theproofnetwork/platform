#!/usr/bin/env bash
# What a node downloads when it starts: the executor, gVisor and crane.
#   executor/bundle.sh node.tgz
# Then: platform/scripts/publish-node-bundle.ts node.tgz
set -euo pipefail
out="$(realpath "${1:?output file}")"
cd "$(dirname "$0")"
cargo build --release --locked
dir="$(mktemp -d)"; trap 'rm -rf "$dir"' EXIT
mkdir -p "$dir/get" "$dir/bin"
get() { curl -fsSL -o "$dir/get/$2" "$1"; echo "$3  $dir/get/$2" | sha256sum -c --quiet; }
get https://github.com/google/gvisor/releases/download/release-20261116.0/gvisor-x86_64.tar.bz2 gvisor.tar.bz2 e22638939473759a8602e80f2b96a9b67e4afcdf58f2c51db52b1a8e9031ea45
get https://github.com/google/go-containerregistry/releases/download/v0.22.1/go-containerregistry_Linux_x86_64.tar.gz crane.tar.gz 0ab7a1d6932a213aed964ce97666c3077fe691c8606413674a8b3e0b9ec4cda0
tar xjf "$dir/get/gvisor.tar.bz2" -C "$dir/bin"
tar xzf "$dir/get/crane.tar.gz" -C "$dir/bin" crane
cp target/release/proofexchange-executor "$dir/bin/"
chmod 0755 "$dir"/bin/* && tar czf "$out" -C "$dir" --owner=0 --group=0 bin
sha256sum "$out"
