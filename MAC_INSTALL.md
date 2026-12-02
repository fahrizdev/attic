# Install Attic on Mac (free beta)

Copy for the download page. Everything below is meant to be pasted as-is.

---

## Download

**[Download Attic for Mac](https://github.com/fahrizdev/attic/releases/latest/download/Attic-mac.dmg)** (`Attic-mac.dmg`, about 300 MB)

Works on Apple Silicon and Intel Macs, macOS 13 (Ventura) or later. Free, no account.

> **This beta is not signed or notarized by Apple.** macOS will warn you the first time you open it. That is expected. The steps below get you past it. Attic runs entirely on your Mac; there is no Attic server.

## Install

1. Open `Attic-mac.dmg`.
2. Drag **Attic** into **Applications**.
3. Eject the disk image.
4. Open **Applications** and double-click **Attic**. macOS will block it the first time. Continue with the section for your macOS version.

## First launch: pick your macOS version

Not sure which you have? Apple menu > **About This Mac**.

### macOS 15 Sequoia or later (including macOS 26)

Right-click > Open **no longer works** here. Use System Settings:

1. Double-click **Attic**. A warning says Apple couldn't verify it. Click **Done** (do **not** click Move to Trash).
2. Open **System Settings > Privacy & Security**.
3. Scroll down to the **Security** section. You'll see a message that Attic was blocked. Click **Open Anyway**.
4. Enter your Mac password or use Touch ID if asked.
5. A last prompt appears. Click **Open**.

macOS remembers this choice. You won't be asked again for this version of Attic.

If you don't see **Open Anyway**, double-click Attic once more so macOS records the attempt, then reopen Privacy & Security.

### macOS 13 Ventura or 14 Sonoma

1. In **Applications**, **right-click** (or Control-click) **Attic** and choose **Open**.
2. Click **Open** in the dialog.

If there is no Open button, use the Sequoia steps above; they work on these versions too.

## Prefer the Terminal?

One command that works on every supported macOS version. It removes the "downloaded from the internet" flag so macOS stops blocking the app:

```bash
xattr -dr com.apple.quarantine /Applications/Attic.app
```

Then open Attic normally.

Or install and open everything in one step:

```bash
curl -fsSL https://raw.githubusercontent.com/fahrizdev/attic/main/install.sh | bash
```

This downloads the latest `Attic-mac.zip`, copies Attic into Applications, clears the flag and launches it. It asks for your password only if Applications isn't writable by you. You can read the script first: [install.sh](https://github.com/fahrizdev/attic/blob/main/install.sh).

## After it opens

- Attic walks you through setup: connect a local Ollama model, a Groq API key, or both.
- **Your API key is stored in your Mac's Keychain.** Attic never sends it anywhere except Groq.
- **Keychain prompt:** when you first save a key, and again after each Attic update, macOS may ask whether Attic can use "Attic Safe Storage" in your keychain. Click **Always Allow**. If you click Deny, Attic can't read your saved key and falls back to demo mode; open Settings and save the key again.
- The local proxy address is shown in Settings. It's usually `http://127.0.0.1:3000/v1`.

## Troubleshooting

| What you see | What to do |
|---|---|
| "Attic is damaged and can't be opened" | Run the `xattr` command above, then open Attic again. |
| No **Open Anyway** button in Privacy & Security | Try to open Attic once more, then check again right away. |
| Attic says secure key storage isn't available, or demo mode after an update | Open Settings and save your key again. If macOS asked for Keychain access, choose **Always Allow**. |
| Nothing happens when you open it | Make sure it's in **Applications**, not still inside the disk image. |
| Port 3000 is busy | Attic picks another port automatically; Settings shows the one in use. |

## Remove Attic

Drag **Attic** from Applications to the Trash. To also remove its settings and history, delete `~/Library/Application Support/Attic`. To remove the saved Keychain secret, open **Keychain Access** and delete "Attic Safe Storage".

---

## Notes for maintainers (not for the page)

- Steps verified against Apple's page <https://support.apple.com/en-us/102445>: Privacy & Security > **Open Anyway** > **Open**. That page does not mention right-click > Open, the Terminal route, or how long Open Anyway stays visible; those come from widely documented Gatekeeper behavior and from `install.sh`'s own use of `xattr`. Re-check the wording on a real Sequoia-or-later Mac before publishing (`MAC_TEST_CHECKLIST.md`, section B).
- Why the Keychain prompt: the build is ad-hoc signed, so macOS pins the Keychain item to each build's code hash. A new build is a new identity, so macOS asks once per update. A paid Apple Developer ID signature would remove the prompt and the Gatekeeper warning.
