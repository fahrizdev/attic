// Attic desktop shell. Starts the proxy (src/index.ts) as a child process, shows its dashboard,
// and keeps API keys encrypted with the OS keychain (Electron safeStorage). Keys never reach the page.
const { app, BrowserWindow, ipcMain, safeStorage, shell, Menu, dialog } = require("electron");
const path = require("node:path");
const fs = require("node:fs");
const net = require("node:net");
const { defaultTiers } = require("./tiers.cjs");
const { PROVIDERS, KEY_ENV, sanitizeConfig, freshConfig, validateTiers, missingKeys, buildEnv, checkModels, commitSettings, effectiveOllamaHost, normalizeOllamaHost } = require("./config.cjs");
const { spawn } = require("node:child_process");
const ROOT = path.join(__dirname, "..");
const SMOKE = process.env.ATTIC_SMOKE === "1";

// Smoke runs must never touch the real login keychain: every rebuild has a new code hash, so the
// "attic Safe Storage" item would trigger a macOS access prompt on each run. Chromium's mock keychain
// still exercises safeStorage encryption end to end.
if (SMOKE) app.commandLine.appendSwitch("use-mock-keychain");
// Smoke runs also never write the real user's config: default to a throwaway profile.
const userData = process.env.ATTIC_USER_DATA || (SMOKE ? fs.mkdtempSync(path.join(require("node:os").tmpdir(), "attic-smoke-")) : null);
if (userData) app.setPath("userData", userData);
const configPath = () => path.join(app.getPath("userData"), "config.json");

let child = null;
let port = 0;
let win = null;
let lastLog = [];
let stopping = false;
// Safe mode: the saved settings didn't start, so the proxy runs keyless mock tiers until the user fixes them.
let safeMode = false;
let safeReason = null;
let startupProblems = []; // why buildEnv fell back to mock, if it did
const configNotes = new Set(); // what readConfig had to drop or repair

// ---------- config (keys encrypted at rest) ----------
function readConfig() {
  let raw;
  try {
    raw = fs.readFileSync(configPath(), "utf8");
  } catch {
    return { tiers: [], keys: {}, onboarded: false }; // first run
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // Never silently wipe settings: keep the unreadable file next to the new one.
    const backup = `${configPath()}.corrupt-${Date.now()}`;
    try { fs.renameSync(configPath(), backup); } catch {}
    configNotes.add(`Your settings file couldn't be read, so Attic started fresh. The old file was kept at ${backup}.`);
    return { tiers: [], keys: {}, onboarded: false };
  }
  const { cfg, notes } = sanitizeConfig(parsed);
  for (const n of notes) configNotes.add(n);
  return cfg;
}
function writeConfig(c) {
  fs.mkdirSync(path.dirname(configPath()), { recursive: true });
  fs.writeFileSync(configPath(), JSON.stringify(c, null, 2), { mode: 0o600 });
}
function decryptKey(b64) {
  try {
    return safeStorage.decryptString(Buffer.from(b64, "base64"));
  } catch {
    return null;
  }
}

// ---------- sidecar ----------
function freePort(preferred) {
  return new Promise((resolve) => {
    const tryPort = (p) => {
      const s = net.createServer();
      s.once("error", () => (p === 0 ? resolve(0) : tryPort(0)));
      s.listen(p, "127.0.0.1", () => {
        const got = s.address().port;
        s.close(() => resolve(got));
      });
    };
    tryPort(preferred);
  });
}

function proxyCommand() {
  if (app.isPackaged) return { cmd: path.join(process.resourcesPath, "attic-proxy"), args: [], cwd: app.getPath("userData") };
  return { cmd: process.env.BUN_PATH || "bun", args: [path.join(ROOT, "src", "index.ts")], cwd: ROOT };
}

function proxyEnv() {
  const r = buildEnv(readConfig(), { baseEnv: process.env, decrypt: decryptKey, port, dbPath: path.join(app.getPath("userData"), "attic.db"), safe: safeMode });
  startupProblems = r.problems;
  return r.env;
}

