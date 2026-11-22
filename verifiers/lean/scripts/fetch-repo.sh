#!/usr/bin/env bash
# Check out one untrusted git repository at an exact commit.
#
# Usage: fetch-repo.sh [--require-toml] <https_url> <commit> <dest_dir>
#        fetch-repo.sh [--require-toml] --bundle <bundle_file> <commit> <dest_dir>
#
#   <https_url>   prover-chosen locator; nothing about it is trusted
#   <commit>      full SHA-1 (40 hex) or SHA-256 (64 hex) object id
#   <dest_dir>    must not exist yet; created here, so nothing can sit there beforehand
#   --bundle      (proofexchange) take the commit from a git bundle file instead of a URL:
#                 the platform's snapshot of a submission. No network is used. Only the
#                 objects are taken (index-pack --strict); the bundle's refs and HEAD are
#                 ignored, so they can't select a decoy commit or reach a path. Bundles
#                 with prerequisites or capabilities other than @object-format are
#                 refused. Before checkout the tree's size and file count are capped;
#                 after it, every file must hold exactly its blob's bytes, so attributes
#                 (`ident`, `eol`) can't make Lean compile something the tree digest
#                 doesn't describe.
#   --require-toml
#                 additionally demand a regular `lakefile.toml` and no `lakefile.lean` at
#                 the root. The workflow passes this for the challenge: a `lakefile.lean` is
#                 a program that runs at `lake build` and could write oleans a reviewer of
#                 the sources never sees, while TOML is inert.
#
# This is the only code path through which prover-controlled bytes reach the host, so it
# does one narrow thing -- make git put the commit's tree into <dest_dir> -- and refuses
# everything else:
#   - https only, also across redirects: protocol.allow=never plus an explicit allow for
#     https closes ext:: (command execution), file://, ssh://, git:// and any other
#     transport; the URL is validated first and passed after `--`.
#   - no credentials, no prompts, no host git config (see git-jail.sh). The prover cannot
#     make git use anything the runner may hold, and private repositories simply fail.
#   - git runs inside the bubblewrap jail of git-jail.sh, which has the network but can
#     write only to the destination directory. Hostile packfiles are parsed there; a git
#     bug yields a throwaway jail and a directory the pipeline treats as untrusted anyway.
#     transfer/fetch.fsckObjects reject malformed objects up front.
#   - exactly the requested commit: fetched by id (full fetch as fallback for hosts that do
#     not serve arbitrary ids), checked out detached, HEAD compared to the argument.
#     Git's SHA-1 implementation detects collision attacks on receipt.
#   - no hooks (not versioned, and core.hooksPath is neutralised anyway), no submodules
#     (trees with gitlink entries are rejected outright),
#     no clean/smudge filters (they need configuration that does not exist here).
#   - the tree may not contain `.lake` at any depth, nor Lake build outputs (*.olean,
#     *.ilean, *.trace, *.hash). The workflow bind-mounts <dest_dir>/.lake read-write into
#     the build jail, so a committed `.lake` (a symlink, say) would redirect that
#     mount; and a committed olean with a matching trace would make `lake build` a no-op,
#     letting the exported environment come from bytes nobody reviewing the sources sees.
#     `.lake` is created empty afterwards, so every olean the run reads was built here.
# Size and time are deliberately unbounded: the prover pays for the runner, and a failed
# fetch can never yield an attestation.
#
# Exit status (proofexchange; upstream exits 1 for everything): 0 checked out; 2 the commit
# was fetched but its tree breaks the policy above (the package is invalid, and the checkout
# is left in place so that its digest can still be taken); 1 anything else (bad arguments,
# unreachable repository, unknown commit), which says nothing about the package.
set -euo pipefail

require_toml=0
bundle=""
url=""
while [ $# -gt 0 ]; do
    case "$1" in
        --require-toml) require_toml=1; shift ;;
        --bundle) bundle="${2:-}"; shift 2 || { echo "Error: --bundle needs a file" >&2; exit 1; } ;;
        *) break ;;
    esac
