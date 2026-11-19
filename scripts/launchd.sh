#!/usr/bin/env bash
# Keeps domod running as a macOS LaunchAgent: started at login, restarted if it exits.
#
#   scripts/launchd.sh install [--dry-run]   write the plist and start it (--dry-run prints and lints it only)
#   scripts/launchd.sh save-keys             copy the API keys config.json names from this shell into ~/.domo/env (0600)
#   scripts/launchd.sh status | restart | uninstall
#
# launchd does not run your shell profile, so keys come from ~/.domo/env (see save-keys); logs go to ~/.domo/domod.log.
set -euo pipefail
label="dev.domo.domod"
root="$(cd "$(dirname "$0")/.." && pwd)"
home="${DOMO_HOME:-$HOME/.domo}"
plist="$HOME/Library/LaunchAgents/$label.plist"
target="gui/$(id -u)/$label"
bun="$(command -v bun)"

xml() { sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g' <<<"$1"; }

render() {
  cat <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$label</string>
  <key>ProgramArguments</key>
  <array>
    <string>$(xml "$bun")</string>
    <string>$(xml "$root/daemon/src/main.ts")</string>
  </array>
  <key>WorkingDirectory</key><string>$(xml "$root")</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>DOMO_HOME</key><string>$(xml "$home")</string>
    <key>PATH</key><string>$(xml "$(dirname "$bun"):/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin")</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>$(xml "$home/domod.log")</string>
  <key>StandardErrorPath</key><string>$(xml "$home/domod.log")</string>
</dict>
</plist>
PLIST
}

# The environment variable names config.json points at (apiKeyEnv, tokenEnv, and Codex's key when it logs in with one).
key_names() {
  DOMO_HOME="$home" "$bun" -e '
    const c = (await import(process.argv[1])).loadConfig();
    const codex = c.codex.auth === "apiKey" ? c.codex.apiKeyEnv : null;
    const names = [...Object.values(c.models).map((m) => m?.apiKeyEnv), c.telegram?.tokenEnv, codex].filter(Boolean);
    console.log([...new Set(names)].join("\n"));' "$root/daemon/src/config.ts"
}

missing_keys() {
  local env="$home/env"
  while read -r name; do
    [ -z "$name" ] && continue
    grep -q "^$name=" "$env" 2>/dev/null || echo "$name"
  done < <(key_names)
}

case "${1:-}" in
  install)
    if [ "${2:-}" = "--dry-run" ]; then
      tmp="$(mktemp)"; render > "$tmp"; cat "$tmp"; plutil -lint "$tmp"; rm -f "$tmp"; exit 0
    fi
    missing="$(missing_keys)"
    if [ -n "$missing" ]; then
      echo "Not in $home/env: $(echo $missing). Run: scripts/launchd.sh save-keys" >&2
      exit 1
    fi
    if [ -S "$home/domo.sock" ] && curl -s --max-time 1 --unix-socket "$home/domo.sock" http://d/state >/dev/null; then
      echo "A domod is already serving $home/domo.sock; stop it first (Ctrl-C where it runs)." >&2
      exit 1
    fi
    mkdir -p "$(dirname "$plist")"
    render > "$plist"
    plutil -lint "$plist" >/dev/null
    launchctl bootout "$target" 2>/dev/null || true
    launchctl bootstrap "gui/$(id -u)" "$plist"
    echo "Installed $plist; logs in $home/domod.log"
    ;;
  save-keys)
    umask 077
    mkdir -p "$home"; touch "$home/env"; chmod 600 "$home/env"
    while read -r name; do
      [ -z "$name" ] && continue
      value="${!name:-}"
      if [ -z "$value" ]; then echo "skipped $name: not set in this shell" >&2; continue; fi
      grep -v "^$name=" "$home/env" > "$home/env.tmp" || true
      printf '%s=%s\n' "$name" "$value" >> "$home/env.tmp"
      mv "$home/env.tmp" "$home/env"; chmod 600 "$home/env"
      echo "saved $name"
    done < <(key_names)
    ;;
  status)
    launchctl print "$target" 2>/dev/null | grep -E "^\s*(state|pid|last exit code) =" || echo "not installed"
    ;;
  restart)
    launchctl kickstart -k "$target"
    ;;
  uninstall)
    launchctl bootout "$target" 2>/dev/null || true
    rm -f "$plist"
    echo "Uninstalled; $home/env is left in place."
    ;;
  *)
    sed -n '2,9p' "$0" | sed 's/^# \{0,1\}//'
    exit 2
    ;;
esac
