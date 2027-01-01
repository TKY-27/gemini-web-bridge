#!/bin/sh
# keepalive.sh [BASE_URL] [CDP_ADDRESS]
# Re-imports configured accounts from a signed-in Chrome CDP session when no
# backend account is available. The third AUTH_DIR argument is accepted for
# compatibility; the running backend's auth directory is updated in place.
set -eu

HERE=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
ROOT=$(CDPATH='' cd -- "$HERE/../.." && pwd)
BASE=${1:-}
CDP=${2:-127.0.0.1:9222}

if [ -n "$BASE" ]; then
  BASE=${BASE%/}
  case "$BASE" in
    */v1) ;;
    *) BASE="$BASE/v1" ;;
  esac
  GEMINI_WEB_BASE_URL=$BASE
  export GEMINI_WEB_BASE_URL
fi

exec node "$ROOT/integrations/gemini-web.mjs" auth keepalive --cdp "$CDP"
