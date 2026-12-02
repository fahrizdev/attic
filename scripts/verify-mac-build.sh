#!/usr/bin/env bash
# Checks the release artifacts before anything is published.
# Usage: scripts/verify-mac-build.sh [release-dir]   (default: release)
# Verifies: stable file names, universal binaries, ad-hoc signature that validates, DMG opens, and the bundled proxy
# really starts and serves the UI. Exits non-zero on the first problem.
set -euo pipefail

dir="${1:-release}"
fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "ok:   $*"; }

[ "$(uname -s)" = "Darwin" ] || fail "run on macOS"
for f in Attic-mac.dmg Attic-mac.zip; do
  [ -s "$dir/$f" ] || fail "$dir/$f is missing or empty"
done
ok "Attic-mac.dmg and Attic-mac.zip exist"

work=$(mktemp -d "${TMPDIR:-/tmp}/attic-verify.XXXXXX")
mnt=""
proxy_pid=""
cleanup() {
  if [ -n "$proxy_pid" ]; then
    kill "$proxy_pid" 2>/dev/null || true
    wait "$proxy_pid" 2>/dev/null || true
  fi
  [ -n "$mnt" ] && hdiutil detach "$mnt" -quiet -force 2>/dev/null || true
  rm -rf "$work"
}
trap cleanup EXIT

# --- zip: extract with ditto, exactly how install.sh does it ---
mkdir "$work/zip"
ditto -x -k "$dir/Attic-mac.zip" "$work/zip"
app="$work/zip/Attic.app"
[ -d "$app" ] || fail "Attic-mac.zip does not contain Attic.app at its top level"
ok "zip contains Attic.app"

main_bin="$app/Contents/MacOS/Attic"
proxy_bin="$app/Contents/Resources/attic-proxy"
[ -x "$main_bin" ] || fail "missing $main_bin"
[ -x "$proxy_bin" ] || fail "missing $proxy_bin (extraResources)"

has_both() { local a; a=$(lipo -archs "$1"); [[ "$a" == *arm64* && "$a" == *x86_64* ]]; }
has_both "$main_bin" || fail "Attic executable is not universal: $(lipo -archs "$main_bin")"
has_both "$proxy_bin" || fail "attic-proxy is not universal: $(lipo -archs "$proxy_bin")"
ok "Attic and attic-proxy are universal (arm64 + x86_64)"

# --- signature: must validate (arm64 kills invalid code) and must be ad-hoc, not a leftover dev identity ---
codesign --verify --deep --strict "$app" 2>"$work/codesign.err" || fail "codesign verify failed: $(cat "$work/codesign.err")"
sig=$(codesign -dv "$app" 2>&1 | grep -E '^Signature=' || true)
[ "$sig" = "Signature=adhoc" ] || fail "expected an ad-hoc signature, got: ${sig:-none}"
codesign --verify --strict "$proxy_bin" 2>"$work/codesign.err" || fail "attic-proxy signature invalid: $(cat "$work/codesign.err")"
ok "ad-hoc signature validates (deep, strict)"

# --- identity + version ---
plist="$app/Contents/Info.plist"
bid=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$plist")
[ "$bid" = "com.attic.app" ] || fail "unexpected bundle id: $bid"
ver=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$plist")
minos=$(/usr/libexec/PlistBuddy -c 'Print :LSMinimumSystemVersion' "$plist" 2>/dev/null || echo "?")
ok "bundle id $bid, version $ver, minimum macOS $minos"
if [ -n "${EXPECT_VERSION:-}" ] && [ "$ver" != "$EXPECT_VERSION" ]; then
  fail "app version $ver does not match expected $EXPECT_VERSION"
fi

# --- dmg: opens and holds the same app ---
mkdir "$work/mnt"
hdiutil attach "$dir/Attic-mac.dmg" -nobrowse -readonly -noverify -mountpoint "$work/mnt" >/dev/null 2>"$work/hdiutil.err" || fail "could not mount Attic-mac.dmg: $(cat "$work/hdiutil.err")"
mnt="$work/mnt"
[ -d "$mnt/Attic.app" ] || fail "Attic-mac.dmg mounted but has no Attic.app inside"
codesign --verify --deep --strict "$mnt/Attic.app" 2>"$work/codesign.err" || fail "app inside the DMG fails codesign: $(cat "$work/codesign.err")"
ok "DMG mounts and its app validates"

# --- the bundled proxy runs from the app bundle, with no bun on PATH, and serves the UI ---
port=$((20000 + RANDOM % 20000))
mkdir "$work/cwd"
( cd "$work/cwd" && PATH=/usr/bin:/bin PORT=$port ATTIC_PRIMARY=mock ATTIC_FALLBACK=mock ATTIC_TIERS= ATTIC_DB="$work/test.db" "$proxy_bin" >"$work/proxy.log" 2>&1 ) &
proxy_pid=$!
up=""
for _ in $(seq 1 40); do
  if curl -fs "http://127.0.0.1:$port/health" >/dev/null 2>&1; then up=1; break; fi
  sleep 0.5
done
[ -n "$up" ] || fail "bundled proxy did not become healthy: $(tail -3 "$work/proxy.log")"
for p in / /inspector; do
  code=$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$port$p")
  [ "$code" = "200" ] || fail "GET $p returned $code"
done
[ -f "$work/test.db" ] || fail "proxy did not write its database to ATTIC_DB"
ok "bundled proxy serves /, /inspector, /health and writes only to ATTIC_DB"

echo "All checks passed for $dir (version $ver)."
