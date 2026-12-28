#!/bin/sh
set -eu

REPO=$(CDPATH='' cd -- "$(dirname -- "$0")/../.." && pwd)
PIN=v0.2.4
REV=6d24335cb1a4a56612179e9b01f2b73425b8b1e0
if [ "${PREBUILT:-0}" = 1 ]; then
  exec node "$REPO/integrations/backend/prebuilt.mjs"
fi
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

echo "Cloning Gemini-Web2API $PIN"
git clone -q --depth 1 --branch "$PIN" https://github.com/Mag1cFall/Gemini-Web2API "$WORK/src"

if [ "$(git -C "$WORK/src" rev-parse HEAD)" != "$REV" ]; then
  echo "Unexpected commit for $PIN. Check the upstream tag." >&2
  exit 1
fi

echo "Applying integrations/backend/task-thinking.patch"
git -C "$WORK/src" apply "$REPO/integrations/backend/task-thinking.patch"

if [ "${CI:-}" = true ]; then
  ( cd "$WORK/src" && go test -tags nomsgpack ./internal/adapter )
fi

echo "Building the admin web UI"
( cd "$WORK/src/web" && pnpm --silent install --frozen-lockfile && pnpm --silent run build )

PATCH_ID=$(node -p "require('node:crypto').hash('sha256', require('node:fs').readFileSync(process.argv[1])).slice(0, 12)" "$REPO/integrations/backend/task-thinking.patch")
echo "Building the binary"
( cd "$WORK/src" && CGO_ENABLED=0 go build -tags nomsgpack -trimpath \
    -ldflags="-s -w -X github.com/Mag1cFall/Gemini-Web2API/internal/app.version=$PIN-taskthinking.$PATCH_ID" \
    -o "$REPO/bin/gemini-web2api" ./cmd/gemini-web2api )

echo "Done: $REPO/bin/gemini-web2api"
