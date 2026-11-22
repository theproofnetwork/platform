#!/usr/bin/env bash
# Populate a Lake workspace's `.lake/packages` from its `lake-manifest.json` so that
# `lake build` inside the (network-less) comparator jail finds every dependency
# already present at the pinned revision.
#
# Usage: materialize-deps.sh <project_dir>
#
# Lake never runs here. `lake update` would elaborate the `lakefile.lean` of every
# dependency on the host to discover transitive requires; the manifest already
# lists the flattened, transitive set with a git url and an exact revision per
# package, and that is all a checkout needs. Each entry goes through
# fetch-repo.sh, i.e. the same jail, the same protocol restrictions and the same
# tree policy (no `.lake`, no build outputs) as the root repositories.
#
# What the manifest is allowed to say (anything else is a rejection, not a
# best-effort guess; Lake would fail offline anyway, this only makes the reason
# legible):
#   - it exists and is a regular file (a package without one cannot build in the
#     read-only workspace, since Lake would try to create it);
#   - `packagesDir` is exactly ".lake/packages" and `lakeDir` exactly ".lake":
#     `.lake` is the directory fetch-repo.sh created empty and the only path the
#     jail can write, so a manifest pointing elsewhere would either be unbuildable
#     or, worse, make us clone into a path the repository itself controls (a
#     committed symlink, say).
#   - every package is `type: "git"` with an https `url` and a full-length `rev`;
#     `path` dependencies reach outside the attested tree by construction.
#   - `name` is a single safe path component and unique.
# Lake compares the checkout's `origin` URL and HEAD against the manifest at build
# time and would try to re-clone on a mismatch, so the URL is used verbatim and the
# revision is verified by fetch-repo.sh.
#
# Prebuilt packages (proofexchange, F-004 "Prebuilt Mathlib"): with PREBUILT_MANIFEST
# set to the lake-manifest.json of the image's prebuilt Mathlib workspace, the packages
# it lists (Mathlib and its dependencies, compiled while the image was built) are not
# fetched. An entry with the same name, revision and no subDir gets an empty directory
# in .lake/packages instead, which sandboxed-build-export.sh mounts the prebuilt,
# read-only package over (Lake does not touch a package whose HEAD already is the
# manifest's revision, so the URL is only a locator there). If the manifest requires
# Mathlib at all -- by name or by its repository URL -- it must be exactly the prebuilt
# release: Mathlib itself and every package of that release the manifest lists must be
# at the prebuilt revision. Prebuilt-named packages in a manifest without Mathlib are
# used prebuilt when they match and fetched like any other dependency otherwise.
#
# Offline (proofexchange): with MATERIALIZE_OFFLINE=1 nothing is fetched. A run has no
# network, so an entry the image doesn't provide prebuilt makes the package invalid
# (exit 2) instead of failing to fetch. One exception: with CHALLENGE_CHECKOUT and
# CHALLENGE_COMMIT set (for a submission), an entry pinned at the challenge's commit is
# the challenge itself; its checkout (from the challenge's snapshot, already through
# fetch-repo.sh's rules) is copied in, with the entry's URL as origin, so that Lake
# finds it at the manifest's revision and doesn't try to fetch it.
#
# Exit status (proofexchange; upstream exits 1 for everything): 0 done; 2 the manifest,
# or the tree of a dependency, breaks the rules above (the package is invalid); 3 the
# manifest pins a Mathlib other than the prebuilt release; 1 anything else (bad
# arguments, a dependency that cannot be fetched), which says nothing about the package.
set -euo pipefail

