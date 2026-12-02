import { describe, expect, test } from "bun:test";

// Pure logic is loaded straight from the HTML (marked blocks), so these tests can't drift from what the UI runs.
const read = (p: string) => Bun.file(new URL(p, import.meta.url)).text();
const block = (html: string, tag: string) => html.match(new RegExp(`// <${tag}>([\\s\\S]*?)// </${tag}>`))![1]!;
const chat = await read("./src/chat.html");
const dash = await read("./src/dashboard.html");
const site = await read("./site/index.html");

const { onboardTiers, envSnippet, SAMPLE_PROMPT } = new Function(block(chat, "onboard") + "; return { onboardTiers, envSnippet, SAMPLE_PROMPT };")();
const { targetOf, providerMap, groupRuns, stepOutcome, receiptOf, SAMPLE_RUN } = new Function(
  block(dash, "runs") + "; return { targetOf, providerMap, groupRuns, stepOutcome, receiptOf, SAMPLE_RUN };",
)();
const { WL_EMAIL, waitlistMessage } = new Function(block(site, "waitlist") + "; return { WL_EMAIL, waitlistMessage };")();

describe("guided onboarding: which tiers get saved", () => {
  const models = [{ name: "qwen2.5:14b" }, { name: "llama3.2:latest" }];
  test("both checks pass: Ollama ($0, local) first, Groq strong last", () => {
    const r = onboardTiers({ ollamaOk: true, ollamaModel: "llama3.2", groqOk: true, groqModel: "openai/gpt-oss-120b" });
    expect(r.tiers).toEqual([{ provider: "ollama", model: "llama3.2" }, { provider: "groq", model: "openai/gpt-oss-120b" }]);
    expect(r.note).toContain("$0");
  });
  test("Groq only: cheap Groq model first; refuses a ladder of the same cheap model twice", () => {
    expect(onboardTiers({ groqOk: true, groqModel: "" }).tiers).toEqual([
      { provider: "groq", model: "openai/gpt-oss-20b" },
      { provider: "groq", model: "openai/gpt-oss-120b" },
    ]);
    expect(onboardTiers({ groqOk: true, groqModel: "openai/gpt-oss-20b" }).error).toContain("stronger");
  });
  test("Ollama only: needs a second, different model, and says there's no cloud fallback", () => {
    const r = onboardTiers({ ollamaOk: true, ollamaModel: "llama3.2", ollamaModels: models });
    expect(r.tiers).toEqual([{ provider: "ollama", model: "llama3.2" }, { provider: "ollama", model: "qwen2.5:14b" }]);
    expect(r.note).toContain("no cloud fallback");
    expect(onboardTiers({ ollamaOk: true, ollamaModel: "llama3.2", ollamaModels: [{ name: "llama3.2:latest" }] }).error).toContain("Only llama3.2");
  });
  test("nothing passed: an actionable error, no tiers", () => {
    const r = onboardTiers({});
    expect(r.tiers).toBeUndefined();
    expect(r.error).toContain("mock mode");
  });
  test("terminal snippet never contains a key, only a placeholder", () => {
    const o = { ollamaHost: "http://127.0.0.1:11434", groqKey: "gsk_REAL_KEY" };
    const s = envSnippet(o, [{ provider: "ollama", model: "llama3.2" }, { provider: "groq", model: "openai/gpt-oss-120b" }]);
    expect(s).toBe("OLLAMA_HOST=http://127.0.0.1:11434 GROQ_API_KEY=<your key> ATTIC_ALLOW_REAL=1 ATTIC_TIERS=ollama:llama3.2,groq:openai/gpt-oss-120b bun start");
    expect(s).not.toContain("gsk_REAL_KEY");
    expect(envSnippet(o, [{ provider: "ollama", model: "a" }, { provider: "ollama", model: "b" }])).not.toContain("GROQ");
  });
  test("terminal snippet keeps a non-default port so the restart lands on the same address", () => {
    const tiers = [{ provider: "ollama", model: "a" }, { provider: "ollama", model: "b" }];
    expect(envSnippet({}, tiers, "3001")).toBe("PORT=3001 ATTIC_TIERS=ollama:a,ollama:b bun start");
    expect(envSnippet({}, tiers, "3000")).toBe("ATTIC_TIERS=ollama:a,ollama:b bun start");
    expect(envSnippet({}, tiers, "")).toBe("ATTIC_TIERS=ollama:a,ollama:b bun start");
  });
  test("the sample routing check is a multi-step prompt", () => {
    expect(SAMPLE_PROMPT).toContain("then");
  });
  test("the setup UI only offers Groq and Ollama", () => {
    const onb = chat.slice(chat.indexOf("function onboardCard"), chat.indexOf("function onboardCard") + 12000);
    expect(onb).toContain("setupCheck({ ollama:");
    expect(onb).toContain("setupCheck({ groq:");
    expect(chat).toContain('fetch("/api/setup-check"');
    for (const p of ["Gemini", "Cerebras", "Anthropic", "OPENAI_API_KEY"]) expect(onb).not.toContain(p);
  });
});

