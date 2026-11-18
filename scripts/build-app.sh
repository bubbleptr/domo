#!/usr/bin/env bash
# Builds the client in release and installs it as ~/Applications/Domo.app with Rune's scripts/mac-app.
# The app is told where domod lives (--domod-root, --bun), so it starts domod when none is running.
# --only-relaunch: a Domo.app that is running is swapped and relaunched; one that isn't stays closed.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
bun="$(command -v bun)"

(cd "$root/client" && cargo build --release)

# The Rune checkout cargo resolved for the client, whose scripts/mac-app builds the bundle.
rune_manifest="$(cd "$root/client" && cargo metadata --format-version 1 \
  | python3 -c 'import json, sys; print(next(p["manifest_path"] for p in json.load(sys.stdin)["packages"] if p["name"] == "rune"))')"
rune_root="$(cd "$(dirname "$rune_manifest")/../.." && pwd)"

"$rune_root/scripts/mac-app" --name Domo --id dev.domo.app --exe domo --bin "$root/client/target/release/domo" \
  --only-relaunch -- --domod-root "$root" --bun "$bun"