async function waitHealthy(ms = 15000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (child && child.exitCode !== null) throw new Error("proxy exited: " + lastLog.slice(-5).join("\n"));
    try {
      const r = await fetch(`http://127.0.0.1:${port}/health`);
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error("proxy did not start in time: " + lastLog.slice(-5).join("\n"));
}

async function startProxy() {
  if (!port) port = await freePort(3000);
  const { cmd, args, cwd } = proxyCommand();
  fs.mkdirSync(cwd, { recursive: true });
  lastLog = [];
  child = spawn(cmd, args, { cwd, env: proxyEnv(), stdio: ["ignore", "pipe", "pipe"] });
  child.starting = true; // a failed start is reported by waitHealthy, not by the crash dialog
  const keep = (b) => lastLog.push(...b.toString().split("\n").filter(Boolean).map((l) => l.replace(/(gsk_|sk-)[A-Za-z0-9_-]+/g, "$1***")));
  child.stdout.on("data", keep);
  child.stderr.on("data", keep);
  child.on("error", (e) => lastLog.push("spawn error: " + e.message));
  const me = child;
  child.on("exit", (code) => {
    if (stopping || me !== child || me.starting || SMOKE || app.isQuitting) return;
    const choice = dialog.showMessageBoxSync({ type: "error", message: "Attic's proxy stopped unexpectedly.", detail: lastLog.slice(-4).join("\n"), buttons: ["Restart", "Quit"], defaultId: 0 });
    if (choice === 0) startProxy().then(() => win && win.reload()).catch((e) => { dialog.showErrorBox("Attic couldn't restart", String(e.message || e)); app.exit(1); });
    else app.exit(1);
  });
  try {
    await waitHealthy();
  } catch (err) {
    if (me.exitCode === null) me.kill("SIGKILL"); // don't leave a half-started proxy behind
    throw err;
  }
  me.starting = false;
}

/** After a failed start or rollback: make sure something healthy is running (keyless mock mode). */
async function ensureRunning(reason) {
  if (child && child.exitCode === null && !child.starting) return;
  safeMode = true;
  safeReason = reason;
  await startProxy();
}

function stopProxy() {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null) return resolve();
    stopping = true;
    child.once("exit", () => { stopping = false; });
    child.once("exit", () => resolve());
    child.kill("SIGTERM");
    setTimeout(() => child && child.exitCode === null && child.kill("SIGKILL"), 2000);
  });
}

async function restartProxy() {
  await stopProxy();
  await startProxy();
}

// ---------- IPC (only from our own page) ----------
const ownPage = (e) => {
  try {
    return new URL(e.senderFrame.url).origin === `http://127.0.0.1:${port}`;
  } catch {
    return false;
  }
};

ipcMain.handle("attic:get-settings", (e) => {
  if (!ownPage(e)) throw new Error("forbidden");
  const cfg = readConfig();
  return {
    port,
    tiers: cfg.tiers,
    ollamaHost: cfg.ollamaHost ?? null, // saved in setup; null = OLLAMA_HOST from the environment, else the default
    onboarded: cfg.onboarded || cfg.tiers.length > 0 || Object.keys(cfg.keys).length > 0, // existing setups skip the first-run card
    keysSaved: Object.fromEntries(Object.keys(KEY_ENV).map((p) => [p, !!cfg.keys[p]])), // booleans only, never the keys
    encryptionAvailable: safeStorage.isEncryptionAvailable(),
    providers: PROVIDERS,
    safeMode,
    // Plain sentences about settings that were dropped, repaired or couldn't start. Never contains keys.
    notices: [...configNotes, ...startupProblems, ...(safeMode && safeReason ? [`Running in demo mode: your saved settings didn't start (${safeReason}). Fix them in Settings.`] : [])],
  };
});

