import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { handleWaitlist, validateEmail, MAX_BODY_BYTES } from "./api/waitlist.ts";

const HOOK = "https://hooks.example.test/secret-token-123";
const env = { WAITLIST_WEBHOOK_URL: HOOK };
const post = (body: unknown, headers: Record<string, string> = {}) =>
  new Request("https://attic.test/api/waitlist", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });
const okHook = () => {
  const calls: { url: string; init?: RequestInit }[] = [];
  const f = async (url: string, init?: RequestInit) => { calls.push({ url, init }); return new Response("ok"); };
  return { f, calls };
};

type Body = { ok?: boolean; error?: string };
const read = async (r: Response) => (await r.json()) as Body;

let errSpy: ReturnType<typeof spyOn> | undefined;
afterEach(() => errSpy?.mockRestore());

describe("validateEmail", () => {
  test("accepts normal addresses, trimmed", () => {
    expect(validateEmail("  you@example.com ")).toBe("you@example.com");
    expect(validateEmail("a.b+tag@sub.example.co")).toBe("a.b+tag@sub.example.co");
  });
  test("rejects junk", () => {
    for (const bad of [undefined, 42, "", "you", "you@", "@example.com", "you@example", "you@@example.com", "a b@example.com", "you@-x.com", "<x>@example.com", "x@" + "a".repeat(250) + ".com"]) {
      expect(validateEmail(bad)).toBeNull();
    }
  });
});

describe("POST /api/waitlist", () => {
  test("valid email is forwarded to the webhook and only then reported saved", async () => {
    const { f, calls } = okHook();
    const r = await handleWaitlist(post({ email: "you@example.com" }), env, f);
    expect(r.status).toBe(200);
    expect(await read(r)).toEqual({ ok: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(HOOK);
    const sent = JSON.parse(String(calls[0]!.init!.body));
    expect(sent.email).toBe("you@example.com");
    expect(sent.source).toBe("attic-site");
    expect(Object.keys(sent).sort()).toEqual(["createdAt", "email", "source"]);
  });

  test("invalid email: 400 with an actionable message, nothing forwarded", async () => {
    const { f, calls } = okHook();
    const r = await handleWaitlist(post({ email: "nope" }), env, f);
    expect(r.status).toBe(400);
    expect((await read(r)).error).toContain("valid email");
    expect(calls).toHaveLength(0);
  });

  test("honeypot filled: same 200 a person gets, but nothing forwarded", async () => {
    const { f, calls } = okHook();
    const r = await handleWaitlist(post({ email: "bot@example.com", website: "http://spam" }), env, f);
    expect(r.status).toBe(200);
    expect(calls).toHaveLength(0);
  });

  test("no webhook (or a non-https one) is an honest 503, never a fake success", async () => {
    for (const e of [{}, { WAITLIST_WEBHOOK_URL: "" }, { WAITLIST_WEBHOOK_URL: "http://insecure.test/x" }]) {
      const { f, calls } = okHook();
      const r = await handleWaitlist(post({ email: "you@example.com" }), e, f);
      expect(r.status).toBe(503);
      const b = await read(r);
      expect(b.ok).toBe(false);
      expect(b.error).toContain("Nothing was submitted");
      expect(calls).toHaveLength(0);
    }
  });

  test("webhook failure or network error is a 502; logs never contain the email or the webhook secret", async () => {
    errSpy = spyOn(console, "error").mockImplementation(() => {});
    const bad = [async () => new Response("no", { status: 500 }), async () => { throw new Error(`connect failed ${HOOK}`); }];
    for (const f of bad) {
      const r = await handleWaitlist(post({ email: "private@example.com" }), env, f);
      expect(r.status).toBe(502);
      expect((await read(r)).ok).toBe(false);
    }
    const logged = errSpy.mock.calls.flat().join(" ");
    expect(logged).toContain("HTTP 500");
    expect(logged).not.toContain("private@example.com");
    expect(logged).not.toContain("secret-token-123");
  });

  test("method, content type, size and shape are checked", async () => {
    const { f } = okHook();
    const get = await handleWaitlist(new Request("https://attic.test/api/waitlist"), env, f);
    expect(get.status).toBe(405);
    expect(get.headers.get("allow")).toBe("POST");
    expect((await handleWaitlist(post("email=a@b.co", { "content-type": "application/x-www-form-urlencoded" }), env, f)).status).toBe(415);
    expect((await handleWaitlist(post({ email: "you@example.com", pad: "x".repeat(MAX_BODY_BYTES) }), env, f)).status).toBe(413);
    expect((await handleWaitlist(post("{not json"), env, f)).status).toBe(400);
    expect((await handleWaitlist(post([1, 2]), env, f)).status).toBe(400);
  });

  test("responses are JSON and not cacheable", async () => {
    const r = await handleWaitlist(post({ email: "x" }), env, okHook().f);
    expect(r.headers.get("content-type")).toContain("application/json");
    expect(r.headers.get("cache-control")).toBe("no-store");
  });
});
