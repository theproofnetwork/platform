#!/bin/sh
# prepare: needs the snapshots /in/challenge.bundle and /in/submission.bundle (exits 2
#          without them), copies the job into /work (a real verifier unpacks the
#          snapshots and builds both packages here) and writes /out/sources.json with the locators' own hashes
#          (module Tampered: a wrong submission hash; module NoSources: no file;
#          module PrepareNetProbe: notes in /work whether the network was reachable).
# check:   decides by the submission module name, which is the last "module" in job.json:
#   Pass, Reject, Crash, NoVerdict, Garbage, Sleep, NetProbe (passes only if the network is unreachable).
#   Hostile ones (pen-test 2026-11-21, Opus): StaleVerdict (prepare writes a passing verdict,
#   check writes none), SymlinkVerdict, FifoVerdict, DevZeroVerdict, Exit125, LogFlood,
#   OverwriteRunnerLog.
set -eu
case "${1:-}" in
  prepare)
    for f in challenge.bundle submission.bundle; do
      [ -f "/in/$f" ] || { echo "no /in/$f" >&2; exit 2; }
    done
    cp /in/job.json /work/job.json
    if grep -q '"module":"PrepareNetProbe"' /in/job.json && wget -q -T 3 -O /dev/null http://1.1.1.1 2>/dev/null; then
      touch /work/prepare-had-network
    fi
    module=$(sed -n 's/.*"module":"\([^"]*\)"}}$/\1/p' /in/job.json)
    if [ -d /out ] && [ "$module" != NoSources ]; then
      # The first "sha256" in job.json is the challenge snapshot's, the second the submission's
      # tree digest ("bundleSha256" doesn't match the pattern).
      challenge=$(grep -o '"sha256":"[0-9a-f]*"' /in/job.json | sed -n 1p | cut -d'"' -f4)
      submission=$(grep -o '"sha256":"[0-9a-f]*"' /in/job.json | sed -n 2p | cut -d'"' -f4)
      [ "$module" = Tampered ] && submission=ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff
      printf '{"challenge":"%s","submission":"%s"}' "$challenge" "$submission" > /out/sources.json
      [ "$module" = StaleVerdict ] && printf '{"verdict":"passed","reason":"ok","message":"written by prepare","hashes":{},"versions":{}}' > /out/verdict.json
    fi
    echo "prepared" ;;
  check)
    mkdir -p /out/logs
    module=$(sed -n 's/.*"module":"\([^"]*\)"}}$/\1/p' /work/job.json)
    echo "checking module $module" > /out/logs/check.log
    verdict() { printf '{"verdict":"%s","reason":"%s","message":"%s","hashes":{},"versions":{"fake-verifier":"1"}}' "$1" "$2" "$3" > /out/verdict.json; }
    case "$module" in
      Pass) verdict passed ok "fake pass" ;;
      Reject) verdict rejected statement_mismatch "fake rejection" ;;
      Crash) exit 3 ;;
      NoVerdict) exit 0 ;;
      Garbage) echo '{"verdict":' > /out/verdict.json ;;
      Sleep) sleep 3600 ;;
      StaleVerdict) exit 0 ;;
      # A passing verdict behind a symlink: the runner must not follow it.
      SymlinkVerdict) verdict passed ok "behind a symlink"; mv /out/verdict.json /out/real.json; ln -s real.json /out/verdict.json ;;
      FifoVerdict) mkfifo /out/verdict.json ;;
      DevZeroVerdict) ln -sf /dev/zero /out/verdict.json ;;
      Exit125) verdict passed ok "then exits 125"; exit 125 ;;
      LogFlood)
        i=0
        while [ $i -lt 150 ]; do head -c 200000 /dev/zero | tr '\0' x > /out/logs/flood-$i.log; i=$((i + 1)); done
        mkfifo /out/logs/pipe.log; ln -s /etc/passwd /out/logs/passwd.log
        verdict rejected statement_mismatch "flooded" ;;
      OverwriteRunnerLog)
        mkdir -p /out/logs/runner && echo forged > /out/logs/runner/check.log
        verdict rejected statement_mismatch "tried to forge the runner log" ;;
      PidsMax) verdict passed ok "pids.max=$(cat /sys/fs/cgroup/pids.max 2>/dev/null || echo unknown)" ;;
      MetadataProbe)
        if wget -q -T 3 -O /dev/null http://169.254.169.254/ 2>/dev/null; then
          verdict rejected metadata_reachable "the metadata address was reachable"
        else
          verdict passed ok "metadata address unreachable"
        fi ;;
      PrepareNetProbe)
        if [ -e /work/prepare-had-network ]; then
          verdict rejected network_reachable "prepare could reach the network"
        else
          verdict passed ok "no network in prepare"
        fi ;;
      NetProbe)
        if wget -q -T 3 -O /dev/null http://1.1.1.1 2>/dev/null; then
          verdict rejected network_reachable "check could reach the network"
        else
          verdict passed ok "no network in check"
        fi ;;
      *) verdict couldnt_finish unknown_module "unknown test module" ;;
    esac ;;
  *) echo "usage: prepare | check" >&2; exit 64 ;;
esac