describe("dashboard routing runs", () => {
  const req = (o: object = {}) => ({ id: "r1", ts: 10, status: "ok", cost_usd: 0.001, cost_complete: 1, baseline_usd: 0.004, baseline_model: "openai/gpt-oss-120b",
    tiers: [{ provider: "ollama", model: "llama3.2" }, { provider: "groq", model: "openai/gpt-oss-120b" }], ...o });
  const step = (i: number, o: object = {}) => ({ request_id: "r1", step_idx: i, chosen_model: "llama3.2", final_model: "llama3.2", attempts: 1, ...o });

  test("targets: Ollama is local and $0, Groq is cloud, mock is labelled simulated", () => {
    expect(targetOf("ollama")).toEqual({ kind: "local", label: "Ollama · local · $0" });
    expect(targetOf("groq").kind).toBe("cloud");
    expect(targetOf("mock").label).toContain("simulated");
    expect(targetOf(undefined).label).toBe("unknown");
  });
  test("groups steps under their request, in order, newest first; requests with no steps are skipped", () => {
    const runs = groupRuns([req(), req({ id: "r2", ts: 20 }), req({ id: "r3", ts: 5 })], [step(1), step(0), { ...step(0), request_id: "r2" }]);
    expect(runs.map((r: { req: { id: string } }) => r.req.id)).toEqual(["r2", "r1"]);
    expect(runs[1].steps.map((s: { step_idx: number }) => s.step_idx)).toEqual([0, 1]);
    expect(groupRuns([], [])).toEqual([]);
  });
  test("retry outcomes say how many tries, why, and where it finished", () => {
    expect(stepOutcome(step(0))).toEqual({ retried: false, text: "first try" });
    expect(stepOutcome(step(0, { escalated: 1 })).text).toBe("handed off mid-answer");
    expect(stepOutcome(step(0, { attempts: 3, retry_reason: "weak output: empty", final_model: "openai/gpt-oss-120b" }))).toEqual({
      retried: true, text: "3 tries · weak output: empty · finished on openai/gpt-oss-120b",
    });
  });
  test("receipt only when usage + prices are complete; counts local $0 steps", () => {
    const run = { req: req(), steps: [step(0), step(1, { chosen_model: "openai/gpt-oss-120b", final_model: "openai/gpt-oss-120b" })] };
    const r = receiptOf(run, providerMap(run.req, []));
    expect(r).toMatchObject({ ok: true, simulated: false, cost: 0.001, baseline: 0.004, pct: 75, localSteps: 1, steps: 2 });
    expect(r.saved).toBeCloseTo(0.003);
    for (const bad of [{ status: "error" }, { cost_complete: 0 }, { cost_usd: null }, { baseline_usd: null }]) {
      const n = receiptOf({ ...run, req: req(bad) }, {});
      expect(n.ok).toBe(false);
      expect(n.why).toStartWith("No receipt");
      expect(n.saved).toBeUndefined();
    }
  });
  test("mock runs are flagged simulated", () => {
    const run = { req: req({ tiers: [{ provider: "mock", model: "mock" }] }), steps: [step(0, { chosen_model: "mock", final_model: "mock" })] };
    expect(receiptOf(run, providerMap(run.req, [])).simulated).toBe(true);
  });
  test("the sample is clearly fake, labelled, hidden by default, and its numbers add up", () => {
    expect(SAMPLE_RUN.req.id).toBe("sample");
    const sum = SAMPLE_RUN.steps.reduce((a: number, s: { cost_usd: number }) => a + s.cost_usd, 0);
    expect(sum).toBeCloseTo(SAMPLE_RUN.req.cost_usd, 9);
    const r = receiptOf(SAMPLE_RUN, providerMap(SAMPLE_RUN.req, []));
    expect(r).toMatchObject({ ok: true, localSteps: 1, steps: 3, pct: 48 });
    expect(dash).toContain("Sample, not your data.");
    expect(dash).toMatch(/id="sampleBar" hidden/);
    expect(dash).toMatch(/let showSample = false/);
  });
  test("an empty log shows an empty state, not numbers", () => {
    expect(dash).toContain('id="runsEmpty"');
    expect(dash).toContain("No multi-step runs yet");
  });
});