done
usage() {
    echo "Usage: $(basename "$0") [--require-toml] (<https_url> | --bundle <file>) <commit> <dest_dir>" >&2
    exit 1
}
if [ -n "$bundle" ]; then
    [ $# -eq 2 ] || usage
else
    [ $# -eq 3 ] || usage
    url="$1"
    shift
fi
commit="${1:-}"
dest="${2:-}"
[ -n "$commit" ] && [ -n "$dest" ] || usage

# Limits for a snapshot's tree (bundle mode), checked before checkout: a 100 MB bundle
# can unpack to far more than the machine's disk.
MAX_TREE_BYTES="${FETCH_MAX_TREE_BYTES:-2147483648}"
MAX_TREE_FILES="${FETCH_MAX_TREE_FILES:-100000}"
MAX_BUNDLE_BYTES=100000000

if [ -z "$bundle" ]; then
    # No whitespace or control characters (log injection, argument confusion), no
    # userinfo (credentials do not belong in a locator), nothing but https.
    if ! [[ "$url" =~ ^https://[^[:space:][:cntrl:]@]+$ ]]; then
        echo "Error: repository URL must be https:// without userinfo or whitespace" >&2
        exit 1
    fi
else
    if [ ! -f "$bundle" ] || [ -L "$bundle" ]; then
        echo "Error: the snapshot $bundle is missing or not a regular file" >&2
        exit 1
    fi
    if [ "$(stat -c %s "$bundle")" -gt "$MAX_BUNDLE_BYTES" ]; then
        echo "Error: the snapshot is larger than $MAX_BUNDLE_BYTES bytes" >&2
        exit 1
    fi
fi
if ! [[ "$commit" =~ ^([a-f0-9]{40}|[a-f0-9]{64})$ ]]; then
    echo "Error: commit must be a full lowercase SHA-1 or SHA-256 object id" >&2
    exit 1
fi
if [ -e "$dest" ] || [ -L "$dest" ]; then
    echo "Error: destination '$dest' already exists" >&2
    exit 1
fi
mkdir -p "$dest"
dest="$(realpath "$dest")"

# All git invocations run inside the jail described in git-jail.sh, with the
# destination writable (and, for a URL, the network shared).
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/git-jail.sh
source "$here/git-jail.sh"
access=fetch
[ -z "$bundle" ] || access=offline
git_in_jail() { git_jail "$dest" "$access" git "$@"; }

if [ -z "$bundle" ]; then
    git_in_jail init -q
    git_in_jail remote add origin -- "$url"
    # Fetching a bare object id is allowed by GitHub, GitLab and Gitea; hosts that refuse
    # fall back to the full ref set, from which the id is then looked up locally.
    if ! git_in_jail fetch -q --depth 1 --no-tags origin "$commit"; then
        echo "Fetch by object id refused; fetching all refs" >&2
        git_in_jail fetch -q --no-tags origin
    fi
else
    # The header is text up to the first empty line; the pack follows right after it.
    # Nothing in it is used except the object format: refs and HEAD are ignored.
    end="$(LC_ALL=C head -c 1048576 "$bundle" | LC_ALL=C grep -a -b -m 1 -x '' | cut -d: -f1 || true)"
    if ! [[ "$end" =~ ^[0-9]+$ ]]; then
        echo "Error: the snapshot is not a git bundle" >&2
        exit 1
    fi
    offset=$((end + 1))
    header="$(LC_ALL=C head -c "$end" "$bundle" | LC_ALL=C awk '
        NR == 1 { if ($0 == "# v2 git bundle") v3 = 0; else if ($0 == "# v3 git bundle") v3 = 1; else { print "bad"; stop = 1; exit } next }
        /^-/ { print "prerequisite"; stop = 1; exit }
        /^@/ { if (v3 && $0 ~ /^@object-format=(sha1|sha256)$/) { fmt = substr($0, 16); next } print "capability " $0; stop = 1; exit }
        /^[0-9a-f]+ [^[:cntrl:]]+$/ { next }
        { print "bad"; stop = 1; exit }
        END { if (!stop && NR > 0) print "format " (fmt == "" ? "sha1" : fmt) }')"
    case "$header" in
        "format "*) format="${header#format }" ;;
        prerequisite*) echo "Error: the snapshot is incomplete (it has prerequisites)" >&2; exit 1 ;;
        capability*) echo "Error: the snapshot uses an unsupported bundle capability: $(head -1 <<<"${header#capability }")" >&2; exit 1 ;;
        *) echo "Error: the snapshot is not a git bundle" >&2; exit 1 ;;
    esac
    case "${#commit}:$format" in
        40:sha1|64:sha256) ;;
        *) echo "Error: commit $commit doesn't match the snapshot's object format ($format)" >&2; exit 1 ;;
    esac
    git_in_jail init -q --object-format="$format"
    # index-pack --strict checks every object (fsck) and the pack's integrity.
    if ! tail -c +"$((offset + 1))" "$bundle" | git_in_jail index-pack --strict --stdin; then
        echo "Error: the snapshot's objects are invalid" >&2
        exit 1
    fi
    if [ "$(git_in_jail cat-file -t "$commit" 2>/dev/null)" != commit ]; then
        echo "Error: the snapshot does not contain commit $commit" >&2
        exit 2
    fi
    # Size and file count before anything is written out.
    if ! git_in_jail ls-tree -r -l "$commit" | awk -v maxb="$MAX_TREE_BYTES" -v maxf="$MAX_TREE_FILES" '
        { files++; if ($4 ~ /^[0-9]+$/) bytes += $4 }
        END { if (files > maxf || bytes > maxb) { printf "Error: the tree has %d files and %d bytes (limits %d and %d)\n", files, bytes, maxf, maxb > "/dev/stderr"; exit 1 } }'; then
        exit 2
    fi
    if git_in_jail ls-tree -r "$commit" | awk '$2 == "commit" { found = 1 } END { exit !found }'; then
        echo "Error: the repository contains submodule entries; only plain trees are accepted" >&2
        exit 2
    fi
