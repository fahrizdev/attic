// Tiny, explicit bridge. The page can read settings (never keys) and save them, test a key, and mark first-run done; nothing else.
const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("attic", {
  getSettings: () => ipcRenderer.invoke("attic:get-settings"),
  saveSettings: (settings) => ipcRenderer.invoke("attic:save-settings", settings),
  testKey: (input) => ipcRenderer.invoke("attic:test-key", input), // {provider, key} -> {ok, ms, error?}; the key is never returned or stored
  connectOllama: () => ipcRenderer.invoke("attic:connect-ollama"), // fills empty tiers from installed models -> {ok, tiers?, error?}
  setOnboarded: (done) => ipcRenderer.invoke("attic:set-onboarded", done),
});
