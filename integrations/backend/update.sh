#!/bin/sh
set -eu
umask 077

dir="$HOME/.gemini-web2api/bin"
active="$dir/gemini-web2api"
previous="$active.previous"
lock="$dir/.update"
label=com.gemini-web.backend
case "$#:${1:-}" in
  0:) source="$(dirname "$0")/../../bin/gemini-web2api" ;;
  1:--rollback) source=$previous ;;
  2:--from) source=$2; shift 2 ;;
  *) echo "Usage: $0 [--rollback | --from BINARY]" >&2; exit 2 ;;
esac

fail() { echo "$*" >&2; exit 1; }

plist=
case "$(uname -s)" in
  Darwin)
    domain="gui/$(id -u)"
    service="$domain/$label"
    plist="$HOME/Library/LaunchAgents/$label.plist"
    program=$(launchctl print "$service" | sed -n 's/^[[:space:]]*program = //p')
    [ "$program" = "$active" ] || fail "No managed $label service."
    running() { launchctl print "$service" | grep -q '^[[:space:]]*state = running$'; }
    # Reload launchd's executable constraints after replacing the signed binary.
    loaded=yes
    restart() {
      if [ "$loaded" = yes ]; then
        launchctl bootout "$domain" "$plist" || return 1
        loaded=no
      fi
      launchctl bootstrap "$domain" "$plist" || return 1
      loaded=yes
    }
    ;;
  Linux)
    service="$label.service"
    systemctl --user show "$service" -p ExecStart --value | grep -Fq "path=$active ;" || fail "No managed $label service."
    running() { systemctl --user is-active --quiet "$service"; }
    restart() { systemctl --user restart "$service"; }
    ;;
  *) fail "Only launchd and systemd user services are supported." ;;
esac

healthy() {
  running || return 1
  curl -qfs --noproxy '*' -m 3 http://127.0.0.1:18007/v1/models |
    node -e '
      const body = require("node:fs").readFileSync(0, "utf8")
      try { if (Array.isArray(JSON.parse(body).data)) process.exit(0) } catch {}
      process.exit(1)
    '
}

account_counts() {
  # /readyz excludes the guest session from its account counts.
  curl -qs --noproxy '*' -m 3 -w '\n%{http_code}' http://127.0.0.1:18007/readyz |
    node -e '
      const response = require("node:fs").readFileSync(0, "utf8").trimEnd()
      const split = response.lastIndexOf("\n")
      const status = response.slice(split + 1)
      if (status === "404") { console.log("unsupported"); process.exit(0) }
      if (status !== "200" && status !== "503") process.exit(1)
      try {
        const { accounts, available, active_requests = 0 } = JSON.parse(response.slice(0, split))
        if (!Number.isSafeInteger(active_requests) || active_requests < 0) process.exit(1)
        if (process.argv[1] === "before" && active_requests) { console.log("busy"); process.exit(0) }
        if (![accounts, available].every(n => Number.isSafeInteger(n) && n >= 0) || available > accounts) process.exit(1)
        console.log(accounts + ":" + available)
      } catch { process.exit(1) }
    ' "${1:-}"
}

start() {
  minimum=${1:-0:0}
  restart || return 1
  for _ in 1 2 3 4 5 6 7 8; do
    if healthy; then
      case "$minimum" in 0:0|unsupported) return 0 ;; esac
      if current=$(account_counts) && [ "$current" != unsupported ]; then
        if [ "${current%:*}" -ge "${minimum%:*}" ] && [ "${current#*:}" -ge "${minimum#*:}" ]; then
          return 0
        fi
      fi
    fi
    sleep 1
  done
  return 1
}

cleanup() {
  trap '' HUP INT TERM
  if [ -f "$lock/original" ] && [ ! -e "$lock/next" ]; then
    echo "Update failed. Restoring the previous binary." >&2
    mv -f "$lock/original" "$active" || fail "Recover the original from $lock/original."
    start || echo "Binary restored but service is unavailable. Check $label." >&2
  fi
  rm -f "$lock/next" "$lock/original" "$lock/switching"
  rmdir "$lock"
}

[ ! -L "$HOME/.gemini-web2api" ] && [ ! -L "$dir" ] || fail "Refusing symlinked backend directory."
mkdir "$lock" || fail "Check the existing installation and update lock at $lock."
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
for file in "$active" "$source"; do
  [ -f "$file" ] && [ -x "$file" ] && [ ! -L "$file" ] || fail "Expected a regular executable at $file."
done
[ ! -L "$previous" ] && [ ! -d "$previous" ] || fail "Invalid rollback path: $previous."
command -v node >/dev/null || fail "Node.js is required."
command -v curl >/dev/null || fail "curl is required."
cp "$source" "$lock/next"
version=$("$lock/next" version)
case "$version" in
  "Gemini-Web2API "*) echo "$version" ;;
  *) fail "Unexpected backend version." ;;
esac
if cmp -s "$active" "$lock/next"; then
  echo "Backend already matches. No restart needed."
  exit 0
fi
echo "$$" > "$lock/switching"
bridge="$HOME/.gemini-web-bridge"
if [ -d "$bridge/.update" ]; then
  # The parent already checked activity. Rollback must also work with the gateway down.
  [ "$(cat "$bridge/.update/switching" 2>/dev/null)" = "$PPID" ] || fail "Another bridge update is in progress."
elif [ -f "$bridge/config.json" ]; then
  node "$(dirname "$0")/../idle.mjs" "$@"
fi
before=0:0
if [ "$#" -eq 0 ]; then
  healthy || fail "Existing backend is not responding. Check $label."
  if ! before=$(account_counts before); then
    sleep 1
    before=$(account_counts before) || fail "Cannot verify registered accounts before updating. Check /readyz."
  fi
  [ "$before" != busy ] || fail "Backend busy. Finish active requests before updating."
  if [ "$before" = unsupported ]; then echo "Existing backend has no /readyz endpoint. Cannot compare account counts." >&2; fi
elif [ "$(account_counts before || true)" = busy ]; then
  fail "Backend busy. Finish active requests before rollback."
fi

if [ -n "$plist" ]; then
  [ -f "$plist" ] && [ ! -L "$plist" ] &&
    [ "$(launchctl print "$service" | sed -n 's/^[[:space:]]*path = //p')" = "$plist" ] &&
    [ "$(plutil -extract Label raw -o - "$plist")" = "$label" ] &&
    [ "$(plutil -extract ProgramArguments.0 raw -o - "$plist")" = "$active" ] ||
    fail "Check the managed service definition at $plist."
fi

# Keep both renames on the service filesystem so a failed restart can be reversed.
ln "$active" "$lock/original"
mv -f "$lock/next" "$active"
start "$before" || fail "Backend health or account availability did not recover."
mv -f "$lock/original" "$previous"
echo "Backend ready. Previous binary: $previous"
