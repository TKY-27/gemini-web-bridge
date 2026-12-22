#!/bin/sh
set -eu

HERE=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
ROOT="$HERE/.."
HOME_DIR="$HOME/.gemini-web2api"
LISTEN=127.0.0.1:18007
LABEL=com.gemini-web.backend
case "$#:${1:-}" in
  0:|1:--clients|1:--connect) ;;
  *) echo "Usage: $0 [--clients|--connect]" >&2; exit 2 ;;
esac

say() { printf '%s\n' "$*"; }

require() {
  command -v "$1" >/dev/null 2>&1 || {
    say "Missing $1. $2" >&2
    exit 1
  }
}

install_hermes() (
  require bash "Install Bash to run the Hermes installer."
  require curl "Install curl to download the Hermes installer."
  revision=a6a705983d77be85fa50121eb5f7768f4f6c321d
  script=$(mktemp)
  trap 'rm -f "$script"' EXIT
  curl -qfsSL --proto '=https' "https://raw.githubusercontent.com/NousResearch/hermes-agent/$revision/scripts/install.sh" -o "$script"
  node -e '
    const hash = require("node:crypto").hash("sha256", require("node:fs").readFileSync(process.argv[1]))
    if (hash !== "4ce214a9ab9b862c1c950f2fa7fc5cb7d8da4e62fae82e3f775e82ce8ed0265c") {
      console.error("Hermes installer checksum mismatch. Stopping before execution.")
      process.exit(1)
    }
  ' "$script"
  bash "$script" --commit "$revision" --non-interactive --skip-browser --skip-computer-use --no-gateway-service
)

choose_client() {
  say "No supported client found on PATH. Choose one to install:"
  say "  1) Pi (recommended, npm global)"
  say "  2) DeepSeek Harness (npm global, Node.js 24.9+)"
  say "  3) Hermes (official installer, includes dependencies and shell PATH setup)"
  say "  q) Cancel"
  while true; do
    printf 'Install [1/2/3/q]: '
    IFS= read -r choice || exit 1
    case "$choice" in
      1) client=pi; package=@earendil-works/pi-coding-agent@1.10.0 ;;
      2) client=dsh; package=@deepseek-ai/dsh@0.2.2-rc.5 ;;
      3) client=hermes ;;
      q|Q|'') say "Cancelled."; exit 0 ;;
      *) continue ;;
    esac
    break
  done
  if [ "$client" = hermes ]; then
    install_hermes
    PATH="$HOME/.local/bin:$PATH"
  else
    require npm "Install npm with Node.js."
    npm install --global --ignore-scripts --engine-strict "$package"
  fi
  require "$client" "Check your PATH, then run make install again."
}

has_systemd() {
  command -v systemctl >/dev/null && systemctl --user show-environment >/dev/null 2>&1
}

start_unit() {
  systemctl --user daemon-reload
  systemctl --user enable "$1.service"
  systemctl --user restart "$1.service"
}

prepare_backend_binary() {
  if [ -x "$HOME_DIR/bin/gemini-web2api" ]; then return 0; fi
  if [ "${PREBUILT:-0}" = 1 ]; then
    "$HERE/backend/build.sh"
  elif [ ! -x "$ROOT/bin/gemini-web2api" ]; then
    require git "Install Git to build the optional backend."
    require go "Install Go 1.27 or newer to build the optional backend."
    require pnpm "Install pnpm to build the optional backend."
    "$HERE/backend/build.sh"
  fi
  mkdir -p "$HOME_DIR/bin"
  cp "$ROOT/bin/gemini-web2api" "$HOME_DIR/bin/gemini-web2api"
}

install_backend_service() {
  if [ "$(uname -s)" = Darwin ]; then
    mkdir -p "$HOME/Library/LaunchAgents"
    cat > "$1" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>$LABEL</string>
	<key>ProgramArguments</key>
	<array>
		<string>$HOME_DIR/bin/gemini-web2api</string>
		<string>--listen</string>
		<string>$LISTEN</string>
		<string>--auth</string>
		<string>$HOME_DIR/auth</string>
	</array>
	<key>WorkingDirectory</key>
	<string>$HOME_DIR</string>
	<key>EnvironmentVariables</key>
	<dict>
		<key>GEMINI_CONTINUE_SESSION</key>
		<string>true</string>
	</dict>
	<key>RunAtLoad</key>
	<true/>
	<key>KeepAlive</key>
	<true/>
	<key>StandardOutPath</key>
	<string>$HOME_DIR/launchd.out.log</string>
	<key>StandardErrorPath</key>
	<string>$HOME_DIR/launchd.err.log</string>
</dict>
</plist>
EOF
    launchctl load -w "$1"
    say "launchd service $LABEL installed (auto-start at login, restarts on crash)"
  elif has_systemd; then
    mkdir -p "$units"
    cat > "$1" <<EOF_UNIT
[Unit]
Description=Gemini Web backend
[Service]
WorkingDirectory=%h/.gemini-web2api
ExecStart="%h/.gemini-web2api/bin/gemini-web2api" --listen $LISTEN --auth "%h/.gemini-web2api/auth"
Environment=GEMINI_CONTINUE_SESSION=true
Restart=on-failure
[Install]
WantedBy=default.target
EOF_UNIT
    start_unit "$LABEL"
  else
    say "No user service manager. Run the backend in another terminal, then retry make install:" >&2
    say "  cd ~/.gemini-web2api && GEMINI_CONTINUE_SESSION=true ./bin/gemini-web2api --listen $LISTEN --auth ./auth" >&2
    exit 1
  fi
}

