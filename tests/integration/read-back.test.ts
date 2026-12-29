import { createServer, type Server } from "node:http";
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseApiFlows, renderFlowFixture, withFlowFixture } from "../../src/api/flows.js";
import { ArtifactStore } from "../../src/artifacts/index.js";
import { validateSuite, type ValidateOptions } from "../../src/validate/index.js";
import { executionReceipt } from "../../src/validate/receipt.js";

// Inside the project: spec files resolve @playwright/test via node_modules.
const BASE = join(process.cwd(), "runs", ".itest-read-back");
const PAGE = `<h1>Item</h1><p id="t"></p><button onclick="fetch('/items/1', { method: 'PUT', body: 'x' }).then(() => { t.textContent = 'Saved!'; })">Save</button>
<form method="post" action="/items"><button>Create</button></form>`;

describe("Validation · writes nobody read back, in a real Playwright run (#415)", () => {
  let server: Server;
  let url = "";
  beforeAll(async () => {
    await rm(BASE, { recursive: true, force: true });
    server = createServer((req, res) => {
      if (req.method === "POST" && req.url === "/items") return res.writeHead(303, { location: "/items/1" }).end();
      res.setHeader("content-type", req.url === "/api" ? "application/json" : "text/html");
      res.end(req.url === "/api" ? '{"id":"1"}' : PAGE);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const addr = server.address();
    url = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
  });
  afterAll(async () => {
    await new Promise((r) => server.close(r));
    await rm(BASE, { recursive: true, force: true });
  });

  const validate = async (id: string, content: string, opts: ValidateOptions = {}, fixture?: string) => {
    const run = await new ArtifactStore(BASE).openRun(id);
    const suite = { files: [{ path: "a.spec.ts", content }] };
    await run.writeSuite(fixture === undefined ? suite : withFlowFixture(suite, fixture));
    const v = await validateSuite(run.dir, { reruns: 1, workers: 2, guardOrigins: [url], allowWrites: true, ...opts });
    expect((await readdir(run.dir)).filter((f) => f.startsWith("write-recorder"))).toEqual([]);
    return { v, unread: Object.fromEntries(v.results.map((r) => [r.test, r.writeNotReadBack])) };
  };

  const apiSpec = (from = "@playwright/test") => `import { test, expect } from '${from}';
const base = '${url}';`;

  // no page fixture, so no browser is needed
  it("through the request fixture: only a write with no read and expect after it counts", { timeout: 120_000 }, async () => {
    const { v, unread } = await validate("api", `${apiSpec()}
test('only the answer', async ({ request }) => { expect((await request.put(base + '/items/1')).ok()).toBe(true); });
test('read back', async ({ request }) => { await request.put(base + '/items/1'); expect((await request.get(base + '/api')).ok()).toBe(true); });
test('read, no expect after', async ({ request }) => { expect((await request.put(base + '/items/1')).ok()).toBe(true); await request.get(base + '/api'); });
test('reads only', async ({ request }) => { expect((await request.get(base + '/api')).ok()).toBe(true); });
test.describe('cleans up', () => {
  test.afterEach(async ({ request }) => { await request.delete(base + '/items/1'); });
  test('in a hook', async ({ request }) => { await request.put(base + '/items/1'); expect((await request.get(base + '/api')).ok()).toBe(true); });
});`);
    expect(v.greenRatio).toBe(1);
    expect(unread).toEqual({ "only the answer": true, "read back": false, "read, no expect after": true, "reads only": false, "in a hook": false });
    expect(executionReceipt(v)).toMatchObject({ verdict: "passed", weakPasses: { withoutReadBack: 2 } });
  });

  it("the setup and cleanup of an API flow are not the test's writes", { timeout: 120_000 }, async () => {
    const flows = parseApiFlows(JSON.stringify({ version: 1, flows: [{ name: "item", steps: [{ method: "POST", path: "/api", capture: { id: "/id" } }], returns: ["id"], cleanup: [{ method: "DELETE", path: "/api" }] }] }));
    const fixture = renderFlowFixture(flows, { baseUrl: url, allowMutationsFor: url });
    const spec = `${apiSpec("./api-flows.fixture")}
test('uses the flow', async ({ item }) => { expect(item.id).toBe('1'); });
test('uses the flow and writes', async ({ item, request }) => { expect((await request.put(base + '/items/' + item.id)).ok()).toBe(true); });`;
    const { v, unread } = await validate("flows", spec, { flowsFixture: true }, fixture);
    expect(v.greenRatio).toBe(1);
    expect(unread).toEqual({ "uses the flow": false, "uses the flow and writes": true });
  });

  it("with writes blocked nothing is measured, and the receipt has no such key", { timeout: 120_000 }, async () => {
    // the write guard of a page suite opens a browser; that of a desktop suite waits for its fixture, which this has none of
    const { v } = await validate("guarded", `${apiSpec()}
test('no request', async () => { expect(1).toBe(1); });`, { allowWrites: false, appFile: join(BASE, "none.json") });
    expect(executionReceipt(v).weakPasses).not.toHaveProperty("withoutReadBack");
  });

  it("in a browser: a toast alone counts, a reload with an expect does not, nor does a form that redirects", { timeout: 120_000 }, async () => {
    const { v, unread } = await validate("browser", `${apiSpec()}
test('toast', async ({ page }) => { await page.goto(base + '/items/1'); await page.getByRole('button', { name: 'Save' }).click(); await expect(page.getByText('Saved!')).toBeVisible(); });
test('reload', async ({ page }) => { await page.goto(base + '/items/1'); await page.getByRole('button', { name: 'Save' }).click(); await expect(page.getByText('Saved!')).toBeVisible(); await page.reload(); await expect(page.getByRole('heading', { name: 'Item' })).toBeVisible(); });
test('form', async ({ page }) => { await page.goto(base + '/new'); await page.getByRole('button', { name: 'Create' }).click(); await expect(page).toHaveURL(base + '/items/1'); });`);
    expect(v.greenRatio).toBe(1);
    expect(unread).toEqual({ toast: true, reload: false, form: false });
  });
});