// Test a key against the local proxy. The key lives in memory for this call only: not stored, not logged, not returned.
ipcMain.handle("attic:test-key", async (e, input) => {
  if (!ownPage(e)) throw new Error("forbidden");
  const provider = typeof input?.provider === "string" ? input.provider : "";
  const key = typeof input?.key === "string" ? input.key.trim().slice(0, 500) : "";
  if (provider !== "mock" && !KEY_ENV[provider]) return { ok: false, ms: 0, error: provider === "ollama" ? "Ollama needs no key: use Connect Ollama." : "That provider isn't supported. Use Groq or Ollama." };
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/test-connection`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider, key }),
    });
    const j = await r.json();
    return j && typeof j.ok === "boolean"
      ? { ok: j.ok, ms: j.ms ?? 0, error: typeof j.error === "string" ? j.error : undefined, code: typeof j.code === "string" ? j.code : undefined }
      : { ok: false, ms: 0, error: "Unexpected reply from the local proxy.", code: "other" };
  } catch {
    return { ok: false, ms: 0, error: "Couldn't reach the local proxy.", code: "proxy" };
  }
});

ipcMain.handle("attic:set-onboarded", (e, done) => {
  if (!ownPage(e)) throw new Error("forbidden");
  const cfg = readConfig();
  cfg.onboarded = done === true;
  writeConfig(cfg);
  return { ok: true };
});

/** Writes settings, restarts the proxy, and rolls back if it doesn't come up. Keeps the app running either way. */
async function applySettings(prev, next) {
  safeMode = false;
  safeReason = null;
  const r = await commitSettings({ prev, next, write: writeConfig, restart: restartProxy });
  if (!r.ok) {
    try {
      await ensureRunning(r.error.split("\n")[0]);
    } catch (err) {
      return { ok: false, error: `${r.error}\nAttic couldn't restart its proxy: ${String(err.message || err)}` };
    }
  }
  return r;
}

// Dev only (never offered in a packaged build unless ATTIC_DEV=1): put this Mac back to a first launch. Deletes the saved
// key, tiers and Ollama host through the same write -> restart -> roll back path as Settings. Chat history is kept.
const DEV_TOOLS = !app.isPackaged || process.env.ATTIC_DEV === "1";
async function performReset({ reload = true } = {}) {
  const r = await applySettings(readConfig(), freshConfig());
  if (r.ok && win) {
    await win.webContents.executeJavaScript("try { localStorage.removeItem('attic.onboarded'); } catch {}").catch(() => {});
    if (reload) win.reload();
  }
  return r;
}
async function resetOnboardingFromMenu() {
  const { response } = await dialog.showMessageBox(win, {
    type: "warning",
    message: "Reset onboarding?",
    detail: "This deletes the saved Groq key, model tiers and Ollama host from this Mac and restarts Attic's proxy, so the app opens like a first launch. Chat history is kept.",
    buttons: ["Reset", "Cancel"],
    defaultId: 1,
    cancelId: 1,
  });
  if (response !== 0) return;
  const r = await performReset();
  if (!r.ok) dialog.showErrorBox("Couldn't reset onboarding", r.error);
}

