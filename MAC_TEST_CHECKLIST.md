# Clean-machine test checklist (Mac beta)

Run this on a Mac that has **never run Attic or its dev tooling** before every public release. A clean macOS user account or a fresh VM/Mac is ideal. **Don't use the developer's Mac**: its Keychain already holds a dev-Electron item named "attic Safe Storage", and `~/Library/Application Support/attic` already exists, so first-run behavior is hidden.

Record: macOS version, chip (Apple Silicon / Intel), Attic version (Attic menu > About), date, result per step.

## Prep (once per test run)

- [ ] Fresh account or machine; **no** Bun, Node, Ollama or Homebrew needed for the Groq path (that's the point).
- [ ] No `~/Library/Application Support/Attic` or "Attic Safe Storage" Keychain item. Check: `ls ~/Library/Application\ Support | grep -i attic` prints nothing.
- [ ] Have a Groq API key ready (type it, don't paste from a shared doc).
- [ ] Download from the **public** release URL in a browser, not copied over from your build machine (copies skip the quarantine flag and hide the Gatekeeper behavior).

## A. Release assets

- [ ] The GitHub Release exists for the tag and lists exactly `Attic-mac.dmg` and `Attic-mac.zip`.
- [ ] `https://github.com/fahrizdev/attic/releases/latest/download/Attic-mac.dmg` and `.../Attic-mac.zip` both download (no 404).
- [ ] The release is **not** marked pre-release (otherwise `/releases/latest/` skips it and `install.sh` 404s).
- [ ] The workflow run's "Verify artifacts" step is green.

## B. DMG install path

- [ ] Open the downloaded DMG; it mounts; drag Attic to Applications; eject.
- [ ] Double-click Attic: macOS **blocks** it (expected: warning, not a crash, not "damaged" unless the flag is wrong).
- [ ] Follow `MAC_INSTALL.md` for this macOS version exactly as written. Note any step whose wording or button differs from the doc, and fix the doc.
  - [ ] macOS 15+: Done > Privacy & Security > Open Anyway > password/Touch ID > Open.
  - [ ] macOS 13/14: right-click > Open > Open.
- [ ] Attic opens with a window and the setup card. It doesn't re-prompt the second time you open it.

## C. Terminal paths (use a fresh machine/account for each)

- [ ] `xattr -dr com.apple.quarantine /Applications/Attic.app` then open: opens with no warning.
- [ ] `curl -fsSL https://raw.githubusercontent.com/fahrizdev/attic/main/install.sh | bash`: prints download, install, "Installed Attic <version>", launches the app, no password asked on a normal admin account.
- [ ] Run the same `install.sh` line again with Attic **open**: it quits Attic, replaces it, relaunches.
- [ ] Offline: turn Wi-Fi off, run `install.sh`: a clear "download failed" message, nothing half-installed in /Applications.
- [ ] `ATTIC_VERSION=v9.9.9 bash install.sh`: clear "no download found" message.

## D. Runs without anything installed

- [ ] Confirm `which bun node` finds nothing (or rename them): the app still starts. Attic bundles its own proxy.
- [ ] Settings shows a port (3000, or another if busy). `curl -s http://127.0.0.1:<port>/health` returns JSON with `"ok":true`.
- [ ] Chat window loads; demo/mock prompt answers.
- [ ] Both architectures if you have both: Apple Silicon (native) and Intel, or Apple Silicon with `arch -x86_64 /Applications/Attic.app/Contents/MacOS/Attic` to exercise the Intel slice under Rosetta.

## E. API key + Keychain persistence

- [ ] Settings > add the Groq key > save. Setup reports success.
- [ ] macOS shows a Keychain prompt for "Attic Safe Storage" on first save (or none, if it was created silently). If prompted, choose **Always Allow**.
- [ ] Open Keychain Access > login > search "Attic": an item "Attic Safe Storage" exists.
- [ ] `~/Library/Application Support/Attic/config.json` contains **no** `gsk_` text (key is ciphertext).
- [ ] Quit Attic (Cmd-Q). Reopen. Settings shows the Groq key as saved, no "demo mode" banner, no "couldn't be decrypted" notice.
- [ ] A real routed request works after relaunch (chat shows the Groq tier answering).
- [ ] Restart the Mac, reopen Attic: still works.
- [ ] Optional scripted check of the same path (separate data dir, probe key, not a real key):
  ```bash
  D=$(mktemp -d); A=/Applications/Attic.app/Contents/MacOS/Attic
  ATTIC_USER_DATA=$D ATTIC_SMOKE_KEYCHAIN=write "$A"   # prints KEYCHAIN_RESULT {"ok":true,...}
  ATTIC_USER_DATA=$D ATTIC_SMOKE_KEYCHAIN=read  "$A"   # ok:true means a later launch can decrypt it
  ```
  Run it from Terminal.app in the logged-in GUI session; if a Keychain prompt appears, click Always Allow.
- [ ] **Update test:** install a *different* build over the top (e.g. the next release). Expect one new Keychain prompt; **Always Allow** keeps the key working. Choosing Deny must produce the plain "save it again" message, never a crash.

## F. Offline and data location

- [ ] Attic writes only under `~/Library/Application Support/Attic` (config.json, attic.db) plus standard Electron cache/log folders. Nothing in the home folder root, Desktop or Documents. Check: `find ~ -newer <timestamp-file> -not -path '*/Library/*' -type f` is empty after a session.
- [ ] Delete `~/Library/Application Support/Attic`, reopen: first-run setup returns cleanly.

## G. Removal

- [ ] Drag Attic to Trash; the proxy process (`attic-proxy`) is gone from Activity Monitor after quit.

## Sign-off

Ship only if A, B (or C), D and E pass on **at least one Apple Silicon and one Intel (or Rosetta) run** and one macOS 15+ machine. File anything else as a known issue in the release notes.
