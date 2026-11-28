// Attic desktop shell. Starts the proxy (src/index.ts) as a child process, shows its dashboard,
// and keeps API keys encrypted with the OS keychain (Electron safeStorage). Keys never reach the page.
const { app, BrowserWindow, ipcMain, safeStorage, shell, Menu, dialog } = require("electron");
const path = require("node:path");
const fs = require("node:fs");
const net = require("node:net");
const { defaultTiers } = require("./tiers.cjs");
const { spawn } = require("node:child_process");

const PROVIDERS = ["groq", "ollama", "openai", "gemini", "anthropic"];
const KEY_ENV = { groq: "GROQ_API_KEY", openai: "OPENAI_API_KEY", gemini: "GEMINI_API_KEY", anthropic: "ANTHROPIC_API_KEY" };
const ROOT = path.join(__dirname, "..");
const SMOKE = process.env.ATTIC_SMOKE === "1";

if (process.env.ATTIC_USER_DATA) app.setPath("userData", process.env.ATTIC_USER_DATA);
const configPath = () => path.join(app.getPath("userData"), "config.json");

let child = null;
let port = 0;
let win = null;
let lastLog = [];
let stopping = false;

// ---------- config (keys encrypted at rest) ----------
function readConfig() {
  try {
    const c = JSON.parse(fs.readFileSync(configPath(), "utf8"));
    return { tiers: Array.isArray(c.tiers) ? c.tiers : [], keys: c.keys && typeof c.keys === "object" ? c.keys : {}, onboarded: c.onboarded === true };
  } catch {
    return { tiers: [], keys: {}, onboarded: false };
  }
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

function buildEnv() {
  const cfg = readConfig();
  const env = { ...process.env, PORT: String(port), ATTIC_HOST: "127.0.0.1", ATTIC_DB: path.join(app.getPath("userData"), "attic.db") };
  const tiers = cfg.tiers.filter((t) => PROVIDERS.includes(t.provider) && typeof t.model === "string" && t.model);
  if (tiers.length >= 2) {
    env.ATTIC_TIERS = tiers.map((t) => `${t.provider}:${t.model}`).join(",");
    if (tiers.some((t) => t.provider !== "ollama")) env.ATTIC_ALLOW_REAL = "1";
    for (const [prov, b64] of Object.entries(cfg.keys)) {
      const k = KEY_ENV[prov] && decryptKey(b64);
      if (k) env[KEY_ENV[prov]] = k;
    }
  }
  return env;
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
  child = spawn(cmd, args, { cwd, env: buildEnv(), stdio: ["ignore", "pipe", "pipe"] });
  const keep = (b) => lastLog.push(...b.toString().split("\n").filter(Boolean).map((l) => l.replace(/(gsk_|sk-)[A-Za-z0-9_-]+/g, "$1***")));
  child.stdout.on("data", keep);
  child.stderr.on("data", keep);
  child.on("error", (e) => lastLog.push("spawn error: " + e.message));
  const me = child;
  child.on("exit", (code) => {
    if (stopping || me !== child || SMOKE || app.isQuitting) return;
    const choice = dialog.showMessageBoxSync({ type: "error", message: "Attic's proxy stopped unexpectedly.", detail: lastLog.slice(-4).join("\n"), buttons: ["Restart", "Quit"], defaultId: 0 });
    if (choice === 0) startProxy().then(() => win && win.reload()).catch((e) => { dialog.showErrorBox("Attic couldn't restart", String(e.message || e)); app.exit(1); });
    else app.exit(1);
  });
  await waitHealthy();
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
    onboarded: cfg.onboarded || cfg.tiers.length > 0 || Object.keys(cfg.keys).length > 0, // existing setups skip the first-run card
    keysSaved: Object.fromEntries(Object.keys(KEY_ENV).map((p) => [p, !!cfg.keys[p]])), // booleans only, never the keys
    encryptionAvailable: safeStorage.isEncryptionAvailable(),
    providers: PROVIDERS,
  };
});