// Save order: validate -> check the models really exist -> write -> restart -> (roll back on failure).
// Invalid settings are never written, so they can't break the next launch.
ipcMain.handle("attic:save-settings", async (e, input) => {
  if (!ownPage(e)) throw new Error("forbidden");
  const v = validateTiers(input?.tiers);
  if (v.error) return { ok: false, error: v.error };
  const prev = readConfig();
  const next = { ...prev, tiers: v.tiers, keys: { ...prev.keys } };
  // Optional Ollama host from guided setup: a string sets it, "" or null clears it (back to OLLAMA_HOST / default).
  if (input && "ollamaHost" in input) {
    const h = input.ollamaHost;
    if (h === null || (typeof h === "string" && !h.trim())) delete next.ollamaHost;
    else if (typeof h === "string" && h.length <= 300) {
      try { next.ollamaHost = normalizeOllamaHost(h); } catch (err) { return { ok: false, error: err.message }; }
    } else return { ok: false, error: "The Ollama host must be text like 127.0.0.1:11434." };
  }
  const plain = {}; // keys typed in this call, in memory only
  for (const [prov, val] of Object.entries(input?.keys ?? {})) {
    if (!KEY_ENV[prov]) return { ok: false, error: `Provider "${prov}" isn't supported. Use Groq or Ollama.` };
    if (val === null) delete next.keys[prov];
    else if (typeof val === "string" && val.trim()) {
      if (!safeStorage.isEncryptionAvailable()) return { ok: false, error: "Secure key storage isn't available on this system, so keys can't be saved." };
      plain[prov] = val.trim().slice(0, 500);
      next.keys[prov] = safeStorage.encryptString(plain[prov]).toString("base64");
    }
  }
  // First-run convenience: a new Groq key with no tiers gets Groq's cheap/strong pair (checked below like any other).
  let defaulted = false;
  if (next.tiers.length === 0 && plain.groq) {
    const d = defaultTiers("groq", next.tiers);
    if (d) { next.tiers = d; defaulted = true; }
  }
  const missing = missingKeys(next.tiers, next.keys);
  if (missing.length) return { ok: false, error: `Missing API key for: ${missing.join(", ")}` };
  if (next.tiers.length) {
    let ollamaHost;
    try { ollamaHost = effectiveOllamaHost(next, process.env); } catch (err) { return { ok: false, error: err.message }; }
    const groqKey = plain.groq ?? (next.keys.groq ? decryptKey(next.keys.groq) : null);
    const chk = await checkModels(next.tiers, { fetch, ollamaHost, groqKey });
    if (!chk.ok) return chk;
  }
  const r = await applySettings(prev, next);
  return r.ok ? { ok: true, tiers: next.tiers, defaulted } : r;
});

