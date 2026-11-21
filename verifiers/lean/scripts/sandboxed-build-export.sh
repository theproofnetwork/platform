#!/usr/bin/env bash
# Build one Lake workspace and export the closure of the given declarations, inside
# a throwaway bubblewrap jail that contains nothing but that workspace.
#
# Usage: sandboxed-build-export.sh <workspace_dir> <module> <targets_file> <export_out>
#
#   <workspace_dir>  checkout prepared by fetch-repo.sh + materialize-deps.sh
#   <module>         Lean module to build and export from (dotted name)
#   <targets_file>   declarations to export, one per line, as printed by
#                    `comparator --print-export-targets`
#   <export_out>     host path that receives the lean4export output
#
# Environment:
#   LEAN_ROOT   Trusted Lean toolchain incl. lean4export (default: /opt/lean)
#
# This is where prover code runs: `lake build` elaborates the workspace and its
# dependencies (lakefiles, `#eval`, macros, build scripts), then lean4export
# loads the resulting .olean files and writes the export to stdout, which is
# the only thing that leaves the jail. The jail is the entire wall:
# no network, own user/pid/ipc/uts namespaces, no nested user namespaces,
# a read-only root, toolchain read-only, the workspace read-only except for
# its .lake (and a private /tmp). Only this
# one workspace is mounted, so a challenge build cannot see the solution nor
# the other way round, and when the jail exits every process it started is
# gone; nothing that ran here exists any more when the exports are compared.
#
# lean4export runs in the same jail as the build that produced the .oleans it
# reads, deliberately: those bytes are that workspace's own output and are
# judged downstream (statement comparison against the other export, axiom
# check, three kernels), so nothing is gained by isolating the exporter from
# them. Nothing downstream relies on the pinned exporter having run: the
# export is treated as prover bytes. The exporter is still launched under a
# clean environment so that the prover cannot trivially substitute it. `lake
# env` is used only to read the workspace's LEAN_PATH (the .olean search path
# over the workspace and its dependencies); it is not used to run lean4export,
# because it prepends every package's writable `.lake/build/bin` to PATH and
# `.lake/build/lib` to LD_LIBRARY_PATH, so a `lean4export` or `libm.so.6`
# written there by the build would be what runs. Instead the exporter is
# exec'd by absolute path from `env -i` with only the toolchain on PATH, in
# a jail whose root is read-only (see below), so the loader's remaining
# inputs, /etc/ld.so.preload and /etc/ld.so.cache, cannot be planted either.
#
# There is deliberately no wall-clock limit: the prover pays for their own
# runner minutes, a killed run can never yield an attestation, and a tight
# bound would only reject slow-but-honest proofs. GitHub's job limit applies.
# (proofexchange: the runner's time and memory limits apply instead.)
#
# Prebuilt packages (proofexchange, F-004 "Prebuilt Mathlib"): with
# PREBUILT_PACKAGES_DIR set (the .lake/packages directory of the image's
# prebuilt Mathlib workspace), every package there for which the workspace has
# the empty mount point materialize-deps.sh leaves for it is mounted over that
# mount point, read-only. Lake finds it at the manifest's revision with its
# build outputs up to date and only replays them; nothing in the jail can
# write to it.
#
# Exit status (proofexchange; upstream exits 1 for everything): 0 exported;
# 3 `lake build` failed; 4 `lake env` failed; 5 the export failed or is empty
# (also when the jail itself could not start); 1 bad arguments. Everything but 1
# comes from inside the jail, where prover code runs, so it is a claim of that
# code, not a fact: callers may only use it in the prover's disfavour.
set -euo pipefail

