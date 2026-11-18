#!/usr/bin/env bash
# Packs @aoa-dev/kernel, store-sqlite and sdk from an aoa checkout into vendor/aoa, as they would be published.
# Usage: scripts/pack-aoa.sh [path-to-aoa]   (default: ../aoa)
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
aoa="$(cd "${1:-$root/../aoa}" && pwd)"
out="$root/vendor/aoa"
rm -f "$out"/*.tgz
for pkg in kernel store-sqlite sdk; do
  (cd "$aoa/packages/$pkg" && bun pm pack --destination "$out" --quiet >/dev/null)
done
sha="$(git -C "$aoa" rev-parse HEAD)"
branch="$(git -C "$aoa" rev-parse --abbrev-ref HEAD)"
printf 'aoa %s (%s)\n' "$sha" "$branch" > "$out/SOURCE"
ls "$out"