// Test a key against the local proxy. The key lives in memory for this call only: not stored, not logged, not returned.
ipcMain.handle("attic:test-key", async (e, input) => {
  if (!ownPage(e)) throw new Error("forbidden");
  const provider = typeof input?.provider === "string" ? input.provider : "";
  const key = typeof input?.key === "string" ? input.key.trim().slice(0, 500) : "";
  if (provider !== "mock" && !KEY_ENV[provider]) return { ok: false, ms: 0, error: "Unknown provider." };
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/test-connection`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider, key }),
    });
    const j = await r.json();
    return j && typeof j.ok === "boolean" ? { ok: j.ok, ms: j.ms ?? 0, error: typeof j.error === "string" ? j.error : undefined } : { ok: false, ms: 0, error: "Unexpected reply from the local proxy." };
  } catch {
    return { ok: false, ms: 0, error: "Couldn't reach the local proxy." };
  }
});

ipcMain.handle("attic:set-onboarded", (e, done) => {
  if (!ownPage(e)) throw new Error("forbidden");
  const cfg = readConfig();
  cfg.onboarded = done === true;
  writeConfig(cfg);
  return { ok: true };
});

ipcMain.handle("attic:save-settings", async (e, input) => {
  if (!ownPage(e)) throw new Error("forbidden");
  const tiers = Array.isArray(input?.tiers) ? input.tiers : [];
  for (const t of tiers) {
    if (!PROVIDERS.includes(t?.provider) || typeof t.model !== "string" || !t.model.trim() || t.model.length > 200) {
      return { ok: false, error: "Each tier needs a provider and a model name." };
    }
  }
  if (tiers.length === 1) return { ok: false, error: "Add at least 2 tiers (cheapest first), or remove all to use demo mode." };
  const cfg = readConfig();
  cfg.tiers = tiers.map((t) => ({ provider: t.provider, model: t.model.trim() }));
  for (const [prov, val] of Object.entries(input?.keys ?? {})) {
    if (!KEY_ENV[prov]) continue;
    if (val === null) delete cfg.keys[prov];
    else if (typeof val === "string" && val.trim()) {
      if (!safeStorage.isEncryptionAvailable()) return { ok: false, error: "Secure key storage isn't available on this system, so keys can't be saved." };
      cfg.keys[prov] = safeStorage.encryptString(val.trim()).toString("base64");
    }
  }
  // First-run convenience: a newly saved Groq/Anthropic key with no tiers configured gets sensible cheap/strong defaults.
  if (cfg.tiers.length === 0) {
    for (const prov of ["groq", "anthropic"]) {
      if (typeof input?.keys?.[prov] === "string" && input.keys[prov].trim()) {
        const d = defaultTiers(prov, cfg.tiers);
        if (d) { cfg.tiers = d; break; }
      }
    }
  }
  const needsKey = cfg.tiers.filter((t) => KEY_ENV[t.provider] && !cfg.keys[t.provider]).map((t) => t.provider);
  if (needsKey.length) return { ok: false, error: `Missing API key for: ${[...new Set(needsKey)].join(", ")}` };
  writeConfig(cfg);
  try {
    await restartProxy();
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
  return { ok: true };
});

// Connect local Ollama: smallest installed model becomes cheap, largest strong. Only fills in tiers that are empty.
ipcMain.handle("attic:connect-ollama", async (e) => {
  if (!ownPage(e)) throw new Error("forbidden");
  let models;
  try {
    const r = await fetch((process.env.OLLAMA_HOST || "http://localhost:11434").replace(/\/+$/, "") + "/api/tags", { signal: AbortSignal.timeout(4000) });
    models = (await r.json()).models;
  } catch {
    return { ok: false, error: "Couldn't reach Ollama on localhost:11434. Is it running?" };
  }
  const cfg = readConfig();
  const d = defaultTiers("ollama", cfg.tiers, models);
  if (!d) return { ok: false, error: cfg.tiers.length ? "Tiers are already configured." : "Need at least 2 Ollama models installed (ollama pull <model>)." };
  cfg.tiers = d;
  writeConfig(cfg);
  try { await restartProxy(); } catch (err) { return { ok: false, error: String(err.message || err) }; }
  return { ok: true, tiers: d };
});

// ---------- window ----------
function createWindow() {
  const origin = `http://127.0.0.1:${port}`;
  win = new BrowserWindow({
    width: 1180,
    height: 860,
    minWidth: 720,
    show: !SMOKE,
    backgroundColor: "#ffffff",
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
  out.badSave = await js(`window.attic.saveSettings({tiers:[{provider:'groq',model:'x'},{provider:'groq',model:'y'}], keys:{groq:null}})`);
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

app.whenReady().then(async () => {
  if (process.platform === "darwin" && !app.isPackaged) app.dock?.setIcon(path.join(ROOT, "build", "icon.png"));
  buildMenu();
  try {
    await startProxy();
  } catch (err) {
    dialog.showErrorBox("Attic couldn't start", String(err.message || err));
    return app.exit(1);
  }
  createWindow();
  if (process.env.ATTIC_SHOT) shoot().catch((e) => { console.error("SHOT_FAIL", e); app.exit(1); });
  if (SMOKE) smoke().catch((e) => { console.error("SMOKE_FAIL", e); app.exit(1); });
});

app.on("window-all-closed", () => app.quit());
app.on("before-quit", () => { app.isQuitting = true; if (child && child.exitCode === null) child.kill("SIGTERM"); });
app.on("activate", () => { if (BrowserWindow.getAllWindows().length === 0 && port) createWindow(); });
