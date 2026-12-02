#!/usr/bin/env bash
# Attic installer for macOS (free, unsigned beta).
#
#   curl -fsSL https://raw.githubusercontent.com/fahrizdev/attic/main/install.sh | bash
#
# Downloads the latest Attic-mac.zip from GitHub Releases, installs Attic.app into /Applications, clears the
# download quarantine flag so Gatekeeper doesn't block the unsigned build, and opens it. Your settings and saved keys
# (~/Library/Application Support/Attic and the Keychain) are never touched. Uses sudo only if /Applications isn't
# writable by you.
#
# Optional environment variables:
#   ATTIC_VERSION=v0.1.0       install that release instead of the latest
#   ATTIC_NO_LAUNCH=1          install but don't open the app
#   ATTIC_REPO=owner/repo      download from a different GitHub repo (default: fahrizdev/attic)
#   ATTIC_INSTALL_DIR=/path    install somewhere other than /Applications
#   ATTIC_DOWNLOAD_URL=url     download this exact zip (mirrors, testing); any curl-readable URL, including file://
#
# Everything lives inside main() and runs only on the last line, so a half-downloaded script can't execute.

main() {
  set -euo pipefail

  local repo="${ATTIC_REPO:-fahrizdev/attic}"
  local install_dir="${ATTIC_INSTALL_DIR:-/Applications}"
  local app_name="Attic.app"
  local dest="$install_dir/$app_name"
  local min_macos_major=13   # keep in step with LSMinimumSystemVersion in the built app

  err() { printf '\nerror: %s\n' "$*" >&2; }
  info() { printf '==> %s\n' "$*"; }
  die() { err "$*"; exit 1; }

  # ---- preflight ----
  [ "$(uname -s)" = "Darwin" ] || die "Attic is a Mac app; this installer only runs on macOS."
  local macos
  macos="$(sw_vers -productVersion 2>/dev/null || echo 0)"
  if [ "${macos%%.*}" -lt "$min_macos_major" ] 2>/dev/null; then
    die "Attic needs macOS $min_macos_major or later (this Mac has $macos)."
  fi
  local tool
  for tool in curl ditto xattr codesign open mktemp; do
    command -v "$tool" >/dev/null 2>&1 || die "required tool '$tool' not found. Is this a normal macOS install?"
  done
  [ -d "$install_dir" ] || die "install folder $install_dir doesn't exist."

  # ---- where to download from ----
  local url curl_proto
  if [ -n "${ATTIC_DOWNLOAD_URL:-}" ]; then
    url="$ATTIC_DOWNLOAD_URL"
    curl_proto="all"
  elif [ -n "${ATTIC_VERSION:-}" ]; then
    url="https://github.com/$repo/releases/download/$ATTIC_VERSION/Attic-mac.zip"
    curl_proto="=https"
  else
    url="https://github.com/$repo/releases/latest/download/Attic-mac.zip"
    curl_proto="=https"
  fi

  # Work in a fresh private temp dir; always remove it.
  local work
  work="$(mktemp -d "${TMPDIR:-/tmp}/attic-install.XXXXXX")" || die "couldn't create a temporary folder."
  # Double quotes on purpose: expand $work now. The trap fires after main() returns, when this local is out of scope.
  trap "rm -rf '$work'" EXIT
  mkdir "$work/extract"

  # ---- download ----
  info "Downloading Attic ($url)"
  local http_code
  http_code="$(curl --proto "$curl_proto" --tlsv1.2 -L --retry 3 --retry-delay 2 --connect-timeout 15 \
    -sS -w '%{http_code}' -o "$work/Attic-mac.zip" "$url" 2>"$work/curl.err")" || {
      err "download failed: $(tr -d '\r' <"$work/curl.err" | tail -1)"
      die "check your internet connection and try again. If it keeps failing, download the DMG from the Attic site instead."
    }
  case "$http_code" in
    200|000) ;;   # 000: file:// URLs have no HTTP status
    404) die "no download found at $url
       The release may not be published yet, or ATTIC_VERSION doesn't exist. See https://github.com/$repo/releases" ;;
    403|429) die "GitHub refused the download (HTTP $http_code), usually a temporary rate limit. Wait a few minutes and retry." ;;
    *) die "download failed with HTTP $http_code." ;;
  esac
  [ -s "$work/Attic-mac.zip" ] || die "the download was empty."

  # ---- unpack and sanity-check before touching /Applications ----
  info "Unpacking"
  ditto -x -k "$work/Attic-mac.zip" "$work/extract" 2>"$work/ditto.err" \
    || die "the download isn't a valid zip ($(tail -1 "$work/ditto.err")). Try again."
  local staged_src="$work/extract/$app_name"
  [ -d "$staged_src" ] || die "the zip doesn't contain $app_name. Please report this at https://github.com/$repo/issues"
  local bid
  bid="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$staged_src/Contents/Info.plist" 2>/dev/null || true)"
  [ "$bid" = "com.attic.app" ] || die "the zip doesn't look like Attic (bundle id '${bid:-none}')."
  codesign --verify --deep --strict "$staged_src" 2>"$work/codesign.err" \
    || die "the app failed its integrity check, so the download is damaged ($(tail -1 "$work/codesign.err")). Try again."

  # ---- stop a running copy so we can replace it ----
  if pgrep -x Attic >/dev/null 2>&1; then
    info "Attic is running; asking it to quit"
    osascript -e 'tell application "Attic" to quit' >/dev/null 2>&1 || true
    local i
    for i in 1 2 3 4 5 6 7 8 9 10; do pgrep -x Attic >/dev/null 2>&1 || break; sleep 1; done
    pgrep -x Attic >/dev/null 2>&1 && die "Attic is still running. Quit it (Attic menu > Quit Attic) and run this again."
  fi

  # ---- install: stage next to the destination, then swap, so a failure never leaves you with no app ----
  # Plain commands when we can; sudo only if /Applications isn't ours to write.
  local sudo=""
  if [ ! -w "$install_dir" ] || { [ -e "$dest" ] && [ ! -O "$dest" ]; }; then
    info "$install_dir needs administrator rights; you may be asked for your password"
    sudo="sudo"
    command -v sudo >/dev/null 2>&1 || die "can't write to $install_dir and sudo isn't available."
  fi

  local staged="$install_dir/.Attic.app.new.$$" old="$install_dir/.Attic.app.old.$$"
  info "Installing to $dest"
  $sudo rm -rf "$staged" "$old"
  $sudo ditto "$staged_src" "$staged" || { $sudo rm -rf "$staged"; die "couldn't copy Attic into $install_dir (disk full or no permission)."; }
  if [ -e "$dest" ]; then
    $sudo mv "$dest" "$old" || { $sudo rm -rf "$staged"; die "couldn't move the existing Attic out of the way."; }
  fi
  if ! $sudo mv "$staged" "$dest"; then
    [ -e "$old" ] && $sudo mv "$old" "$dest"
    $sudo rm -rf "$staged"
    die "couldn't put the new Attic in place; your previous copy was restored."
  fi
  $sudo rm -rf "$old"

  # ---- clear quarantine so Gatekeeper doesn't block the unsigned build ----
  # (curl downloads aren't quarantined in the first place; this also covers a zip fetched in a browser and unpacked.)
  $sudo xattr -dr com.apple.quarantine "$dest" 2>/dev/null || true
  if xattr -r "$dest" 2>/dev/null | grep -q 'com.apple.quarantine'; then
    err "couldn't remove the quarantine flag. Run: xattr -dr com.apple.quarantine \"$dest\""
  fi

  local ver
  ver="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$dest/Contents/Info.plist" 2>/dev/null || echo '?')"
  info "Installed Attic $ver"

  # ---- launch ----
  if [ "${ATTIC_NO_LAUNCH:-0}" = "1" ]; then
    info "Skipping launch (ATTIC_NO_LAUNCH=1). Open it from $install_dir."
  else
    info "Opening Attic"
    open "$dest" || die "installed, but couldn't open it. Open Attic from $install_dir (right-click > Open the first time)."
  fi
  printf '\nDone. Attic runs a local proxy at http://127.0.0.1:3000/v1 (the exact port is shown in Settings).\n'
}

main "$@"
