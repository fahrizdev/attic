import { describe, expect, test } from "bun:test";

// Pure logic is loaded straight from the HTML (marked blocks), so these tests can't drift from what the UI runs.
const read = (p: string) => Bun.file(new URL(p, import.meta.url)).text();
const block = (html: string, tag: string) => html.match(new RegExp(`// <${tag}>([\\s\\S]*?)// </${tag}>`))![1]!;
const chat = await read("./src/chat.html");
const dash = await read("./src/dashboard.html");
const site = await read("./site/index.html");

const { onboardTiers, envSnippet, SAMPLE_PROMPT, cleanKey, explainKeyFailure, explainSaveFailure } = new Function(
  block(chat, "onboard") + "; return { onboardTiers, envSnippet, SAMPLE_PROMPT, cleanKey, explainKeyFailure, explainSaveFailure };",
)();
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
    const onb = chat.slice(chat.indexOf("function openWelcome"), chat.indexOf("const MARK_SVG"));
    expect(onb).toContain("Groq API key");
    expect(onb).toContain("setupCheck({ ollama:");
    for (const p of ["Gemini", "Cerebras", "Anthropic", "OPENAI_API_KEY"]) expect(onb).not.toContain(p);
  });
});

describe("first-run welcome: one screen, a real key test, a way out of every failure", () => {
  const onb = chat.slice(chat.indexOf("// ---------- first-run onboarding"), chat.indexOf("const MARK_SVG"));
  test("the key is checked with a real test message, not just a model list", () => {
    expect(onb).toContain("/api/test-connection");
    expect(onb).toContain("window.attic.testKey");
    expect(onb).not.toContain("setupCheck({ groq:");
  });
  test("the only required step is the key: no multi-step wizard, no Skip chain", () => {
    expect(onb).not.toContain('"Local: Ollama"');
    expect(onb).not.toContain("go(1)");
    expect(onb.match(/form\.onsubmit/g)?.length).toBe(1);
  });
  test("saving happens only after the key passed, and the first message only after saving", () => {
    const test = onb.indexOf("await testGroqKey(key)"), save = onb.indexOf("window.attic.saveSettings"), send = onb.indexOf("await done()");
    expect(test).toBeGreaterThan(0);
    expect(save).toBeGreaterThan(test);
    expect(send).toBeGreaterThan(save);
    expect(onb).toMatch(/if \(!r\.ok\) \{[^}]*return;/); // a failed test returns before saving
  });
  test("offline, empty and failed-save cases are handled before or instead of continuing", () => {
    expect(onb).toContain("navigator.onLine === false");
    expect(onb).toContain('explainKeyFailure({ code: "empty" })');
    expect(onb).toContain("explainSaveFailure(res.error)");
  });
  test("a saved key that no longer starts the proxy reopens the screen in repair mode, not silent mock mode", () => {
    expect(onb).toContain("st.safeMode");
    expect(onb).toContain('mode = "repair"');
  });
  test("a failed first message offers Try again and Fix my key; the demo badge shows only on all-mock tiers", () => {
    expect(chat).toContain('"Try again"');
    expect(chat).toContain('"Fix my key"');
    expect(chat).toContain("tiers.every((t) => isMock(t.provider))");
  });
  test("the app is hidden until settings are known (no flash of chat before setup), with a timeout so it can never stay hidden", () => {
    expect(chat).toContain('<body class="booting">');
    expect(chat).toContain("body.booting .app { visibility: hidden; }");
    expect(chat).toMatch(/setTimeout\(\(\) => document\.body\.classList\.remove\("booting"\), \d+\)/);
  });
  test("it uses the site's theme tokens (paper, ink, amber, blue, serif headline)", () => {
    const css = chat.slice(chat.indexOf("#welcome {"), chat.indexOf(".demobadge"));
    for (const t of ["#f5f2eb", "#15171c", "#eea52a", "#3047d6", "Iowan Old Style", "Hanken Grotesk", "JetBrains Mono"]) expect(css).toContain(t);
    for (const t of ["#f5f2eb", "#15171c", "#eea52a", "#3047d6"]) expect(site).toContain(t); // and the site still has them
    expect(css).toContain("prefers-reduced-motion");
  });
  test("cleanKey strips what people paste around a key", () => {
    for (const raw of ["gsk_abc123", "  gsk_abc123\n", '"gsk_abc123"', "'gsk_abc123'", "GROQ_API_KEY=gsk_abc123", 'export GROQ_API_KEY="gsk_abc123"', "Bearer gsk_abc123", "Authorization: Bearer gsk_abc123", "gsk_ab c123"]) {
      expect(cleanKey(raw)).toBe("gsk_abc123");
    }
    expect(cleanKey("")).toBe("");
    expect(cleanKey(null)).toBe("");
    expect(cleanKey("x".repeat(900)).length).toBe(500);
  });
  test("every key failure says what happened and what to do", () => {
    for (const code of ["empty", "rejected", "offline", "timeout", "rate_limited", "proxy", "other", undefined]) {
      const f = explainKeyFailure({ code }, "gsk_x", true);
      expect(f.msg.length).toBeGreaterThan(5);
      expect(f.fix.length).toBeGreaterThan(5);
    }
    expect(explainKeyFailure({ code: "rejected" }, "sk-wrong", true).msg).toContain("doesn't look like a Groq key");
    expect(explainKeyFailure({ code: "rejected" }, "gsk_old", true).msg).toContain("rejected");
    expect(explainKeyFailure({ code: "offline" }, "gsk_x", true).fix).toContain("internet");
    expect(explainKeyFailure({ code: "rate_limited" }, "gsk_x", true).fix).toContain("probably fine");
    expect(explainKeyFailure({ code: "proxy" }, "gsk_x", true).fix).toContain("Quit Attic");
    expect(explainKeyFailure({ code: "proxy" }, "gsk_x", false).fix).toContain("bun start");
  });
  test("save failures are explained, and the second line of the main process becomes the fix", () => {
    expect(explainSaveFailure("Secure key storage isn't available on this system, so keys can't be saved.").fix).toContain("Ollama");
    expect(explainSaveFailure("Groq doesn't offer: openai/gpt-oss-20b.").fix).toContain("retired");
    expect(explainSaveFailure("proxy did not start in time\nNothing was changed: your previous settings are still in use.")).toEqual({
      msg: "proxy did not start in time",
      fix: "Nothing was changed: your previous settings are still in use.",
    });
    expect(explainSaveFailure("").msg.length).toBeGreaterThan(5);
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
  test("smoke runs use the mock keychain, never the real login keychain (no access prompts)", async () => {
    const main = await read("./app/main.cjs");
    expect(main).toContain('if (SMOKE) app.commandLine.appendSwitch("use-mock-keychain")');
    expect(main).toMatch(/ATTIC_USER_DATA \|\| \(SMOKE \? fs\.mkdtempSync/);
  });

  test("the Mac app is ad-hoc signed, never left unsigned (unsigned = macOS says \"damaged\")", async () => {
  const mac = JSON.parse(await read("./package.json")).build.mac;
  expect(mac.identity).toBe("-");
  expect(site).not.toContain("right-click Attic and choose Open");
  expect(site).toContain("Open Anyway");
});

test("Download for Mac points at the DMG name electron-builder produces", async () => {
    const pkg = JSON.parse(await read("./package.json"));
    const name = pkg.build.dmg.artifactName.replace("${ext}", "dmg");
    const url = `https://github.com/fahrizdev/attic/releases/latest/download/${name}`;
    const links = [...site.matchAll(/href="(https:\/\/github\.com\/fahrizdev\/attic\/releases[^"]*)"/g)].map((m) => m[1]);
    expect(links.length).toBeGreaterThan(0);
    for (const l of links) expect(l).toBe(url);
  });
  test("Terminal install command points at a script the site actually serves", async () => {
    expect(site).toContain('<code id="installCmd" aria-labelledby="term-l">curl -fsSL https://attic-pi.vercel.app/install.sh | bash</code>');
    expect(site).toContain('data-copy="installCmd"');
    expect((await read("./site/install.sh")).startsWith("#!/usr/bin/env bash")).toBe(true);
  });
  test("Gatekeeper help covers Sequoia's Open Anyway flow and the xattr fallback", () => {
    expect(site).toContain("macOS says it can't open Attic?");
    expect(site).toContain("Open Anyway");
    expect(site).toContain("xattr -cr /Applications/Attic.app");
    expect(site).not.toMatch(/right-click (it|Attic) and choose Open/);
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

describe("theme tokens: one shared palette across both UIs", () => {
  const tokenBlock = (html: string) => html.match(/\/\* <tokens>[\s\S]*?\/\* <\/tokens> \*\//)![0];
  // The first-run welcome deliberately matches the marketing site, so its palette lives in its own marked block.
  const welcomeBlock = /\/\* <welcome-palette>[\s\S]*?\/\* <\/welcome-palette> \*\//;
  const strip = (html: string) => html.replace(tokenBlock(html), "").replace(welcomeBlock, "");
  const main = Bun.file(new URL("./app/main.cjs", import.meta.url)).text();

  test("chat and dashboard carry an identical token block", () => {
    expect(tokenBlock(chat)).toBe(tokenBlock(dash));
  });
  for (const [name, html] of [["chat.html", chat], ["dashboard.html", dash]] as const) {
    test(`${name}: no raw colors outside the token block`, () => {
      const rest = strip(html).replace(/white-space/g, "");
      expect(rest.match(/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(|(?<![-\w])(white|black)(?![-\w])/g) ?? []).toEqual([]);
    });
    test(`${name}: every var(--x) is defined`, () => {
      const defined = new Set([...html.matchAll(/(--[a-z0-9-]+)\s*:/g)].map((m) => m[1]));
      const used = [...strip(html).matchAll(/var\((--[a-z0-9-]+)/g)].map((m) => m[1]!);
      expect(used.filter((u) => !defined.has(u))).toEqual([]);
    });
  }

  const tok = (n: string) => tokenBlock(chat).match(new RegExp(`${n}:\\s*([^;]+);`))![1]!.trim();
  const rgb = (c: string): [number, number, number, number] => {
    const h = c.match(/^#([0-9a-f]{6})$/i);
    if (h) return [0, 2, 4].map((i) => parseInt(h[1]!.slice(i, i + 2), 16)).concat(1) as [number, number, number, number];
    const m = c.match(/rgba\((\d+),(\d+),(\d+),([\d.]+)\)/)!;
    return [+m[1]!, +m[2]!, +m[3]!, +m[4]!];
  };
  const over = (fg: string, bg: string) => {
    const [r, g, b, a] = rgb(fg), B = rgb(bg);
    return [r * a + B[0] * (1 - a), g * a + B[1] * (1 - a), b * a + B[2] * (1 - a)];
  };
  const lum = (c: number[]) => { const f = (v: number) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(c[0]!) + 0.7152 * f(c[1]!) + 0.0722 * f(c[2]!); };
  const ratio = (fg: string, bg: string) => { const [a, b] = [lum(over(fg, bg)), lum(rgb(bg).slice(0, 3))].sort((x, y) => y - x); return (a! + 0.05) / (b! + 0.05); };

  test("text tokens meet WCAG AA (4.5:1) on every surface they sit on", () => {
    const surfaces = ["--bg", "--side", "--elev"].map(tok);
    for (const fg of ["--ink", "--ink-soft", "--muted", "--ok", "--bad", "--warn", "--m0", "--m1", "--m2", "--m3", "--m4"])
      for (const bg of surfaces) expect({ fg, bg, r: ratio(tok(fg), bg) >= 4.5 }).toEqual({ fg, bg, r: true });
  });
  test("muted text stays readable on the user-message pill and ink on the primary button", () => {
    expect(ratio(tok("--muted"), tok("--pill"))).toBeGreaterThanOrEqual(4.3);
    expect(ratio(tok("--on-ink"), tok("--ink"))).toBeGreaterThanOrEqual(4.5);
  });
  test("focus ring and timeline bars meet the 3:1 non-text contrast", () => {
    expect(ratio(tok("--line-focus"), tok("--bg"))).toBeGreaterThanOrEqual(3);
    expect(ratio(tok("--line-focus"), tok("--elev"))).toBeGreaterThanOrEqual(3);
    expect(ratio(tok("--seg0"), tok("--elev"))).toBeGreaterThanOrEqual(3);
  });
  test("the Electron window background matches --bg (no white flash)", async () => {
    expect(await main).toContain(`backgroundColor: "${tok("--bg")}"`);
  });
});
