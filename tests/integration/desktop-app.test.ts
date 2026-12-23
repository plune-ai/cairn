import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PlaywrightLibBackend } from "../../src/browser/backends/playwright-lib.js";
import { DesktopAppSchema, startDesktopApp, type DesktopApp, type RunningApp } from "../../src/browser/desktop.js";
import { makeGateway, type Observation } from "../../src/browser/index.js";
import { buildProgram } from "../../src/cli/index.js";
import { parseAriaSnapshot } from "../../src/observe/parse-aria.js";

/** #405: Playwright's own Chromium stands for the app: a window of its own, a debug port, a profile folder. */
const PAGE = `<!doctype html><title>Demo</title><body>
<button onclick="location.hash = 'settings'; document.querySelector('p').textContent = 'Saved'">Save</button><p>Clean</p>`;
/** An address observe() would fail on if it went there. */
const NOWHERE = "http://127.0.0.1:1/nowhere";

let dir: string;
let page: string;
let app: DesktopApp;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "desktop-it-"));
  await writeFile(join(dir, "demo.html"), PAGE);
  page = pathToFileURL(join(dir, "demo.html")).href;
  app = DesktopAppSchema.parse({
    exe: chromium.executablePath(),
    args: ["--headless=new", "--no-sandbox", "--no-first-run", "--remote-debugging-port={port}", "--user-data-dir={profile}", page],
  });
});
afterAll(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
beforeEach(() => {
  // the profile folders of this file only
  for (const name of ["TEMP", "TMP", "TMPDIR"]) vi.stubEnv(name, dir);
});
afterEach(() => vi.unstubAllEnvs());

const profiles = async (): Promise<string[]> => (await readdir(dir)).filter((f) => f.startsWith("cairn-app-"));
const alive = (endpoint: string): Promise<boolean> =>
  fetch(`${endpoint}/json/list`).then(
    () => true,
    () => false,
  );
const endpointOf = (b: PlaywrightLibBackend): string => (b as unknown as { app: RunningApp }).app.endpoint;
const button = (obs: Observation) => parseAriaSnapshot(obs.ariaSnapshot).find((e) => e.name === "Save")!;

/** What `cairn observe` prints. */
async function observeCli(...args: string[]): Promise<string> {
  vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-test"); // the CLI reads the whole config; nothing calls a model
  vi.stubEnv("LLM_PROFILE", "anthropic");
  vi.stubEnv("LLM_ROUTING", "");
  const out: string[] = [];
  const spy = vi.spyOn(process.stdout, "write").mockImplementation((s) => (out.push(String(s)), true));
  try {
    await buildProgram().parseAsync(["node", "cairn", "observe", ...args, "--out", join(dir, "shot.png")]);
  } finally {
    spy.mockRestore();
  }
  return out.join("");
}

describe("a desktop app that Cairn starts ({app})", () => {
  it("observe, verify, act, back to the start state, and nothing left after close", async () => {
    const backend = new PlaywrightLibBackend({ desktop: { app } });
    try {
      const first = await backend.observe({ url: NOWHERE });
      expect(first.url).toBe(page);
      expect(first.ariaSnapshot).toContain("Clean");
      expect((await backend.verify([button(first)]))[0]).toMatchObject({ count: 1, verified: true });

      expect((await backend.act({ kind: "click", ref: button(first).ref })).ok).toBe(true);
      const after = await backend.observe({});
      expect(after.url).toBe(`${page}#settings`);
      expect(after.ariaSnapshot).toContain("Saved");

      const again = await backend.observe({ url: NOWHERE });
      expect(again.url).toBe(page);
      expect(again.ariaSnapshot).toContain("Clean");

      const endpoint = endpointOf(backend);
      expect(await alive(endpoint)).toBe(true);
      expect(await profiles()).toHaveLength(1);
      await backend.close();
      expect(await alive(endpoint)).toBe(false);
      expect(await profiles()).toEqual([]);
    } finally {
      await backend.close();
    }
  });

  it("a start address with a #route is loaded again, not only scrolled to", async () => {
    const backend = new PlaywrightLibBackend({ desktop: { app: { ...app, args: [...app.args.slice(0, -1), `${page}#settings`] } } });
    try {
      await backend.act({ kind: "click", ref: button(await backend.observe({ url: NOWHERE })).ref });
      expect((await backend.observe({})).ariaSnapshot).toContain("Saved");
      expect((await backend.observe({ url: NOWHERE })).ariaSnapshot).toContain("Clean");
    } finally {
      await backend.close();
    }
  });

  it("has no write guard and no session to load or save", async () => {
    const gateway = makeGateway({ backend: "lib", desktop: { app } });
    try {
      await gateway.observe({ url: NOWHERE });
      expect(await gateway.guardWrites?.()).toBeUndefined();
      expect(() => gateway.session()).toThrow(/keeps its own session/);
    } finally {
      await gateway.close();
    }
  });

  it("an app whose port answers but cannot be attached: one line, and close still ends it", async () => {
    const script = `require("http").createServer((q, r) => r.end(q.url.startsWith("/json/list") ? '[{"type":"page"}]' : "{}")).listen({port}, "127.0.0.1")`;
    const backend = new PlaywrightLibBackend({ desktop: { app: DesktopAppSchema.parse({ exe: process.execPath, args: ["-e", script], env: { T: "s3cret" } }) } });
    try {
      const e = await backend.observe({ url: NOWHERE }).then(
        () => undefined,
        (x: Error) => x,
      );
      expect(e?.message).toMatch(/cannot attach to the app/);
      expect(e?.message).not.toMatch(/\n|s3cret/);
      const endpoint = endpointOf(backend);
      expect(await alive(endpoint)).toBe(true);
      await backend.close();
      expect(await alive(endpoint)).toBe(false);
      expect(await profiles()).toEqual([]);
    } finally {
      await backend.close();
    }
  });
});

it("cairn observe --app starts the app of the file, prints its window and leaves nothing", async () => {
  const before = await profiles();
  await writeFile(join(dir, "app.json"), JSON.stringify(app));
  const out = await observeCli("--app", join(dir, "app.json"));
  expect(out).toContain(`URL: ${page}`);
  expect(out).toMatch(/button "Save"/);
  expect(await profiles()).toEqual(before);
});

describe("a desktop app that already runs ({cdp})", () => {
  let running: RunningApp;
  beforeAll(async () => {
    running = await startDesktopApp(app);
  });
  afterAll(() => running.stop());

  it("is read and left as it was: never reloaded, never pressed, alive after detach", async () => {
    // the person's own work in the window
    const person = await chromium.connectOverCDP(running.endpoint);
    const window = person.contexts()[0]!.pages()[0]!;
    await window.getByRole("button", { name: "Save" }).click();

    const backend = new PlaywrightLibBackend({ desktop: { cdp: running.endpoint } });
    try {
      for (let i = 0; i < 2; i++) {
        const obs = await backend.observe({ url: NOWHERE });
        expect(obs.url).toBe(`${page}#settings`);
        expect(obs.ariaSnapshot).toContain("Saved");
        await expect(backend.act({ kind: "click", ref: button(obs).ref })).rejects.toThrow(/read only/);
      }
      await expect(backend.act({ kind: "navigate", url: NOWHERE })).rejects.toThrow(/read only/);
    } finally {
      await backend.close();
    }
    expect(await window.getByText("Saved").isVisible()).toBe(true);
    expect(person.contexts()[0]!.pages()).toHaveLength(1);
    await person.close();
    expect(await alive(running.endpoint)).toBe(true);
  });

  it("cairn observe --cdp prints the window and its own address", async () => {
    const out = await observeCli("--cdp", running.endpoint);
    expect(out).toContain(`URL: ${page}`);
    expect(out).toMatch(/button "Save"/);
    expect(await alive(running.endpoint)).toBe(true);
  });

  it("nothing on the port: one readable line", async () => {
    const backend = new PlaywrightLibBackend({ desktop: { cdp: "http://127.0.0.1:1" } });
    await expect(backend.observe({ url: NOWHERE })).rejects.toThrow(/^cannot attach to the app: [^\n]*$/);
    await backend.close();
  });
});
