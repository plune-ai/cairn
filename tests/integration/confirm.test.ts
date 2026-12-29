import { createServer, type Server } from "node:http";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { confirmReproduction, type ConfirmInput } from "../../src/validate/confirm.js";

// Inside the project: spec files resolve @playwright/test via node_modules.
const BASE = join(process.cwd(), "runs", ".itest-confirm");

/** A shop whose cart total is wrong (10) or right (20). `auth`: it answers only to that Basic Auth. */
async function shop(total: string, auth?: string, status = 200): Promise<{ url: string; hits: string[]; server: Server }> {
  const hits: string[] = [];
  const server = createServer((req, res) => {
    if (auth && req.headers.authorization !== `Basic ${Buffer.from(auth).toString("base64")}`) return res.writeHead(401, { "www-authenticate": "Basic realm=x" }).end();
    if (req.url?.startsWith("/cart")) hits.push(req.method ?? "");
    res.writeHead(status, { "content-type": "text/html" });
    res.end(`<h1>Cart</h1><p role="status">${total}</p>`);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, hits, server };
}

describe("Confirm · a real Playwright run against two servers (#392)", () => {
  let broken: Awaited<ReturnType<typeof shop>>;
  let fixed: Awaited<ReturnType<typeof shop>>;
  let locked: Awaited<ReturnType<typeof shop>>;
  beforeAll(async () => {
    await rm(BASE, { recursive: true, force: true });
    await mkdir(BASE, { recursive: true });
    [broken, fixed, locked] = [await shop("10"), await shop("20"), await shop("20", "bob:hunter2secret")];
  });
  afterAll(async () => {
    for (const s of [broken, fixed, locked]) await new Promise((r) => s.server.close(r));
    await rm(BASE, { recursive: true, force: true });
  });

  const confirm = async (name: string, body: string, over: Partial<ConfirmInput> = {}) => {
    const spec = join(BASE, `${name}.spec.ts`);
    await writeFile(spec, `import { test, expect } from '@playwright/test';\n${body}`);
    broken.hits.length = fixed.hits.length = 0;
    return confirmReproduction({ spec, beforeUrl: broken.url, afterUrl: fixed.url, repeat: 2, runsBaseDir: BASE, ...over });
  };
  const apiTest = (address: string): string => `test('total', async ({ request }) => { expect(await (await request.get('${address}')).text()).toContain('20'); });`;

  // The request fixture with writes allowed opens no browser.
  it("no browser: an absolute address goes to each side's own server", { timeout: 120_000 }, async () => {
    const { result } = await confirm("absolute", apiTest(`${broken.url}/cart`), { allowMutations: true });
    expect(result).toMatchObject({ verdict: "confirmed", test: "total", before: { state: "red" }, after: { state: "green" } });
    expect([broken.hits.length, fixed.hits.length]).toEqual([2, 2]);
  });

  it("no browser: swapped sides, a relative address, are a regression", { timeout: 120_000 }, async () => {
    const { result } = await confirm("swapped", apiTest("/cart"), { allowMutations: true, beforeUrl: fixed.url, afterUrl: broken.url });
    expect(result.verdict).toBe("regressed");
    expect([broken.hits.length, fixed.hits.length]).toEqual([2, 2]);
  });

  it("no browser: Basic Auth in an address works and is written nowhere", { timeout: 120_000 }, async () => {
    const { result, runDir } = await confirm("auth", apiTest("/cart"), { allowMutations: true, afterUrl: locked.url.replace("//", "//bob:hunter2secret@") });
    expect(result.verdict).toBe("confirmed");
    for (const e of await readdir(runDir, { recursive: true, withFileTypes: true }))
      if (e.isFile()) expect(await readFile(join(e.parentPath, e.name), "utf8"), e.name).not.toContain("hunter2secret");
  });

  it("no browser: a file that does not load, a skipped test and two tests", { timeout: 120_000 }, async () => {
    const notLoaded = await confirm("not-loaded", `import './nowhere.js';\n${apiTest("/cart")}`, { allowMutations: true });
    expect(notLoaded.result).toMatchObject({ verdict: "inconclusive", reasons: [{ reason: "not-loaded", side: "before" }, { reason: "not-loaded", side: "after" }] });
    const skipped = await confirm("skipped", apiTest("/cart").replace("test(", "test.skip("), { allowMutations: true });
    expect(skipped.result.reasons).toEqual([{ reason: "skipped", side: "before" }, { reason: "skipped", side: "after" }]);
    await expect(confirm("two", apiTest("/cart") + apiTest("/cart").replace("total", "again"), { allowMutations: true })).rejects.toThrow(/found 2/);
  });

  it("no browser: retries the test sets itself hide nothing", { timeout: 120_000 }, async () => {
    const third = (fails: string): string => `test.describe.configure({ retries: 2 });\n` + apiTest("/cart").replace("{ request }", "{ request }, info").replace("=> {", `=> { ${fails}`);
    const passes = await confirm("retried", third("if (info.retry < 2) expect(1).toBe(2);"), { allowMutations: true });
    expect(passes.result).toMatchObject({ verdict: "inconclusive", reasons: [{ reason: "unstable", side: "after" }], before: { state: "red" } });
    const always = await confirm("retried-red", third(""), { allowMutations: true });
    expect(always.result).toMatchObject({ verdict: "confirmed", before: { state: "red" } });
  });

  it("in a browser and in a request: Basic Auth goes to the side's own address only", { timeout: 120_000 }, async () => {
    const seen: string[] = [];
    const other = createServer((req, res) => {
      if (req.headers.authorization) seen.push(req.headers.authorization);
      res.writeHead(401, { "www-authenticate": "Basic realm=y", "content-type": "text/html" }).end("no");
    });
    await new Promise<void>((r) => other.listen(0, "127.0.0.1", () => r()));
    const at = `http://127.0.0.1:${(other.address() as { port: number }).port}`;
    try {
      const body = `test('total', async ({ page }) => { await page.goto('/cart'); const other = '${at}'; await page.request.fetch(other); await page.evaluate((u) => { location.href = u; }, other); await page.waitForURL(other + '/'); await page.goto('/cart'); await expect(page.getByRole('status')).toHaveText('20', { timeout: 1000 }); });`;
      const { result } = await confirm("auth-origin", body, { afterUrl: locked.url.replace("//", "//bob:hunter2secret@") });
      expect(seen).toEqual([]);
      expect(result.verdict).toBe("confirmed");
    } finally {
      await new Promise((r) => other.close(r));
    }
  });

  it("in a browser, under the write guard: every verdict", { timeout: 300_000 }, async () => {
    const page = (extra = ""): string => `test('total', async ({ page }) => { await page.goto('${broken.url}/cart'); ${extra} await expect(page.getByRole('status')).toHaveText('20', { timeout: 1000 }); });`;
    expect((await confirm("b1", page())).result.verdict).toBe("confirmed");
    expect([broken.hits.length, fixed.hits.length]).toEqual([2, 2]);
    expect((await confirm("b2", page(), { beforeUrl: fixed.url, afterUrl: broken.url })).result.verdict).toBe("regressed");
    // the page of a proxy whose server is down has no cart either
    const proxy = await shop("starting", undefined, 502);
    try {
      const down = await confirm("p1", page().replace(broken.url, ""), { beforeUrl: proxy.url });
      expect(down.result).toMatchObject({ verdict: "inconclusive", reasons: [{ reason: "environment", side: "before" }], after: { state: "green" } });
      // with writes allowed too, and a test that expects that answer is green on it
      expect((await confirm("p2", page().replace(broken.url, ""), { beforeUrl: proxy.url, allowMutations: true })).result.reasons).toEqual([{ reason: "environment", side: "before" }]);
      // the status of a frame inside the page is not the page's
      const framed = page(`await page.evaluate((src) => new Promise((done) => { const f = document.createElement('iframe'); f.onload = done; f.src = src; document.body.append(f); }), '${proxy.url}/cart');`);
      const proxied = proxy.hits.length;
      expect((await confirm("p4", framed)).result.verdict).toBe("confirmed");
      expect(proxy.hits.length).toBe(proxied + 4);
      const expected = `test('down', async ({ page }) => { expect((await page.goto('/cart'))?.status()).toBe(502); });`;
      expect((await confirm("p3", expected, { afterUrl: proxy.url })).result.verdict).toBe("confirmed");
    } finally {
      await new Promise((r) => proxy.server.close(r));
    }
    const [broken2, fixed2] = [await shop("11"), await shop("20")];
    try {
      expect((await confirm("b3", page(), { afterUrl: broken2.url })).result.verdict).toBe("fix-ineffective");
      expect((await confirm("b4", page().replace(broken.url, ""), { beforeUrl: fixed.url, afterUrl: fixed2.url })).result.verdict).toBe("not-reproduced");
    } finally {
      for (const s of [broken2, fixed2]) await new Promise((r) => s.server.close(r));
    }
    const blocked = await confirm("b5", page("await page.evaluate(() => fetch('/cart', { method: 'POST' }).catch(() => 0));"));
    expect(blocked.result.reasons).toEqual([{ reason: "write-blocked", side: "before" }, { reason: "write-blocked", side: "after" }]);
    expect([...broken.hits, ...fixed.hits]).not.toContain("POST");
  });
});