fi
git_in_jail checkout -q --detach "$commit"

actual="$(git_in_jail rev-parse HEAD)"
if [ "$actual" != "$commit" ]; then
    echo "Error: checked out $actual, expected $commit" >&2
    exit 1
fi

# Tree policy (see header). Submodule entries (gitlinks) are content that is not in the
# repository, so neither the tree digest nor a reviewer of the commit can account for
# it. `find` does not follow symlinks, so a symlink *named* .lake is caught by -name,
# and nothing inside the tree is ever resolved.
if git_in_jail ls-tree -r "$commit" | awk '$2 == "commit" { found = 1 } END { exit !found }'; then
    echo "Error: the repository contains submodule entries; only plain trees are accepted" >&2
    exit 2
fi
if [ -e "$dest/.lake" ] || [ -L "$dest/.lake" ]; then
    echo "Error: the repository contains a top-level .lake entry" >&2
    exit 2
fi
offending="$(find "$dest" -path "$dest/.git" -prune -o \
    \( -name .lake -o -name '*.olean' -o -name '*.ilean' -o -name '*.trace' -o -name '*.hash' \) -print \
    | awk 'NR <= 5')"
if [ -n "$offending" ]; then
    echo "Error: the repository contains Lake build outputs; only sources are accepted:" >&2
    echo "$offending" >&2
    exit 2
fi
if [ -n "$bundle" ]; then
    # Every checked-out file must hold exactly its blob's bytes (and every symlink its
    # blob's target): attributes like `ident` or `eol` would otherwise change what Lean
    # compiles without changing the tree digest.
    # shellcheck disable=SC2016
    if ! git_jail "$dest" read bash -c '
        git ls-tree -r -z "$1" | while IFS= read -r -d "" entry; do
            meta="${entry%%$'"'"'	'"'"'*}"; path="${entry#*$'"'"'	'"'"'}"
            mode="${meta%% *}"; oid="${meta##* }"
            case "$mode" in
                100644|100755) actual="$(git hash-object --no-filters -- "$path")" ;;
                120000) actual="$(printf %s "$(readlink -- "$path")" | git hash-object --stdin)" ;;
                *) continue ;;
            esac
            [ "$actual" = "$oid" ] || { echo "Error: $path differs from the commit (attributes such as ident or eol?); remove .gitattributes" >&2; exit 1; }
        done' _ "$commit"; then
        exit 2
    fi
fi
if [ "$require_toml" = 1 ]; then
    if [ -e "$dest/lakefile.lean" ] || [ -L "$dest/lakefile.lean" ]; then
        echo "Error: lakefile.lean is not accepted here; the package must be configured by lakefile.toml" >&2
        exit 2
    fi
    if [ ! -f "$dest/lakefile.toml" ] || [ -L "$dest/lakefile.toml" ]; then
        echo "Error: lakefile.toml is missing or not a regular file" >&2
        exit 2
    fi
fi
mkdir "$dest/.lake"

echo "Checked out ${url:-$bundle} @ $commit into $dest"
