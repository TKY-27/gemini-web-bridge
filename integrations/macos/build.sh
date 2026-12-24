#!/bin/sh
set -eu
cd "$(dirname "$0")/../.."
contents="${1:-build}/Gemini Web Bridge.app/Contents"
mkdir -p "$contents/MacOS"
swiftc -swift-version 6 -O integrations/macos/*.swift -o "$contents/MacOS/BridgeMenu"
cp integrations/macos/Info.plist "$contents/"
codesign --force --sign - --timestamp=none "${contents%/Contents}"
printf 'Built %s\n' "${contents%/Contents}"
