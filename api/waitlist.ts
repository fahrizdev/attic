// Vercel function: POST /api/waitlist (Bun runtime, see vercel.json). Validates an email and forwards it to the
// webhook in WAITLIST_WEBHOOK_URL (any endpoint that accepts a JSON POST: a form backend, Zapier, Slack, etc.).
// Honest states only: "saved" means the webhook answered 2xx. With no webhook configured it says so (503) instead of
// pretending. The email is never logged. Self-contained on purpose: no imports for the deploy bundler to resolve.
// Cross-site abuse: the body must be application/json, which browsers can't send cross-origin without a CORS
// preflight, and this function sends no CORS headers, so other websites can't post to it from a visitor's browser.

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

export const MAX_BODY_BYTES = 2048;
export const WEBHOOK_TIMEOUT_MS = 5000;

/** Trimmed email if it looks deliverable, else null. Deliberately simple: the real check is the confirmation mail. */
export function validateEmail(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const email = raw.trim();
  if (email.length < 6 || email.length > 254) return null;
  const at = email.lastIndexOf("@");
  if (at < 1 || at > 64) return null;
  return /^[^\s@<>()",;:]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*\.[A-Za-z]{2,}$/.test(email) ? email : null;
}

const json = (status: number, body: Record<string, unknown>) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });

export async function handleWaitlist(req: Request, env: Record<string, string | undefined>, fetchImpl: Fetch = (u, i) => fetch(u, i)): Promise<Response> {
  if (req.method !== "POST") return new Response(JSON.stringify({ ok: false, error: "Use POST." }), { status: 405, headers: { allow: "POST", "content-type": "application/json; charset=utf-8" } });
  if (!(req.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) return json(415, { ok: false, error: "Send JSON." });
  if (Number(req.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) return json(413, { ok: false, error: "Request too large." });
  const text = await req.text();
  if (text.length > MAX_BODY_BYTES) return json(413, { ok: false, error: "Request too large." });
  let body: { email?: unknown; website?: unknown };
  try {
    body = JSON.parse(text);
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("not an object");
  } catch {
    return json(400, { ok: false, error: "Send a JSON object like {\"email\": \"you@example.com\"}." });
  }
  // Honeypot: a hidden "website" field people never fill. Bots get the same answer as people, but nothing is sent.
  if (typeof body.website === "string" && body.website.trim()) return json(200, { ok: true });
  const email = validateEmail(body.email);
  if (!email) return json(400, { ok: false, error: "Enter a valid email address, like you@example.com." });
  const hook = env.WAITLIST_WEBHOOK_URL?.trim();
  if (!hook || !/^https:\/\//i.test(hook)) {
    return json(503, { ok: false, error: "The waitlist isn't accepting signups right now. Nothing was submitted." });
  }
  try {
    const r = await fetchImpl(hook, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, source: "attic-site", createdAt: new Date().toISOString() }),
      signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
  } catch (e) {
    // Log only the error kind/status: never the email, and never the message (it can contain the webhook URL's secret).
    const what = e instanceof Error && e.message.startsWith("HTTP ") ? e.message : e instanceof Error ? e.name : "error";
    console.error(`waitlist: forward failed (${what})`);
    return json(502, { ok: false, error: "Your signup didn't go through. Please try again in a minute." });
  }
  return json(200, { ok: true });
}

export default {
  fetch(req: Request): Promise<Response> {
    return handleWaitlist(req, process.env);
  },
};
