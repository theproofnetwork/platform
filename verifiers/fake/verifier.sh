#!/bin/sh
# prepare: copies the job into /work (a real verifier fetches the sources here) and, if
#          /out is mounted, writes /out/sources.json with the locators' own hashes
#          (module Tampered: a wrong submission hash; module NoSources: no file).
# check:   decides by the submission module name, which is the last "module" in job.json:
#   Pass, Reject, Crash, NoVerdict, Garbage, Sleep, NetProbe (passes only if the network is unreachable).
set -eu
case "${1:-}" in
  prepare)
    cp /in/job.json /work/job.json
    module=$(sed -n 's/.*"module":"\([^"]*\)"}}$/\1/p' /in/job.json)
    if [ -d /out ] && [ "$module" != NoSources ]; then
      # The first sha256 in job.json is the challenge's, the second the submission's.
      challenge=$(grep -o '"sha256":"[0-9a-f]*"' /in/job.json | sed -n 1p | cut -d'"' -f4)
      submission=$(grep -o '"sha256":"[0-9a-f]*"' /in/job.json | sed -n 2p | cut -d'"' -f4)
      [ "$module" = Tampered ] && submission=ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff
      printf '{"challenge":"%s","submission":"%s"}' "$challenge" "$submission" > /out/sources.json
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
      PidsMax) verdict passed ok "pids.max=$(cat /sys/fs/cgroup/pids.max 2>/dev/null || echo unknown)" ;;
      MetadataProbe)
        if wget -q -T 3 -O /dev/null http://169.254.169.254/ 2>/dev/null; then
          verdict rejected metadata_reachable "the metadata address was reachable"
        else
          verdict passed ok "metadata address unreachable"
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