project="${1:-}"
if [ -z "$project" ] || [ ! -d "$project" ] || [ $# -ne 1 ]; then
    echo "Usage: $(basename "$0") <project_dir>" >&2
    exit 1
fi
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
manifest="$project/lake-manifest.json"

# Lake writes a manifest on its first run even for a package without
# dependencies, and inside the jail the workspace root is read-only, so a
# package that never committed one cannot be built at all. Say so here.
if [ ! -e "$manifest" ] && [ ! -L "$manifest" ]; then
    echo "Error: $project has no lake-manifest.json; run \`lake update\` and commit the manifest" >&2
    exit 2
fi
if [ ! -f "$manifest" ] || [ -L "$manifest" ]; then
    echo "Error: $manifest is not a regular file" >&2
    exit 2
fi
if [ ! -d "$project/.lake" ] || [ -L "$project/.lake" ]; then
    echo "Error: $project/.lake must be a directory created by fetch-repo.sh" >&2
    exit 1
fi

# One jq program validates the whole document and prints the entries as
# tab-separated lines; any violation is a single error message and a non-zero exit.
entries="$(jq -r '
  def fail(msg): error("manifest rejected: " + msg);
  if type != "object" then fail("not an object") else . end
  | if (.packagesDir // ".lake/packages") != ".lake/packages" then fail("packagesDir must be .lake/packages") else . end
  | if (.lakeDir // ".lake") != ".lake" then fail("lakeDir must be .lake") else . end
  | (.packages // []) as $pkgs
  | if ($pkgs | type) != "array" then fail("packages must be an array") else . end
  | if ($pkgs | map(.name) | unique | length) != ($pkgs | length) then fail("duplicate package names") else . end
  | $pkgs[]
  | if .type != "git" then fail("package \(.name // "?") is not a git dependency") else . end
  | if (.name | type) != "string" or (.name | test("^[A-Za-z0-9_][A-Za-z0-9_.-]*$") | not) or .name == "." or .name == ".."
      then fail("invalid package name \(.name)") else . end
  | if (.url | type) != "string" or (.url | test("^https://[^[:space:][:cntrl:]@]+$") | not)
      then fail("package \(.name) has no acceptable https url") else . end
  | if (.rev | type) != "string" or (.rev | test("^([a-f0-9]{40}|[a-f0-9]{64})$") | not)
      then fail("package \(.name) is not pinned to a full revision") else . end
  | [.name, .url, .rev] | @tsv
' "$manifest")" || exit 2

# Which entries the prebuilt Mathlib release provides; see the header. Prints one line
# per entry, "prebuilt" or "fetch", in manifest order; exits 3 (via jq's halt_error)
# when the manifest requires Mathlib but not exactly the prebuilt release.
sources=""
if [ -n "${PREBUILT_MANIFEST:-}" ]; then
    sources="$(jq -r --slurpfile pre "$PREBUILT_MANIFEST" '
      def norm: ascii_downcase | sub("/+$"; "") | sub("\\.git$"; "");
      def mismatch(msg): ("Mathlib mismatch: " + msg + "\n") | halt_error(3);
      ($pre[0].packages | map({key: .name, value: .}) | from_entries) as $p
      | ($p | to_entries | map({key: (.value.url | norm), value: .key}) | from_entries) as $byurl
      | (.packages // []) as $pkgs
      | ($p.mathlib.url | norm) as $mathlib_url
      | ($pkgs | map(select(.name == "mathlib" or ((.url | norm) == $mathlib_url))) | length > 0) as $uses_mathlib
      | if $uses_mathlib then
          [ $pkgs[]
            | if $byurl[.url | norm] != null and $byurl[.url | norm] != .name then
                mismatch("package \(.name) comes from \(.url), which is \($byurl[.url | norm]) of the verifier'"'"'s Mathlib release; require it under that name")
              elif $p[.name] != null and .subDir != null then
                mismatch("package \(.name) sets subDir \(.subDir); the verifier'"'"'s Mathlib release uses the repository root")
              elif $p[.name] != null and .rev != $p[.name].rev then
                mismatch("package \(.name) is pinned to \(.rev); the verifier'"'"'s Mathlib release has \($p[.name].rev)")
              else . end ] | length
        else 0 end
      | $pkgs[]
      | if $p[.name] != null and .rev == $p[.name].rev and .subDir == null then "prebuilt" else "fetch" end
    ' "$manifest")" || exit $?
fi

mkdir "$project/.lake/packages"
count=0
prebuilt=0
exec 3<<<"$sources"
while IFS=$'\t' read -r name url rev; do
    [ -n "$name" ] || continue
    source=fetch
    [ -z "$sources" ] || IFS= read -r source <&3
    if [ "$source" = prebuilt ]; then
        # An empty mount point; the prebuilt package is mounted over it in the build jail.
        mkdir "$project/.lake/packages/$name"
        echo "Dependency $name @ $rev: prebuilt in the image"
        prebuilt=$((prebuilt + 1))
        continue
    fi
    if [ -n "${CHALLENGE_COMMIT:-}" ] && [ "$rev" = "$CHALLENGE_COMMIT" ] && [ -d "${CHALLENGE_CHECKOUT:-}/.git" ]; then
        cp -a "$CHALLENGE_CHECKOUT" "$project/.lake/packages/$name"
        # shellcheck source=scripts/git-jail.sh
        source "$here/git-jail.sh"
        git_jail "$project/.lake/packages/$name" offline git remote add origin -- "$url"
        echo "Dependency $name @ $rev: the challenge's snapshot"
        count=$((count + 1))
        continue
    fi
    if [ "${MATERIALIZE_OFFLINE:-0}" = 1 ]; then
        echo "Error: dependency $name ($url @ $rev) is not part of this verifier's Mathlib release; only those packages, at exactly its revisions, can be used (nothing is fetched during a run)" >&2
        exit 2
    fi
    echo "::group::Dependency $name"
    rc=0
    bash "$here/fetch-repo.sh" "$url" "$rev" "$project/.lake/packages/$name" 3<&- || rc=$?
    echo "::endgroup::"
    if [ "$rc" -ne 0 ]; then
        echo "Error: dependency $name ($url @ $rev) could not be checked out" >&2
        [ "$rc" -eq 2 ] && exit 2
        exit 1
    fi
    count=$((count + 1))
done <<<"$entries"

echo "Materialized $count dependencies into $project/.lake/packages ($prebuilt prebuilt)"
