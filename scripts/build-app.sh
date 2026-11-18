#!/usr/bin/env bash
# Builds the client in release and installs it as ~/Applications/Domo.app with Rune's scripts/mac-app.
# Where domod lives (DOMO_ROOT, DOMO_BUN) is baked into the binary, so the app starts domod when none is running,
# however it is opened (Finder and the Dock pass no arguments).
# --only-relaunch: a Domo.app that is running is swapped and relaunched; one that isn't stays closed.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
bun="$(command -v bun)"

(cd "$root/client" && DOMO_ROOT="$root" DOMO_BUN="$bun" cargo build --release)

# The Rune checkout cargo resolved for the client, whose scripts/mac-app builds the bundle.
rune_manifest="$(cd "$root/client" && cargo metadata --format-version 1 \
  | python3 -c 'import json, sys; print(next(p["manifest_path"] for p in json.load(sys.stdin)["packages"] if p["name"] == "rune"))')"
rune_root="$(cd "$(dirname "$rune_manifest")/../.." && pwd)"

"$rune_root/scripts/mac-app" --name Domo --id dev.domo.app --exe domo --bin "$root/client/target/release/domo" --only-relaunch
