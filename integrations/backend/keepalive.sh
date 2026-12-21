#!/bin/sh
# keepalive.sh [BASE_URL] [CDP_ADDRESS] [AUTH_DIR]
set -eu

HERE=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
BIN="$HERE/../../bin/gemini-web2api"
BASE=${1:-http://127.0.0.1:18007}
CDP=${2:-127.0.0.1:9222}
AUTH=${3:-$HOME/.gemini-web2api/auth}

[ -x "$BIN" ] || { echo "Backend binary missing; run make backend first." >&2; exit 1; }

usable=$(curl -fsS -m 10 "$BASE/v1/models" 2>/dev/null | \
  python3 -c 'import json,sys; print(sum(1 for m in json.load(sys.stdin).get("data",[]) if (m.get("available_account_count") or 0) > 0))' \
  2>/dev/null || echo -1)

case "$usable" in
  -1) echo "keepalive: model service unreachable at $BASE" >&2; exit 1 ;;
  [1-9]*) exit 0 ;;
esac

echo "keepalive: no usable account at $BASE; re-importing from $CDP"
exec "$BIN" setup --cdp "$CDP" --output "$AUTH"
