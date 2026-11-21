#!/usr/bin/env bash
# Build the prebuilt Mathlib workspace of the image (F-004 "Prebuilt Mathlib").
#
# Usage: build-mathlib.sh <mathlib.lock> <workspace_dir> clone
#        build-mathlib.sh <mathlib.lock> <workspace_dir> build <lake target>...
#        build-mathlib.sh <mathlib.lock> <workspace_dir> seal
#
# Runs while the image is built (Dockerfile, stage `mathlib`), as root, with
# network access, from trusted sources only: Mathlib at the commit in
# mathlib.lock and each dependency at the revision Mathlib's lake-manifest.json
# pins, all fetched by commit id from the URLs that manifest names and checked
# after checkout. Nothing is downloaded from a build cache; `lake build
# --no-cache` compiles everything from source with the pinned toolchain.
# (ProofWidgets' JavaScript bundle is not Lean and is part of its git tree.)
#
#   clone  creates <workspace_dir> as a Lake package `prebuilt` that requires
#          Mathlib, with the packages checked out in .lake/packages and a
#          lake-manifest.json listing them: Mathlib, then Mathlib's own
#          manifest entries. This manifest is what materialize-deps.sh compares
#          challenge and submission manifests against (PREBUILT_MANIFEST).
#   build  runs `lake build --no-cache` for the given targets; the Dockerfile
#          builds a few milestones in separate layers so that an interrupted
#          image build resumes after the last finished one.
#   seal   checks that a further build has nothing left to do, then makes the
#          workspace root-owned and read-only.
#
# Packages are later mounted read-only at /work/.lake/packages/<name> of a build
# jail (sandboxed-build-export.sh); Lake finds them at the manifest's revision
# with up-to-date traces and only replays them.
set -euo pipefail

lock="${1:-}"
ws="${2:-}"
cmd="${3:-}"
if [ -z "$lock" ] || [ ! -f "$lock" ] || [ -z "$ws" ] || [ -z "$cmd" ]; then
    echo "Usage: $(basename "$0") <mathlib.lock> <workspace_dir> clone|build <target>...|seal" >&2
    exit 1
fi
shift 3
export PATH="${LEAN_ROOT:-/opt/lean}/bin:$PATH"
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0

url="$(jq -er '.url' "$lock")"
commit="$(jq -er '.commit' "$lock")"
version="$(jq -er '.version' "$lock")"
[[ "$commit" =~ ^[0-9a-f]{40}$ ]] || { echo "Error: mathlib.lock commit is not a full id" >&2; exit 1; }

# checkout <url> <rev> <dir>: exactly <rev>, nothing else (no tags, no submodules).
checkout() {
    local u="$1" rev="$2" dir="$3"
    git init -q "$dir"
    git -C "$dir" remote add origin -- "$u"
    git -C "$dir" -c protocol.allow=never -c protocol.https.allow=always \
        fetch -q --depth 1 --no-tags origin "$rev"
    git -C "$dir" -c advice.detachedHead=false checkout -q --detach "$rev"
    [ "$(git -C "$dir" rev-parse HEAD)" = "$rev" ] || { echo "Error: $u is not at $rev" >&2; exit 1; }
    echo "Checked out $u @ $rev"
}

case "$cmd" in
    clone)
        [ ! -e "$ws" ] || { echo "Error: $ws exists" >&2; exit 1; }
        mkdir -p "$ws/.lake/packages"
        checkout "$url" "$commit" "$ws/.lake/packages/mathlib"
        m="$ws/.lake/packages/mathlib"
        want="leanprover/lean4:$(lean --version | sed -E 's/^Lean \(version ([^,]+),.*/v\1/')"
        have="$(tr -d '[:space:]' <"$m/lean-toolchain")"
        if [ "$have" != "$want" ]; then
            echo "Error: Mathlib $version wants $have, the toolchain is $want" >&2
            exit 1
        fi
        jq -r '.packages[] | select(.type == "git") | [.name, .url, .rev] | @tsv' "$m/lake-manifest.json" |
            while IFS=$'\t' read -r name u rev; do
                [[ "$name" =~ ^[A-Za-z0-9_][A-Za-z0-9_.-]*$ ]] || { echo "Error: package name $name" >&2; exit 1; }
                checkout "$u" "$rev" "$ws/.lake/packages/$name"
            done
        printf 'name = "prebuilt"\n\n[[require]]\nname = "mathlib"\ngit = "%s"\nrev = "%s"\n' \
            "$url" "$commit" >"$ws/lakefile.toml"
        # The manifest `lake update` would write: Mathlib, then its own entries as inherited.
        jq --arg url "$url" --arg rev "$commit" '{
            version, packagesDir: ".lake/packages",
            packages: ([{url: $url, type: "git", subDir: null, scope: "", rev: $rev, name: "mathlib",
                         manifestFile: "lake-manifest.json", inputRev: $rev, inherited: false,
                         configFile: "lakefile.lean"}]
                       + (.packages | map(.inherited = true))),
            name: "prebuilt", lakeDir: ".lake"}' "$m/lake-manifest.json" >"$ws/lake-manifest.json"
        cat "$ws/lake-manifest.json"
        ;;
    build)
        [ $# -gt 0 ] || { echo "Error: no targets" >&2; exit 1; }
        cd "$ws"
        lake build --no-cache "$@"
        ;;
    seal)
        cd "$ws"
        # Everything must be built: a second build may only replay.
        out="$(lake build --no-cache Mathlib 2>&1)"
        if grep -qE '(Building|Compiling) ' <<<"$out"; then
            echo "Error: Mathlib is not completely built:" >&2
            grep -E '(Building|Compiling) ' <<<"$out" | head -20 >&2
            exit 1
        fi
        chown -R root:root "$ws"
        chmod -R a-w "$ws"
        du -sh "$ws"
        ;;
    *)
        echo "Error: unknown command $cmd" >&2
        exit 1
        ;;
esac
