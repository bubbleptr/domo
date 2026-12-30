#!/usr/bin/env bash
# Install the local NSH build, preserving whether the desktop app was running.
# No daemon or launchd operation is part of installation.
set -euo pipefail
if [[ "$(uname -s)" != Darwin ]]; then
  echo "Installing Domo.app requires macOS 14 or later." >&2
  exit 1
fi
root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"
bundle="$root/desktop/.nsh/package/Domo.app"
target="$HOME/Applications/Domo.app"
mkdir -p "$HOME/Applications"
# Serialize the build as well as the swap. Installations from one checkout
# would otherwise both write to the same .nsh/package directory.
lock="$HOME/Applications/.domo-install.lock"
if ! mkdir "$lock"; then
  echo "Cannot acquire the Domo installation lock at $lock." >&2
  exit 1
fi
trap 'rmdir "$lock"' EXIT
if [[ -L "$target" || ( -e "$target" && ! -d "$target" ) ]]; then
  echo "Refusing to replace an unexpected install target." >&2
  exit 1
fi
if [[ -d "$target" && "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$target/Contents/Info.plist")" != dev.domo.app ]]; then
  echo "A different application is installed at $target." >&2
  exit 1
fi

bun run desktop:package
# Stage on the same volume, verify all nested signatures, and only then quit
# the installed copy. Keep the previous bundle if the new one cannot open.
stage="$(mktemp -d "$HOME/Applications/.domo-install.XXXXXXXX")"
/usr/bin/ditto "$bundle" "$stage/Domo.app"
test -x "$stage/Domo.app/Contents/Resources/nsh/assets/bridge/bin/domo-app-bridge"
/usr/bin/codesign --verify --deep --strict "$stage/Domo.app"
running="$(/usr/bin/osascript -l JavaScript - "$target" <<'JXA'
ObjC.import("AppKit")
function run(argv) {
  const installed = () => $.NSWorkspace.sharedWorkspace.runningApplications.js.filter(app =>
    ObjC.unwrap(app.bundleIdentifier) === "dev.domo.app" &&
    ObjC.unwrap(app.bundleURL.path) === argv[0])
  const apps = installed()
  if (!apps.length) return "no"
  for (const app of apps) app.terminate
  for (let i = 0; i < 100 && installed().length; ++i) delay(0.1)
  if (installed().length) throw Error("Domo is still open. Close it and retry.")
  return "yes"
}
JXA
)"
if [[ -d "$target" ]]; then mv "$target" "$stage/previous.app"; fi
if ! mv "$stage/Domo.app" "$target" || { [[ "$running" == yes ]] && ! /usr/bin/open "$target"; }; then
  if [[ -d "$target" ]]; then mv "$target" "$stage/failed.app"; fi
  if [[ -d "$stage/previous.app" ]]; then
    mv "$stage/previous.app" "$target"
    if [[ "$running" == yes ]]; then /usr/bin/open "$target"; fi
  fi
  echo "Domo installation failed. Inspect $stage." >&2
  exit 1
fi
if [[ -d "$stage/previous.app" ]]; then
  mv "$stage/previous.app" "$HOME/.Trash/Domo-previous-$(basename "$stage").app" || echo "Previous version kept in $stage"
fi
rmdir "$stage" 2>/dev/null || true
echo "Installed $target"