ensure_backend() {
  # A custom or previously configured endpoint belongs to the user.
  [ -z "${GEMINI_WEB_BASE_URL:-}" ] && [ ! -f "$HOME/.gemini-web-bridge/config.json" ] || return 0
  require curl "Install curl to check the local backend."
  if curl --noproxy '*' -s -m 3 "http://$LISTEN/v1/models" >/dev/null; then
    return 0
  else
    # A timeout or protocol error does not mean the port is free.
    [ "$?" -eq 7 ] || { say "Check the existing service at $LISTEN." >&2; exit 1; }
  fi
  if [ "$(uname -s)" = Darwin ]; then
    service="$HOME/Library/LaunchAgents/$LABEL.plist"
  else
    service="$units/$LABEL.service"
  fi
  if [ -e "$service" ] || [ -L "$service" ]; then
    say "Existing backend service at $service is not responding. Start it and retry make install." >&2
    exit 1
  fi
  prepare_backend_binary
  install_backend_service "$service"

  for _ in 1 2 3 4 5 6 7 8; do
    if curl --noproxy '*' -s -m 3 "http://$LISTEN/v1/models" >/dev/null; then return 0; fi
    sleep 1
  done
  say "Backend not responding at $LISTEN. Check the $LABEL user service and retry make install." >&2
  exit 1
}

has_pi_extension() {
  extension=$(cd "$HERE/pi-extension" && pwd -P)
  while read -r path; do
    case "$path" in
      /*/integrations/pi-extension)
        if [ -d "$path" ] && [ "$(cd "$path" && pwd -P)" = "$extension" ]; then return 0; fi
        say "Check the previous Pi extension path in pi list: $path" >&2 ;;
    esac
  done
  return 1
}

install_gateway() {
  dir="$HOME/.gemini-web-bridge"
  cp "$HERE/serve.mjs" "$HERE/catalog.mjs" "$HERE/provider.mjs" "$dir/"
  label=com.gemini-web.bridge
  node_bin=$(command -v node)
  if [ "$(uname -s)" = Darwin ]; then
    plist="$HOME/Library/LaunchAgents/$label.plist"
    mkdir -p "$HOME/Library/LaunchAgents"
    if [ ! -e "$plist" ]; then
      plutil -create xml1 "$plist.tmp"
      plutil -insert Label -string "$label" "$plist.tmp"
      plutil -insert ProgramArguments -array "$plist.tmp"
      plutil -insert ProgramArguments.0 -string "$node_bin" "$plist.tmp"
      plutil -insert ProgramArguments.1 -string "$dir/serve.mjs" "$plist.tmp"
      plutil -insert RunAtLoad -bool true "$plist.tmp"
      plutil -insert KeepAlive -bool true "$plist.tmp"
      plutil -insert StandardErrorPath -string "$dir/bridge.err.log" "$plist.tmp"
      mv "$plist.tmp" "$plist"
    fi
    launchctl unload "$plist" 2>/dev/null || true
    launchctl load -w "$plist"
  elif has_systemd; then
    mkdir -p "$units"
    if [ ! -e "$units/$label.service" ]; then
      cat > "$units/$label.service" <<EOF_UNIT
[Unit]
Description=Gemini Web Bridge
[Service]
ExecStart="$node_bin" "%h/.gemini-web-bridge/serve.mjs"
Restart=on-failure
[Install]
WantedBy=default.target
EOF_UNIT
    fi
    start_unit "$label"
  else
    say "Start the gateway manually: node \"$dir/serve.mjs\""
    return
  fi
  node "$HERE/serve.mjs" --check
}

umask 077
units="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
require node "Install Node.js 24 with npm."
node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 24 ? 0 : 1)' || {
  say 'Install Node.js 24 or newer.' >&2
  exit 1
}
if [ -n "${GEMINI_WEB_API_KEY:-}" ]; then
  say 'Persistent mode requires a keyless local backend. Use the one-shot launcher for a private upstream key.' >&2
  exit 1
fi
if ! command -v pi >/dev/null && ! command -v dsh >/dev/null && ! command -v hermes >/dev/null && ! command -v codex >/dev/null; then
  if [ "$#" -ne 0 ] || [ ! -t 0 ]; then
    say 'Install Pi, DSH, Hermes or Codex first, or run make install in a terminal.' >&2
    exit 1
  fi
  choose_client
fi
[ "$#" = 1 ] || ensure_backend
if [ ! -d "$HERE/installer/node_modules/yaml" ]; then
  require npm "Install npm with Node.js 24."
  npm ci --prefix "$HERE/installer" --ignore-scripts --no-audit --no-fund
fi
mode=${1:-}
set --
if [ "$mode" != --clients ]; then set -- --service; fi
if [ -z "$mode" ]; then set -- "$@" --install; fi
for client in dsh hermes; do
  if command -v "$client" >/dev/null; then set -- "$@" "$client"; fi
done
node "$HERE/installer/configure.mjs" "$@"
if [ "$mode" != --clients ]; then install_gateway; fi
if command -v pi >/dev/null; then
  if ! pi list | has_pi_extension; then
    pi install "$HERE/pi-extension"
  fi
  say 'Pi: /model → Gemini Web'
fi
if command -v dsh >/dev/null; then say 'DSH: dsh web → model picker → Gemini Web'; fi
if command -v hermes >/dev/null; then say 'Hermes: /model → gemini-web'; fi
if command -v codex >/dev/null; then say 'Codex: node integrations/gemini-web.mjs codex-profile --model ID'; fi
say 'Restart your client and select a model in a new chat.'
