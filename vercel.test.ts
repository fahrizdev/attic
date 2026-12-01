import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";

const root = (p: string) => new URL(p, import.meta.url).pathname;
const vercel = await Bun.file(root("./vercel.json")).json();
const ignore = (await Bun.file(root("./.vercelignore")).text()).split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
const pkg = await Bun.file(root("./package.json")).json();

describe("Vercel config", () => {
  test("static site from site/, Bun functions from api/, no framework guessing", () => {
    expect(vercel.framework).toBeNull();
    expect(vercel.bunVersion).toBe("1.x");
    expect(vercel.outputDirectory).toBe("site");
    expect(existsSync(root("./site/index.html"))).toBe(true);
    expect(existsSync(root("./api/waitlist.ts"))).toBe(true);
  });
  test("build runs a script that exists and checks the function bundles", () => {
    expect(vercel.buildCommand).toBe("bun run build:web");
    expect(pkg.scripts["build:web"]).toContain("api/waitlist.ts");
    expect(vercel.installCommand).toContain("bun install");
    expect(vercel.installCommand).toContain("ELECTRON_SKIP_BINARY_DOWNLOAD=1");
  });
  test("API responses are never cached; basic security headers on everything", () => {
    const api = vercel.headers.find((h: { source: string }) => h.source === "/api/(.*)");
    expect(api.headers).toContainEqual({ key: "Cache-Control", value: "no-store" });
    const all = vercel.headers.find((h: { source: string }) => h.source === "/(.*)").headers.map((h: { key: string }) => h.key);
    expect(all).toEqual(expect.arrayContaining(["X-Content-Type-Options", "X-Frame-Options", "Referrer-Policy"]));
  });
  test("secrets, the desktop app and the local proxy stay out of the upload", () => {
    for (const p of [".env", ".env.*", "app", "src", "*.db", "*.test.ts"]) expect(ignore).toContain(p);
    expect(ignore).toContain("!.env.example");
    expect(ignore).not.toContain("api");
    expect(ignore).not.toContain("site");
  });
  test("the only function is self-contained (no imports for the bundler to chase into ignored dirs)", async () => {
    const src = await Bun.file(root("./api/waitlist.ts")).text();
    expect(src).not.toMatch(/^import /m);
    const glob = new Bun.Glob("**/*.ts");
    expect([...glob.scanSync(root("./api"))]).toEqual(["waitlist.ts"]);
  });
});
