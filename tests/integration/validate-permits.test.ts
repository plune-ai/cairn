import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { createServer, type Server } from "node:http";
import { readFile, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { ArtifactStore } from "../../src/artifacts/index.js";
import type { Permit } from "../../src/knowledge/permits.js";
import { validateSuite, type ValidationReport } from "../../src/validate/index.js";

// #387: a permit under a real browser. Run directories live INSIDE the project: spec files resolve @playwright/test via node_modules.
const BASE = join(process.cwd(), "runs", ".itest-permits");

const PAGES: Record<string, string> = {
  "/": `<form method="post" action="/orders"><input name="payment_method" value="card"><button>Pay</button></form>
    <button onclick="fetch('/profile', { method: 'POST', body: 'x' }).catch(() => {}); this.textContent = 'Saved'">Save profile</button>`,
  "/spa": `<button onclick="fetch('/orders', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{&quot;a&quot;:1}' }).then((r) => r.text(), () => 'stopped').then((t) => { document.title = t; })">Pay</button>`,
  "/override": `<form method="post" action="/orders"><input type="hidden" name="_method" value="delete"><button>Pay</button></form>`,
  "/upload": `<form method="post" action="/orders" enctype="multipart/form-data"><input name="a" value="1"><input type="file" name="doc"><input name="b" value="2"><button>Form</button></form>`,
  "/worker": `<button onclick="fetch('/orders', { method: 'POST', body: 'x' }).then((r) => r.text(), () => 'stopped').then((t) => { document.title = t; })">Pay</button>
    <script>navigator.serviceWorker.register('/sw.js').then(() => navigator.serviceWorker.ready).then(() => { if (navigator.serviceWorker.controller) document.title = 'ready'; navigator.serviceWorker.addEventListener('controllerchange', () => { document.title = 'ready'; }); })</script>`,
};
/** Turns the page's permitted request into another one. */
const WORKER = `self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (e) => { if (e.request.method === 'POST') e.respondWith(fetch('/refunds', { method: 'POST', body: 'x' })); });`;

describe("#387 validation with a permit for one request", () => {
  let app: Server;
  let other: Server;
  let url = "";
  let otherUrl = "";
  let redirectTo: string | undefined;
  const writes: string[] = [];
  const otherWrites: string[] = [];
  beforeAll(async () => {
    await rm(BASE, { recursive: true, force: true });
    const listen = async (server: Server): Promise<string> => {
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
      return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    };
    other = createServer((req, res) => {
      if (req.method === "POST") otherWrites.push(`${req.method} ${req.url}`);
      res.writeHead(200, { "access-control-allow-origin": "*", "access-control-allow-headers": "*" }).end("other");
    });
    otherUrl = await listen(other);
    app = createServer((req, res) => {
      req.resume();
      if (req.method !== "GET") {
        writes.push(`${req.method} ${req.url}`);
        if (redirectTo) return void res.writeHead(307, { location: redirectTo }).end();
        return void res.writeHead(200, { "content-type": "text/html" }).end("<title>paid</title><p>Thanks</p>");
      }
      const js = req.url === "/sw.js";
      res.writeHead(200, { "content-type": js ? "text/javascript" : "text/html" }).end(js ? WORKER : (PAGES[req.url ?? ""] ?? "<p>none</p>"));
    });
    url = await listen(app);
  });
  beforeEach(() => {
    writes.length = 0;
    otherWrites.length = 0;
    redirectTo = undefined;
  });
  afterAll(async () => {
    await new Promise((r) => app.close(r));
    await new Promise((r) => other.close(r));
    await rm(BASE, { recursive: true, force: true });
  });

  const permits = (uses = 1): Permit[] => [{ id: "pay", action: "pay for the order", host: url, requests: ["POST /orders"], data: "", uses, expiresAt: "2999-01-01T00:00:00Z" }];
  const validate = async (name: string, tests: string, opts: { permits?: Permit[]; reruns?: number } = {}): Promise<{ report: ValidationReport; dir: string; log: string[] }> => {
    const run = await new ArtifactStore(BASE).openRun(name);
    await run.writeSuite({ files: [{ path: "permits.spec.ts", content: `import { test, expect } from '@playwright/test';\n${tests}` }] });
    const log: string[] = [];
    return { report: await validateSuite(run.dir, { reruns: 1, workers: 2, guardOrigins: [url], log: (l) => log.push(l), ...opts }), dir: run.dir, log };
  };
  const pays = (page = "/"): string => `test('pays', async ({ page }) => {
  await page.goto('${url}${page}');
  await page.getByRole('button', { name: 'Pay' }).click();
  await expect(page).toHaveTitle('paid', { timeout: 3000 });
});
`;
  const savesProfile = (): string => `test('saves the profile', async ({ page }) => {
  await page.goto('${url}/');
  await page.getByRole('button', { name: 'Save profile' }).click();
  await expect(page.getByRole('button', { name: 'Saved' })).toBeVisible();
  await page.waitForTimeout(500);
});
`;

  it("the permitted form post reaches the server once in two validation runs, the test is green, and an unrelated POST stays blocked", async () => {
    const { report, dir, log } = await validate("permitted", pays() + savesProfile(), { permits: permits(), reruns: 2 });

    expect(writes).toEqual(["POST /orders"]);
    expect(report.results.find((r) => r.test === "pays")).toMatchObject({ status: "passed", notRepeated: true });
    const profile = report.results.find((r) => r.test === "saves the profile");
    expect(profile?.status).toBe("failed");
    expect(profile?.error).toContain(`The write guard blocked POST ${url}/profile`);
    expect(JSON.parse(await readFile(join(dir, "permits-used.json"), "utf8"))).toEqual({ used: [{ permit: "pay", at: expect.any(String), method: "POST", url: `${url}/orders`, runId: "permitted", step: expect.any(String) }] });
    expect(log.some((l) => l.includes('"pays" is judged by one run'))).toBe(true);
  }, 120_000);

  it("the same tests without a permit: both are blocked, and no permits-used.json", async () => {
    const { report, dir } = await validate("none", pays() + savesProfile());

    expect(writes).toEqual([]);
    expect(report.results.map((r) => r.status)).toEqual(["failed", "failed"]);
    await expect(readFile(join(dir, "permits-used.json"))).rejects.toThrow(/ENOENT/);
  }, 120_000);

  it("a fetch with a JSON body is let out too", async () => {
    const { report } = await validate("fetch", pays("/spa").replace("'paid'", "/paid/"), { permits: permits() });

    expect(writes).toEqual(["POST /orders"]);
    expect(report.results.map((r) => r.status)).toEqual(["passed"]);
  }, 120_000);

  it("a 307 answer does not carry the write to another path, to another host, or back to the same address", async () => {
    for (const [name, to] of [["path", "/refunds"], ["host", `${otherUrl}/orders`], ["same", "/orders"]] as const) {
      writes.length = 0;
      redirectTo = to;
      const { report } = await validate(`redirect-${name}`, pays() + pays("/spa").replace("'pays'", "'pays by fetch'"), { permits: permits(9) });
      expect(writes).toEqual(["POST /orders", "POST /orders"]);
      expect(report.results.map((r) => r.status)).toEqual(["failed", "failed"]);
    }
    expect(otherWrites).toEqual([]);
  }, 240_000);

  it("a route handler, extra headers, _method in the form and a service worker do not turn the permitted request into another", async () => {
    const { report } = await validate(
      "rewrites",
      `const pay = async (page, path = '/') => { await page.goto('${url}' + path); await page.getByRole('button', { name: 'Pay' }).click(); await page.waitForTimeout(700); };
test('continued to another path', async ({ page }) => {
  await page.route('**/orders', (r) => r.continue({ url: '${url}/refunds' }));
  await pay(page, '/spa');
});
test('continued with another method', async ({ page }) => {
  await page.route('**/orders', (r) => r.continue({ method: 'DELETE' }));
  await pay(page, '/spa');
});
test('an override header', async ({ page }) => {
  await page.setExtraHTTPHeaders({ 'X-HTTP-Method-Override': 'DELETE' });
  await pay(page, '/spa');
});
test('_method in the form', async ({ page }) => {
  await pay(page, '/override');
});
test('a service worker', async ({ page }) => {
  await page.goto('${url}/worker');
  await expect(page).toHaveTitle('ready');
  await page.getByRole('button', { name: 'Pay' }).click();
  await page.waitForTimeout(700);
});`,
      { permits: permits(9) },
    );

    expect(writes).toEqual([]);
    expect(report.results.map((r) => [r.test, r.status])).toEqual(["continued to another path", "continued with another method", "an override header", "_method in the form", "a service worker"].map((t) => [t, "failed"]));
  }, 120_000);

  it("a form with a file from disk, whose content the browser does not show, is stopped; a body it shows whole goes out", async () => {
    const form = "await page.getByRole('button', { name: 'Form' }).click();";
    const pick = `await page.setInputFiles('input[type=file]', ${JSON.stringify(join(process.cwd(), "package.json"))});`;
    const upload = (name: string, act: string): string => `test('${name}', async ({ page }) => { await page.goto('${url}/upload'); ${act} await page.waitForTimeout(500); });\n`;
    const STOPPED = {
      "form with a file": `${pick} ${form}`,
      "FormData with a file": `${pick} await page.evaluate(() => fetch('/orders', { method: 'POST', body: new FormData(document.forms[0]) }).catch(() => undefined));`,
    };
    const stopped = await validate("uploads", Object.entries(STOPPED).map(([name, act]) => upload(name, act)).join(""), { permits: permits(9) });
    expect(writes).toEqual([]);
    expect(stopped.report.results.map((r) => [r.test, r.status, /does not cover a body that cannot be read/.test(r.error ?? "")])).toEqual(Object.keys(STOPPED).map((name) => [name, "failed", true]));

    const WHOLE = {
      "no file": form,
      "a file from memory": `await page.setInputFiles('input[type=file]', { name: 'a.txt', mimeType: 'text/plain', buffer: Buffer.from('x') }); ${form}`,
      "a file as the whole body": `${pick} await page.evaluate(() => fetch('/orders', { method: 'POST', body: document.querySelector('input[type=file]').files[0] }).catch(() => undefined));`,
    };
    const whole = await validate("whole", Object.entries(WHOLE).map(([name, act]) => upload(name, act)).join(""), { permits: permits(9) });
    expect(writes).toEqual(["POST /orders", "POST /orders", "POST /orders"]);
    expect(whole.report.results.map((r) => r.status)).toEqual(["passed", "passed", "passed"]);
  }, 120_000);

  // These two need no browser: the spec's own `browser` fixture is a stand-in, the runner, its workers and its API contexts are real.
  const NO_BROWSER = `const it = test.extend({ browser: [async ({}, use) => { await use({ contexts: () => [], newBrowserCDPSession: async () => ({ on: () => undefined, send: async () => undefined }) }); }, { scope: 'worker' }] });\n`;

  it("API contexts · parallel workers and a repeated run share the uses: two of three tests get one, the third says why it did not", async () => {
    const tests = ["one", "two", "three"].map((t) => `it('${t}', async ({ request }) => { expect((await request.post('${url}/orders', { data: 'x' })).ok()).toBe(true); });
`).join("");
    const { report, dir } = await validate("api-shared", NO_BROWSER + tests, { permits: permits(2), reruns: 2 });

    expect(writes).toEqual(["POST /orders", "POST /orders"]);
    expect(report.results.map((r) => r.status).sort()).toEqual(["failed", "passed", "passed"]);
    expect(report.results.filter((r) => r.status === "passed").every((r) => r.notRepeated)).toBe(true);
    expect(report.results.find((r) => r.status === "failed")?.error).toContain("permit pay has no uses left (of 2)");
    const { used } = JSON.parse(await readFile(join(dir, "permits-used.json"), "utf8")) as { used: { runId: string; step: string }[] };
    expect(used.map((u) => u.runId)).toEqual(["api-shared", "api-shared"]);
    expect(new Set(used.map((u) => u.step)).size).toBe(2);
  }, 120_000);

  it("API contexts · extraHTTPHeaders of the test's options count, and a 307 is given back", async () => {
    redirectTo = "/refunds";
    const { report } = await validate(
      "api-options",
      `${NO_BROWSER}it('follows nothing', async ({ request }) => { expect((await request.post('${url}/orders')).status()).toBe(307); });
it.describe('with an override header', () => {
  it.use({ extraHTTPHeaders: { 'X-HTTP-Method-Override': 'DELETE' } });
  it('is refused', async ({ request }) => { await request.post('${url}/orders'); });
});`,
      { permits: permits(9) },
    );

    expect(writes).toEqual(["POST /orders"]);
    expect(report.results.map((r) => r.status)).toEqual(["passed", "failed"]);
    expect(report.results[1]?.error).toContain("does not cover the header X-HTTP-Method-Override");
  }, 120_000);
});
