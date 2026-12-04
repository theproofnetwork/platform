#!/bin/sh
# Runs the relay and, for every address in BOARD_STREAM_FROM (commas or spaces), a
# "strfry stream <address> --dir down" that copies that relay's new notes into this one.
# A relay of relays is exactly this: each relay copies from the one above it, and the
# notes keep flowing down the chain. Copies are judged by the write policy as source
# "Stream": the same rules about who wrote them and what they are, but not the clock
# or the rate limits (src/policy.ts). Nothing is sent upstream (--dir down).
#
# A stream that ends (the other relay restarted) is started again after five seconds.
# Without BOARD_STREAM_FROM this is just the relay.
set -u
CONF="${STRFRY_CONFIG:-/etc/strfry.conf}"

strfry --config="$CONF" relay &
RELAY=$!

stop() {
  kill "$RELAY" 2>/dev/null
  kill $(jobs -p) 2>/dev/null
  exit 0
}
trap stop TERM INT

for url in $(echo "${BOARD_STREAM_FROM:-}" | tr ',' ' '); do
  (
    while true; do
      strfry --config="$CONF" stream "$url" --dir down
      echo "stream from $url ended; trying again in 5 seconds" >&2
      sleep 5
    done
  ) &
done

wait "$RELAY"
