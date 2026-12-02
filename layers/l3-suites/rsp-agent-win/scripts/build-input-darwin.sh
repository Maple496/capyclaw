#!/usr/bin/env bash
# Build the macOS input helper (RspInputHost.darwin) from input-helper-darwin.swift.
# Run ON the Mac that will be controlled:
#   bash scripts/build-input-darwin.sh
# Requires: Xcode Command Line Tools (xcode-select --install) for swiftc.
# After building, grant the DSH host process Accessibility permission:
#   System Settings → Privacy & Security → Accessibility
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC="$HERE/lib/input-helper-darwin.swift"
OUT="${1:-$HERE/lib/RspInputHost.darwin}"

if ! command -v swiftc >/dev/null 2>&1; then
  echo "swiftc not found. Install Xcode Command Line Tools: xcode-select --install" >&2
  exit 1
fi

swiftc -O "$SRC" -o "$OUT" \
  -framework AppKit -framework ApplicationServices -framework IOKit

echo "built: $OUT"
# Smoke-test the protocol handshake (hello line) without injecting anything.
HELLO="$(printf '{"id":1,"cmd":"ping"}\n' | "$OUT" | head -n 1)"
case "$HELLO" in
  '{"kind":"hello"'*) echo "handshake ok: $HELLO" ;;
  *) echo "unexpected first line: $HELLO" >&2; exit 1 ;;
esac
echo "Next: grant Accessibility (input) and Screen Recording (capture) to the DSH host app."