describe("marketing site", () => {
  test("only Groq and Ollama as providers", () => {
    for (const p of ["Gemini", "Cerebras", "Anthropic", "OPENAI_API_KEY", "gpt-4", "claude"]) expect(site).not.toContain(p);
    expect(site).toContain("Groq");
    expect(site).toContain("Ollama");
  });
  test("no social proof or invented usage counts", () => {
    expect(site).not.toMatch(/\b\d+ tests\b/);
    expect(site).not.toMatch(/1,284|187 handoffs|trusted by|testimonial|customers|\d+\+? (users|teams|developers)/i);
    expect(site).not.toContain("tally.so");
  });
  test("link previews point at the live deploy, and setup copy uses the address the proxy binds", () => {
    expect(site).not.toContain("attic-site.vercel.app");
    expect(site).toContain('<meta property="og:url" content="https://attic-pi.vercel.app/" />');
    expect(site).toContain('<meta property="og:image" content="https://attic-pi.vercel.app/og.png" />');
    expect(site).toContain('<meta name="twitter:image" content="https://attic-pi.vercel.app/og.png" />');
    expect(site).not.toContain("localhost:3000");
    expect(site).toContain("http://127.0.0.1:3000/v1");
  });
  test("DMG limits are stated, not hidden: unsigned, Apple Silicon only", () => {
    expect(site).toContain("unsigned DMG");
    expect(site).toContain("Apple Silicon");
  });
  test("Download for Mac points at the DMG name electron-builder produces", async () => {
    const pkg = JSON.parse(await read("./package.json"));
    const name = pkg.build.dmg.artifactName.replace("${ext}", "dmg");
    const url = `https://github.com/fahrizdev/attic/releases/latest/download/${name}`;
    const links = [...site.matchAll(/href="(https:\/\/github\.com\/fahrizdev\/attic\/releases[^"]*)"/g)].map((m) => m[1]);
    expect(links.length).toBeGreaterThan(0);
    for (const l of links) expect(l).toBe(url);
  });
  test("the product preview is labelled as a sample", () => {
    expect(site).toContain("Attic · sample run");
    expect(site).toContain("not usage data");
  });
  test("waitlist form posts JSON to /api/waitlist with a hidden honeypot", () => {
    expect(site).toContain('fetch("/api/waitlist"');
    expect(site).toMatch(/<form class="wl" id="wl" novalidate>/);
    expect(site).toMatch(/<label for="wl-email"/);
    expect(site).toMatch(/name="website" tabindex="-1" autocomplete="off"/);
    expect(site).toMatch(/id="wl-msg" role="status" aria-live="polite"/);
  });
  test("client validation matches the server's", async () => {
    const { validateEmail } = await import("./api/waitlist.ts");
    for (const e of ["you@example.com", "a+b@x.co", "nope", "you@example", "a b@x.co", "x@-y.com"]) {
      expect(WL_EMAIL.test(e)).toBe(validateEmail(e) !== null);
    }
  });
  test("submission states are honest: saved only on a 2xx ok", () => {
    expect(waitlistMessage(200, { ok: true }).cls).toBe("ok");
    expect(waitlistMessage(200, null).cls).toBe("bad");
    expect(waitlistMessage(400, { error: "Enter a valid email address" }).text).toBe("Enter a valid email address");
    for (const s of [503, 404, 405]) expect(waitlistMessage(s, null).text).toContain("Nothing was submitted");
    expect(waitlistMessage(502, { ok: false }).text).toContain("try again");
    expect(waitlistMessage(0, null).text).toContain("try again"); // network error
  });
});