workspace="${1:-}"
module="${2:-}"
targets_file="${3:-}"
export_out="${4:-}"
if [ -z "$workspace" ] || [ ! -d "$workspace" ] || [ -z "$module" ] || [ -z "$targets_file" ] \
    || [ ! -f "$targets_file" ] || [ -z "$export_out" ] || [ $# -ne 4 ]; then
    echo "Usage: $(basename "$0") <workspace_dir> <module> <targets_file> <export_out>" >&2
    exit 1
fi
if ! [[ "$module" =~ ^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$ ]]; then
    echo "Error: '$module' is not a Lean module name" >&2
    exit 1
fi
LEAN_ROOT="${LEAN_ROOT:-/opt/lean}"
workspace="$(realpath "$workspace")"
# fetch-repo.sh created this as a plain directory after checking the tree; a
# symlink here would redirect the writable bind mount below.
if [ ! -d "$workspace/.lake" ] || [ -L "$workspace/.lake" ]; then
    echo "Error: $workspace/.lake is missing or not a plain directory" >&2
    exit 1
fi

targets=()
while IFS= read -r line; do
    [ -n "$line" ] || continue
    if ! [[ "$line" =~ ^[^[:space:]]+$ ]]; then
        echo "Error: invalid export target '$line'" >&2
        exit 1
    fi
    targets+=("$line")
done <"$targets_file"
if [ "${#targets[@]}" -eq 0 ]; then
    echo "Error: no export targets" >&2
    exit 1
fi

prebuilt_mounts=()
if [ -n "${PREBUILT_PACKAGES_DIR:-}" ]; then
    for pkg in "$PREBUILT_PACKAGES_DIR"/*/; do
        name="$(basename "$pkg")"
        dir="$workspace/.lake/packages/$name"
        if [ -L "$dir" ] || [ -L "$workspace/.lake/packages" ]; then
            echo "Error: $dir is a symlink" >&2
            exit 1
        fi
        # Not required, or fetched at another revision (allowed only without Mathlib).
        [ -d "$dir" ] && [ -z "$(ls -A "$dir")" ] || continue
        prebuilt_mounts+=(--ro-bind "$(realpath "$pkg")" "/work/.lake/packages/$name")
        echo "Using prebuilt $name"
    done
fi

mkdir -p "$(dirname "$export_out")"
rm -f "$export_out"

# The jail's root: a read-only skeleton holding nothing but the mount points
# below. bwrap's own root is a writable tmpfs, in which the build could create
# /etc/ld.so.preload or /etc/ld.so.cache and have the dynamic loader pull a
# library of its choosing into every process started afterwards, lean4export
# included, whatever that process's environment says.
root="$(mktemp -d)"
trap 'rm -rf "$root"' EXIT
mkdir -p "$root"/{usr,lib,lib64,bin,etc/alternatives,opt/lean,work,tmp,proc,dev}

# Build output goes to stderr so that stdout carries the export alone.
# /etc/alternatives: Debian's `which` and a few /usr/bin entries are symlinks
# into it; nothing else from /etc is visible, so Lake and git see no host
# configuration.
echo "Building and exporting $module from $workspace"
rc=0
bwrap \
    --unshare-all \
    --unshare-user \
    --disable-userns \
    --die-with-parent \
    --ro-bind "$root" / \
    --ro-bind /usr /usr \
    --ro-bind /lib /lib \
    --ro-bind /lib64 /lib64 \
    --ro-bind /bin /bin \
    --ro-bind-try /etc/alternatives /etc/alternatives \
    --ro-bind "$LEAN_ROOT" /opt/lean \
    --ro-bind "$workspace" /work \
    --bind "$workspace/.lake" /work/.lake \
    "${prebuilt_mounts[@]}" \
    --tmpfs /tmp \
    --proc /proc \
    --dev /dev \
    --chdir /work \
    env -i PATH="/opt/lean/bin:/usr/bin:/bin" HOME="/tmp" LEAN_ABORT_ON_PANIC=1 \
    /bin/sh -c 'mod="$1"; shift
        lake build --no-cache "$mod" >&2 || exit 3
        lean_path="$(lake env /usr/bin/printenv LEAN_PATH)" || exit 4
        echo "Exporting $mod" >&2
        exec /usr/bin/env -i PATH=/opt/lean/bin HOME=/tmp LEAN_ABORT_ON_PANIC=1 \
            LEAN_SYSROOT=/opt/lean LEAN_PATH="$lean_path" \
            /opt/lean/bin/lean4export "$mod" -- "$@"' \
    sh "$module" "${targets[@]}" >"$export_out" || rc=$?
if [ "$rc" -ne 0 ]; then
    rm -f "$export_out"
    case "$rc" in
        3) echo "Error: building $module failed" >&2 ;;
        4) echo "Error: reading the search path of $module failed" >&2 ;;
        *) echo "Error: exporting $module failed (exit status $rc)" >&2 ;;
    esac
    [ "$rc" -eq 3 ] || [ "$rc" -eq 4 ] || rc=5
    exit "$rc"
fi
if [ ! -s "$export_out" ]; then
    echo "Error: export of $module is empty" >&2
    exit 5
fi
echo "Exported $module: $(wc -c <"$export_out") bytes"