// Connect local Ollama: smallest installed model becomes cheap, largest strong. Only fills in tiers that are empty.
ipcMain.handle("attic:connect-ollama", async (e) => {
  if (!ownPage(e)) throw new Error("forbidden");
  let host;
  try { host = effectiveOllamaHost(readConfig(), process.env); } catch (err) { return { ok: false, error: err.message }; }
  let models;
  try {
    const r = await fetch(host + "/api/tags", { signal: AbortSignal.timeout(4000) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    models = (await r.json()).models;
  } catch {
    return { ok: false, error: `Couldn't reach Ollama at ${host}. Is it running?` };
  }
  const prev = readConfig();
  const d = defaultTiers("ollama", prev.tiers, models);
  if (!d) return { ok: false, error: prev.tiers.length ? "Tiers are already configured." : "Need at least 2 Ollama models installed (ollama pull <model>)." };
  const r = await applySettings(prev, { ...prev, tiers: d });
  return r.ok ? { ok: true, tiers: d } : r;
});

// ---------- window ----------
function createWindow() {
  const origin = `http://127.0.0.1:${port}`;
  win = new BrowserWindow({
    width: 1180,
    height: 860,
    minWidth: 720,
    show: !SMOKE,
    backgroundColor: "#191919", // = --bg in src/*.html (ui.test.ts checks); a white default flashes on this dark UI at launch and resize
    titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "default",
    trafficLightPosition: { x: 18, y: 16 },
    webPreferences: { preload: path.join(__dirname, "preload.cjs"), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  win.webContents.on("will-navigate", (e, url) => {
    if (new URL(url).origin !== origin) {
      e.preventDefault();
      if (url.startsWith("https://")) shell.openExternal(url);
    }
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("https://")) shell.openExternal(url);
    return { action: "deny" };
  });
  win.loadURL(origin + "/");
  return win;
}

function buildMenu() {
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      { role: "appMenu" },
      { role: "editMenu" },
      { label: "View", submenu: [{ role: "reload" }, { role: "toggleDevTools" }, { type: "separator" }, { role: "resetZoom" }, { role: "zoomIn" }, { role: "zoomOut" }] },
      { role: "windowMenu" },
      ...(DEV_TOOLS ? [{ label: "Developer", submenu: [{ label: "Reset onboarding…", click: () => resetOnboardingFromMenu().catch((e) => dialog.showErrorBox("Couldn't reset onboarding", String(e.message || e))) }] }] : []),
    ]),
  );
}

// ---------- smoke test (ATTIC_SMOKE=1): exercises sidecar, preload, IPC and key encryption ----------
async function smoke() {
  const out = {};
  const w = win;
  await new Promise((r) => w.webContents.once("did-finish-load", r));
  const js = (code) => w.webContents.executeJavaScript(code);
  out.hasBridge = await js("typeof window.attic === 'object' && typeof window.attic.getSettings === 'function'");
  out.nodeLeaked = await js("typeof require !== 'undefined' || typeof process !== 'undefined'");
  out.health = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
  const before = await js("window.attic.getSettings()");
  out.settingsKeys = Object.keys(before).sort();
  // A fake local Ollama with two models installed, so saving is checked against a real /api/tags without a real Ollama.
  const fake = require("node:http").createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(req.url === "/api/tags" ? { models: [{ name: "a:1", size: 1 }, { name: "b:2", size: 2 }] } : {}));
  });
  await new Promise((r) => fake.listen(0, "127.0.0.1", r));
  process.env.OLLAMA_HOST = `127.0.0.1:${fake.address().port}`;
  const diskBefore = fs.existsSync(configPath()) ? fs.readFileSync(configPath(), "utf8") : null;
  out.missingModelSave = await js(`window.attic.saveSettings({tiers:[{provider:'ollama',model:'a:1'},{provider:'ollama',model:'not-installed:9'}], keys:{}})`);
  out.unsupportedSave = await js(`window.attic.saveSettings({tiers:[{provider:'openai',model:'gpt-4o'},{provider:'groq',model:'x'}], keys:{}})`);
  out.failedSavesLeftDiskAlone = (fs.existsSync(configPath()) ? fs.readFileSync(configPath(), "utf8") : null) === diskBefore;
  const saved = await js(`window.attic.saveSettings({tiers:[{provider:'ollama',model:'a:1'},{provider:'ollama',model:'b:2'}], keys:{groq:'gsk_SMOKE_SECRET_123'}})`);
  out.saveOk = saved;
  out.testMock = await js(`window.attic.testKey({provider:'mock'})`);
  out.testKeyEcho = JSON.stringify(await js(`window.attic.testKey({provider:'groq', key:'gsk_SMOKE_SECRET_123'})`)).includes("SMOKE_SECRET");
  await js("window.attic.setOnboarded(true)");
  out.onboarded = (await js("window.attic.getSettings()")).onboarded;
  const raw = fs.readFileSync(configPath(), "utf8");
  out.plaintextKeyOnDisk = raw.includes("SMOKE_SECRET");
  const after = await js("window.attic.getSettings()");
  out.keyLeakedToPage = JSON.stringify(after).includes("SMOKE_SECRET");
  out.keysSaved = after.keysSaved;
  out.healthAfter = (await (await fetch(`http://127.0.0.1:${port}/health`)).json()).tiers.map((t) => t.model);
  // Dev reset: back to a first launch (no key, no tiers, not onboarded), and the proxy is healthy again in demo mode.
  out.resetOk = (await performReset({ reload: false })).ok;
  const reset = await js("window.attic.getSettings()");
  out.afterReset = { onboarded: reset.onboarded, keysSaved: reset.keysSaved, tiers: reset.tiers.length, ollamaHost: reset.ollamaHost };
  out.resetLeftNoKeyOnDisk = !fs.readFileSync(configPath(), "utf8").includes('"groq"');
  out.healthAfterReset = (await (await fetch(`http://127.0.0.1:${port}/health`)).json()).tiers.map((t) => t.provider);
  out.badSave = await js(`window.attic.saveSettings({tiers:[{provider:'groq',model:'x'},{provider:'groq',model:'y'}], keys:{groq:null}})`);
  fake.close();
  out.foreignOriginBlocked = (await fetch(`http://127.0.0.1:${port}/health`, { headers: { origin: "https://evil.example" } })).status;
  console.log("SMOKE_RESULT " + JSON.stringify(out));
  await stopProxy();
  app.exit(0);
}

if (!SMOKE && !app.requestSingleInstanceLock()) app.quit();
app.on("second-instance", () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });

