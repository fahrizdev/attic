#!/usr/bin/env bash
# Builds the proxy sidecar as ONE universal (arm64 + x86_64) Mach-O at dist/attic-proxy.
# electron-builder's universal step skips Mach-O files that are already fat in both app builds, so this is
# what lets a single Attic.app run natively on Apple Silicon and Intel. macOS only (needs lipo).
set -euo pipefail

cd "$(dirname "$0")/.."

[ "$(uname -s)" = "Darwin" ] || { echo "build-proxy-universal: run this on macOS (lipo is required)." >&2; exit 1; }
command -v bun >/dev/null || { echo "build-proxy-universal: bun is not installed (https://bun.sh)." >&2; exit 1; }

out=dist
mkdir -p "$out"
rm -f "$out"/attic-proxy "$out"/attic-proxy-arm64 "$out"/attic-proxy-x64

# --no-compile-autoload-*: a shipped binary must not pick up a stray .env or bunfig.toml from its working dir.
for arch in arm64 x64; do
  bun build --compile \
    --no-compile-autoload-dotenv --no-compile-autoload-bunfig \
    --target="bun-darwin-$arch" src/index.ts --outfile "$out/attic-proxy-$arch"
done

lipo -create "$out/attic-proxy-arm64" "$out/attic-proxy-x64" -output "$out/attic-proxy"
rm -f "$out/attic-proxy-arm64" "$out/attic-proxy-x64"

# lipo invalidates signatures, and arm64 refuses unsigned code. electron-builder re-signs it inside the app,
# this just keeps the standalone file runnable.
codesign --force --sign - "$out/attic-proxy"

archs=$(lipo -archs "$out/attic-proxy")
case "$archs" in
  *arm64*x86_64* | *x86_64*arm64*) echo "ok: $out/attic-proxy is universal ($archs)" ;;
  *) echo "build-proxy-universal: expected arm64 + x86_64, got: $archs" >&2; exit 1 ;;
esac
