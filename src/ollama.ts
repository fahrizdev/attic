/** Ollama's default when OLLAMA_HOST is unset. */
export const OLLAMA_DEFAULT_HOST = "http://127.0.0.1:11434";

/**
 * Normalizes an Ollama host the way Ollama's own CLI reads OLLAMA_HOST: "127.0.0.1:11434", "localhost",
 * "http://box:11434/" and "http://box:11434/v1" all work. Returns the server root (no trailing slash, no /v1).
 * A bind-all address (0.0.0.0) is reached through loopback. Mirrored in app/config.cjs (parity-tested).
 */
export function normalizeOllamaHost(raw: string | undefined): string {
  let s = (raw ?? "").trim();
  if (!s) return OLLAMA_DEFAULT_HOST;
  const hadScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(s);
  if (!hadScheme) s = `http://${s}`;
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    throw new Error(`OLLAMA_HOST "${raw}" is not a valid host (example: 127.0.0.1:11434)`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error(`OLLAMA_HOST "${raw}" must use http or https`);
  if (u.hostname === "0.0.0.0") u.hostname = "127.0.0.1";
  if (!hadScheme && !u.port) u.port = "11434";
  const path = u.pathname.replace(/\/+$/, "").replace(/\/v1$/, "");
  return `${u.protocol}//${u.host}${path}`;
}

/**
 * The Ollama server root from env. OLLAMA_HOST is the standard (it is what Ollama itself reads). OLLAMA_URL is the
 * old Attic name: still honored when OLLAMA_HOST is unset, with a warning.
 */
export function ollamaHostFromEnv(env: Record<string, string | undefined>, warn: (msg: string) => void = () => {}): string {
  if (env.OLLAMA_HOST) return normalizeOllamaHost(env.OLLAMA_HOST);
  if (env.OLLAMA_URL) {
    warn("OLLAMA_URL is deprecated; set OLLAMA_HOST instead (e.g. OLLAMA_HOST=127.0.0.1:11434)");
    return normalizeOllamaHost(env.OLLAMA_URL);
  }
  return OLLAMA_DEFAULT_HOST;
}
