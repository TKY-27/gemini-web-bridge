#!/bin/sh
set -eu

REPO=$(CDPATH='' cd -- "$(dirname -- "$0")/../.." && pwd)
PIN=v0.2.4
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

echo "Cloning Gemini-Web2API $PIN"
git clone -q --depth 1 --branch "$PIN" https://github.com/Mag1cFall/Gemini-Web2API "$WORK/src"

echo "Applying integrations/backend/task-thinking.patch"
git -C "$WORK/src" apply "$REPO/integrations/backend/task-thinking.patch"

echo "Building the admin web UI"
( cd "$WORK/src/web" && pnpm --silent install --frozen-lockfile && pnpm --silent run build )

echo "Building the binary"
( cd "$WORK/src" && CGO_ENABLED=0 go build -tags nomsgpack -trimpath \
    -ldflags="-s -w -X github.com/Mag1cFall/Gemini-Web2API/internal/app.version=$PIN-taskthinking" \
    -o "$REPO/bin/gemini-web2api" ./cmd/gemini-web2api )

echo "Done: $REPO/bin/gemini-web2api"