// ATTIC_SHOT=/path.png (dev aid): capture the window, optionally with the settings dialog open
async function shoot() {
  await new Promise((r) => win.webContents.once("did-finish-load", r));
  await new Promise((r) => setTimeout(r, 2500));
  if (process.env.ATTIC_SHOT_SEED) {
    await win.webContents.executeJavaScript(`(async () => {
      const post = (b) => fetch("/v1/chat/completions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) }).then((r) => r.json());
      await post({ messages: [{ role: "user", content: "How does a database index work?" }], stream: false });
      await post({ messages: [{ role: "user", content: "Explain hash map collisions in two sentences" }], stream: false, simulateFailAfterTokens: 6 });
      await post({ messages: [{ role: "user", content: "What is a B-tree?" }], stream: false });
    })()`);
    await new Promise((r) => setTimeout(r, 3500));
  }
  const grab = async (file) => fs.writeFileSync(file, (await win.webContents.capturePage()).toPNG());
  await grab(process.env.ATTIC_SHOT);
  if (process.env.ATTIC_SHOT_SETTINGS) {
    await win.webContents.executeJavaScript("document.getElementById('settingsBtn').click()");
    await new Promise((r) => setTimeout(r, 700));
    await grab(process.env.ATTIC_SHOT_SETTINGS);
  }
  app.exit(0);
}

// ATTIC_SMOKE_KEYCHAIN=write|read (release check, run the packaged app with its own ATTIC_USER_DATA): proves a key saved
// by one launch is still decryptable by the next, i.e. the Keychain-held secret behind safeStorage survives relaunch.
// Uses the same readConfig/writeConfig/decryptKey path as Settings. No window, no proxy; the probe is not a real key.
function keychainCheck(mode) {
  const PROBE = "gsk_KEYCHAIN_PROBE_not_a_real_key";
  const result = (o) => { console.log("KEYCHAIN_RESULT " + JSON.stringify(o)); app.exit(o.ok ? 0 : 1); };
  if (!safeStorage.isEncryptionAvailable()) return result({ ok: false, mode, error: "safeStorage unavailable (Keychain locked or denied)" });
  if (mode === "write") {
    const cfg = readConfig();
    cfg.keys.groq = safeStorage.encryptString(PROBE).toString("base64");
    writeConfig(cfg);
    return result({ ok: true, mode, plaintextOnDisk: fs.readFileSync(configPath(), "utf8").includes(PROBE) });
  }
  const b64 = readConfig().keys.groq;
  result({ ok: !!b64 && decryptKey(b64) === PROBE, mode, found: !!b64 });
}

app.whenReady().then(async () => {
  if (process.env.ATTIC_SMOKE_KEYCHAIN) return keychainCheck(process.env.ATTIC_SMOKE_KEYCHAIN);
  if (process.platform === "darwin" && !app.isPackaged) app.dock?.setIcon(path.join(ROOT, "build", "icon.png"));
  buildMenu();
  try {
    await startProxy();
  } catch (err) {
    // The saved settings don't start (a key was revoked, a model was removed...). Don't exit and don't delete
    // anything: start keyless so the user can open Settings and fix it.
    const why = String(err.message || err);
    try {
      await ensureRunning(why.split("\n")[0]);
    } catch (err2) {
      dialog.showErrorBox("Attic couldn't start", `${why}\n\n${String(err2.message || err2)}`);
      return app.exit(1);
    }
    if (!SMOKE) dialog.showMessageBoxSync({ type: "warning", message: "Attic started in demo mode", detail: `Your saved settings didn't start:\n${why}\n\nNothing was deleted. Open Settings to fix them.`, buttons: ["OK"] });
  }
  createWindow();
  if (process.env.ATTIC_SHOT) shoot().catch((e) => { console.error("SHOT_FAIL", e); app.exit(1); });
  if (SMOKE) smoke().catch((e) => { console.error("SMOKE_FAIL", e); app.exit(1); });
});

app.on("window-all-closed", () => app.quit());
app.on("before-quit", () => { app.isQuitting = true; if (child && child.exitCode === null) child.kill("SIGTERM"); });
app.on("activate", () => { if (BrowserWindow.getAllWindows().length === 0 && port) createWindow(); });
