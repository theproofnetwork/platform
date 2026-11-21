#!/bin/sh
# prepare: copies the job into /work (a real verifier fetches the sources here).
# check:   decides by the submission module name, which is the last "module" in job.json:
#   Pass, Reject, Crash, NoVerdict, Garbage, Sleep, NetProbe (passes only if the network is unreachable).
set -eu
case "${1:-}" in
  prepare)
    cp /in/job.json /work/job.json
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
