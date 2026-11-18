#!/usr/bin/env bash
# Runs the client's end-to-end test against a scripted domod on a real Unix socket.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
sock="$root/.live.sock"
bun "$root/daemon/test/serve-scripted.ts" "$sock" > "$root/.live.log" 2>&1 &
pid=$!
trap 'kill $pid 2>/dev/null; rm -f "$sock" "$root/.live.log"' EXIT
for _ in $(seq 50); do [ -S "$sock" ] && break; sleep 0.1; done
home="$(sed -n 's/^home //p' "$root/.live.log")"
cd "$root/client" && DOMO_LIVE_SOCK="$sock" DOMO_LIVE_HOME="$home" cargo test --test live_domod -- --nocapture --test-threads 1
