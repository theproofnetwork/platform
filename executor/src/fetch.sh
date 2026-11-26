#!/bin/bash
# In the sandbox, with one host to reach: fetch a commit, without its history, into /out/bundle.
# Exits 10 when the repository can't be reached, 11 when it has no such commit.
set -u
url=$1 commit=$2
export HOME=/tmp GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0 GIT_ASKPASS=/bin/false
export GIT_ALLOW_PROTOCOL=https GIT_NO_REPLACE_OBJECTS=1 LC_ALL=C
repo=/out/repo
git init --bare --quiet "$repo" || exit 1
if ! git -C "$repo" -c fetch.fsckObjects=true -c transfer.fsckObjects=true -c gc.auto=0 -c core.hooksPath=/dev/null \
    -c http.followRedirects=initial -c credential.helper= \
    fetch --quiet --depth=1 --no-tags --no-recurse-submodules --no-write-fetch-head "$url" "+$commit:refs/heads/snapshot" 2>/tmp/err; then
  cat /tmp/err
  grep -qiE "not our ref|couldn't find remote ref|remote error: upload-pack|no such commit" /tmp/err && exit 11
  # Only what the other side said is an answer. Anything else may be this machine's network.
  grep -qiE "repository .*not found|could not read Username|authentication failed|returned error: 4(0[0-9]|10)|is this a git repository" /tmp/err && exit 10
  exit 1
fi
[ "$(git -C "$repo" rev-parse --verify --quiet 'refs/heads/snapshot^{commit}')" = "$commit" ] || exit 11
git -C "$repo" bundle create --quiet /out/bundle refs/heads/snapshot || exit 1
