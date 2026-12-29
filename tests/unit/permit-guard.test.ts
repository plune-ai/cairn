import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import type { APIRequestContext } from "@playwright/test";
import { permitUses, type Permit } from "../../src/knowledge/permits.js";
import { installWriteGuard } from "../../src/validate/write-guard.js";

// #387: the guard module as a run writes it, loaded here with a stand-in for the browser's Fetch interception and with
// Playwright's own API request contexts. The same with a real browser: tests/integration/validate-write-guard.test.ts.

const require = createRequire(import.meta.url);
const HOST = "https://shop.example.com";
const permit = (change: Partial<Permit> = {}): Permit => ({ id: "pay-order", action: "pay", host: HOST, requests: ["POST /orders"], data: "", uses: 1, expiresAt: "2999-01-01T00:00:00Z", ...change });

/** Playwright with no browser: the API contexts are the real ones, `test.extend` gives the guard's fixtures back. */
const STAND_IN = `const real = require(${JSON.stringify(require.resolve("@playwright/test"))});
const type = () => ({ name: () => 'chromium', launch: async () => exports.browser, connect: async () => exports.browser, connectOverCDP: async () => exports.browser });
exports.chromium = type(); exports.firefox = type(); exports.webkit = type();
exports.request = { newContext: (o) => real.request.newContext(o) };
exports.test = { extend: (fixtures) => fixtures };
exports.browser = undefined;
`;

interface Paused {
  requestId: string;
  request: { method: string; url: string; headers: Record<string, string>; postData?: string; postDataEntries?: { bytes?: string }[]; hasPostData?: boolean };
  resourceType: string;
  redirectedRequestId?: string;
}
interface Fixtures {
  cairnWriteCheck: [(f: Record<string, unknown>, use: () => Promise<void>) => Promise<void>, unknown];
  request: (f: object, use: (r: APIRequestContext) => Promise<void>) => Promise<void>;
  context: (f: { context: unknown }, use: (c: unknown) => Promise<void>) => Promise<void>;
}
interface Guard {
  /** What the guard does with a request the browser is about to send. */
  browser: (change?: Partial<Paused["request"]>, more?: Partial<Paused>) => Promise<"sent" | "stopped">;
  request: { newContext: (o?: object) => Promise<APIRequestContext> };
  /** Runs `body` as a test; the error the guard fails it with, or undefined. */
  test: (body: () => Promise<unknown>, fixtures?: Record<string, unknown>) => Promise<string | undefined>;
  fixtures: Fixtures;
}

let dir: string;
let n = 0;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "cairn-permit-guard-"));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

async function load(permits: Permit[] | undefined, origins = [HOST]): Promise<Guard> {
  const pwFile = join(dir, `pw-${(n += 1)}.cjs`);
  await writeFile(pwFile, STAND_IN, "utf8");
  await installWriteGuard(dir, origins, pwFile, false, false, permits);
  const file = join(dir, "write-guard.cjs");
  delete require.cache[file];
  const guard = require(file) as { test: Fixtures; request: Guard["request"] };
  const pw = require(pwFile) as { browser: unknown; chromium: { launch: () => Promise<unknown> } };
  let paused: ((e: Paused) => void) | undefined;
  const answers = new Map<string, (a: "sent" | "stopped") => void>();
  pw.browser = {
    contexts: () => [],
    newBrowserCDPSession: async () => ({
      on: (_: string, f: (e: Paused) => void) => (paused = f),
      send: async (method: string, params: { requestId?: string }) => answers.get(params.requestId ?? "")?.(method === "Fetch.failRequest" ? "stopped" : "sent"),
    }),
  };
  await pw.chromium.launch();
  const sent: string[] = [];
  return {
    browser: (change = {}, more = {}) =>
      new Promise((resolve) => {
        const requestId = `r${(n += 1)}`;
        answers.set(requestId, resolve);
        const shown = change.postData === undefined ? {} : { postDataEntries: [{ bytes: Buffer.from(change.postData).toString("base64") }] };
        paused!({ requestId, request: { method: "POST", url: `${HOST}/orders`, headers: {}, ...shown, ...change }, resourceType: "Fetch", ...more });
      }),
    request: guard.request,
    test: async (body, fixtures = {}) => {
      // the module's own list of what this worker blocked, as its worker fixture hands it over
      let own: string[] = sent;
      await (guard.test as unknown as { cairnWriteGuard: [(f: object, use: (s: string[]) => Promise<void>, w: object) => Promise<void>] }).cairnWriteGuard[0]({ browser: pw.browser }, async (s) => void (own = s), { workerIndex: 0 });
      return guard.test.cairnWriteCheck[0]({ cairnWriteGuard: own, ...fixtures }, async () => void (await body().catch(() => undefined))).then(() => undefined, (e: Error) => e.message);
    },
    fixtures: guard.test,
  };
}

describe("write guard with a permit · a browser request", () => {
  it("the permitted request goes out once, the use is on disk, and another POST of the same test is stopped", async () => {
    const guard = await load([permit()]);
    const seen: string[] = [];
    const error = await guard.test(async () => {
      seen.push(await guard.browser({ postData: "{}", hasPostData: true }));
      seen.push(await guard.browser({ url: `${HOST}/profile` }));
    });
    expect(seen).toEqual(["sent", "stopped"]);
    expect(error).toContain(`The write guard blocked POST ${HOST}/profile:`);
    expect(error).not.toContain("/orders");
    expect(await permitUses(dir)).toEqual([{ permit: "pay-order", at: expect.stringMatching(/^\d{4}-.*Z$/), method: "POST", url: `${HOST}/orders`, runId: basename(dir), step: expect.stringMatching(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/) }]);
  });
  it("the file of a use holds nothing of the request but its method and masked address", async () => {
    const guard = await load([permit({ uses: 2 })]);
    expect(await guard.browser({ headers: { authorization: "Bearer hunter2" }, postData: "card=4242", hasPostData: true })).toBe("sent");
    expect(await guard.browser({ url: `${HOST}/orders?token=hunter2` })).toBe("stopped");
    const files = await readdir(join(dir, "permits-used"));
    expect(files).toHaveLength(1);
    const text = await readFile(join(dir, "permits-used", files[0]!), "utf8");
    expect(Object.keys(JSON.parse(text) as object)).toEqual(["permit", "at", "method", "url", "runId", "step"]);
    expect(text).not.toMatch(/hunter2|4242/);
  });
  it("a second use is stopped, and the test's error says that the permit has none left", async () => {
    const guard = await load([permit()]);
    expect(await guard.test(() => guard.browser())).toBeUndefined();
    const error = await guard.test(() => guard.browser());
    expect(error).toContain(`The write guard blocked POST ${HOST}/orders (permit pay-order has no uses left (of 1))`);
  });
  it.each([["no permits", undefined], ["an empty list", []]])("%s: every write is stopped, with the message as before", async (_name, permits) => {
    const guard = await load(permits);
    expect(await guard.test(() => guard.browser())).toBe(`The write guard blocked POST ${HOST}/orders: validation sends no writes unless the run allows them (--allow-mutations).`);
    expect(await readdir(dir)).not.toContain("permits-used");
  });
  it.each<[string, Partial<Paused["request"]>, Partial<Paused>, RegExp]>([
    ["another host", { url: "https://pay.example.com/orders" }, {}, /blocked POST https:\/\/pay\.example\.com\/orders:/],
    ["another path", { url: `${HOST}/orders/1/refund` }, {}, /refund:/],
    ["another method", { method: "DELETE" }, {}, /blocked DELETE/],
    ["a 307 to another path", { url: `${HOST}/refunds` }, { redirectedRequestId: "r0" }, /redirect/],
    ["a 307 back to the permitted address", {}, { redirectedRequestId: "r0" }, /redirect/],
    ["an override header", { headers: { "X-HTTP-Method-Override": "DELETE" } }, {}, /header/],
    ["a body the browser does not show", { hasPostData: true }, {}, /cannot be read/],
    ["a body with a part the browser leaves out (a file)", { hasPostData: true, postData: "a=1", postDataEntries: [{ bytes: "YT0x" }, {}] }, {}, /cannot be read/],
    ["a body whose parts the browser does not list", { hasPostData: true, postData: "a=1", postDataEntries: undefined }, {}, /cannot be read/],
    ["_method in the body", { hasPostData: true, postData: "_method=delete" }, {}, /_method/],
  ])("%s is stopped, and no use is taken", async (_name, request, more, message) => {
    const guard = await load([permit()], [HOST, "https://pay.example.com"]);
    let got = "";
    const error = await guard.test(async () => (got = await guard.browser(request, more)));
    expect(got).toBe("stopped");
    expect(error).toMatch(message);
    expect(await permitUses(dir)).toEqual([]);
  });
  it("a beacon to the permitted address is stopped, takes no use and fails no test, as before", async () => {
    const guard = await load([permit()]);
    let got = "";
    expect(await guard.test(async () => (got = await guard.browser({}, { resourceType: "Ping" })))).toBeUndefined();
    expect(got).toBe("stopped");
    expect(await permitUses(dir)).toEqual([]);
  });
  it("a permit that expired is stopped, and the error says so", async () => {
    const guard = await load([permit({ expiresAt: "2020-01-01T00:00:00Z" })]);
    expect(await guard.test(() => guard.browser())).toContain("expired at 2020-01-01T00:00:00Z");
  });
  it("a use that cannot be written down is not given", async () => {
    const guard = await load([permit()]);
    await rm(join(dir, "permits-used"), { recursive: true });
    await writeFile(join(dir, "permits-used"), "a file where the folder was", "utf8");
    expect(await guard.test(() => guard.browser())).toMatch(/could not be recorded/);
  });
  it("the uses are kept from one validation run to the next in the same run folder", async () => {
    await (await load([permit({ uses: 2 })])).browser();
    const second = await load([permit({ uses: 2 })]);
    expect(await second.browser()).toBe("sent");
    expect(await second.browser()).toBe("stopped");
  });
  it("the first use of a run folder and the first use of a copy of it are two uses, each with a key of its own", async () => {
    const step = async (): Promise<string | undefined> => {
      expect(await (await load([permit()])).browser()).toBe("sent");
      return (await permitUses(dir))[0]?.step;
    };
    const first = await step();
    await rm(join(dir, "permits-used"), { recursive: true }); // the folder as another machine restores it
    const second = await step();
    expect(first).toEqual(expect.any(String));
    expect(second).not.toBe(first);
  });
  it("a permit whose uses an earlier run of the folder took says so when it stops a request", async () => {
    const guard = await load([permit({ uses: 1, takenBefore: 1 })]);
    await writeFile(join(dir, "permits-used", `${createHash("sha256").update("pay-order").digest("hex").slice(0, 16)}-1.json`), "{}", "utf8");
    expect(await guard.test(() => guard.browser())).toMatch(/no uses left \(of 1\); 1 taken by an earlier run in this run folder.*new run folder/);
  });
  it("workers in several processes take exactly as many uses as the permit has", async () => {
    await load([permit({ uses: 7 })]);
    const pw = `pw-${n}.cjs`;
    await writeFile(
      join(dir, "worker.cjs"),
      `const { readdirSync } = require('node:fs');
const guard = require('./write-guard.cjs'); const pw = require('./' + readdirSync(__dirname).find((f) => /^pw-/.test(f)));
let paused, sent = 0;
pw.browser = { contexts: () => [], newBrowserCDPSession: async () => ({ on: (_, f) => { paused = f; }, send: async (m, p) => { if (m === 'Fetch.continueRequest') sent += 1; } }) };
pw.chromium.launch().then(() => {
  for (let i = 0; i < 5; i += 1) paused({ requestId: 'r' + i, resourceType: 'Fetch', request: { method: 'POST', url: '${HOST}/orders', headers: {} } });
  console.log(sent);
});`,
      "utf8",
    );
    expect(await readdir(dir)).toContain(pw);
    const outs = await Promise.all([1, 2, 3].map(() => promisify(execFile)(process.execPath, [join(dir, "worker.cjs")])));
    expect(outs.reduce((sum, o) => sum + Number(o.stdout), 0)).toBe(7);
    const uses = await permitUses(dir);
    expect(uses).toHaveLength(7);
    expect(new Set(uses.map((u) => u.step)).size).toBe(7); // also for uses of the same millisecond
    expect(await permitUses(dir)).toEqual(uses);
  }, 60_000);
});

describe("write guard with a permit · an API request context", () => {
  let server: Server;
  let url: string;
  let got: { line: string; body: string; headers: IncomingMessage["headers"] }[];
  let answer: { status: number; location?: string };
  beforeEach(async () => {
    got = [];
    answer = { status: 200 };
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (d: Buffer) => (body += d.toString()));
      req.on("end", () => {
        got.push({ line: `${req.method} ${req.url}`, body, headers: req.headers });
        if (answer.status === 0) return void req.socket.destroy();
        res.writeHead(answer.status, answer.location ? { location: answer.location } : {}).end("ok");
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(() => new Promise((r) => server.close(r)));
  const lines = (): string[] => got.map((g) => g.line);
  /** A test of this worker that has begun and does not end. */
  const begin = (guard: Guard): void => void guard.test(() => new Promise(() => undefined));
  const open = async (change: Partial<Permit> = {}, options?: object): Promise<{ guard: Guard; api: APIRequestContext }> => {
    const guard = await load([permit({ host: url, uses: 5, ...change })], [url]);
    begin(guard);
    await new Promise((done) => setImmediate(done));
    return { guard, api: await guard.request.newContext(options) };
  };

  it("post() and fetch() send the permitted request with its body; reads go as before; another write is refused", async () => {
    const { api } = await open({ requests: ["POST /orders", "PUT /orders"] });
    expect((await api.post(`${url}/orders`, { data: { card: 1 } })).status()).toBe(200);
    expect((await api.fetch(`${url}/orders`, { method: "put", form: { a: "1" } })).status()).toBe(200);
    expect((await api.get(`${url}/orders`)).ok()).toBe(true);
    await expect(api.delete(`${url}/orders`)).rejects.toThrow(/write guard blocked DELETE/);
    expect(got.map((g) => `${g.line} ${g.body}`)).toEqual(['POST /orders {"card":1}', "PUT /orders a=1", "GET /orders "]);
    expect((await permitUses(dir)).map((u) => u.method)).toEqual(["POST", "PUT"]);
    await api.dispose();
  });
  it.each([307, 308, 302])("a %i answer is given back and not followed, whatever the call asks for", async (status) => {
    const { api } = await open({ requests: ["POST /orders", "POST /next"] });
    for (const location of ["/refunds", "/next", "http://127.0.0.1:1/orders"]) {
      answer = { status, location };
      expect((await api.post(`${url}/orders`, { maxRedirects: 5, data: "x" })).status()).toBe(status);
    }
    expect(lines()).toEqual(["POST /orders", "POST /orders", "POST /orders"]);
    await api.dispose();
  });
  it.each<[string, (api: APIRequestContext) => Promise<unknown>]>([
    ["a query in the address", (a) => a.post(`${url}/orders?a=1`)],
    ["a query in params", (a) => a.post(`${url}/orders`, { params: { _method: "DELETE" } })],
    ["params behind a fragment", (a) => a.post(`${url}/orders#x`, { params: "a=1" })],
    ["a relative address", (a) => a.post("/orders")],
    ["an override header", (a) => a.post(`${url}/orders`, { headers: { "X-HTTP-Method-Override": "DELETE" } })],
    ["_method in a form", (a) => a.post(`${url}/orders`, { form: { _method: "delete" } })],
    ["_method in FormData", (a) => { const f = new FormData(); f.set("_method", "delete"); return a.post(`${url}/orders`, { form: f }); }],
    ["_method in multipart", (a) => a.post(`${url}/orders`, { multipart: { _method: "delete" } })],
    ["_method in JSON", (a) => a.post(`${url}/orders`, { data: { _method: "delete" } })],
    ["_method in a buffer", (a) => a.post(`${url}/orders`, { data: Buffer.from("_method=delete") })],
  ])("%s is refused before it is sent", async (_name, call) => {
    const { api } = await open({}, { baseURL: url });
    await expect(call(api)).rejects.toThrow(/write guard blocked POST/);
    expect(got).toEqual([]);
    expect(await permitUses(dir)).toEqual([]);
    await api.dispose();
  });
  it("the address that is sent is the one that was checked", async () => {
    const { api } = await open({}, { baseURL: `${url}/elsewhere/` });
    await api.post(`http:127.0.0.1:${new URL(url).port}/orders`); // with a base address, this alone would be a path under it
    await api.post(`${url}/orders`, { url: `${url}/refunds` } as object);
    expect(lines()).toEqual(["POST /orders", "POST /orders"]);
    await api.dispose();
  });
  it("an override header set for the whole context counts too: in newContext(), in the test's options, on the browser context", async () => {
    const extraHTTPHeaders = { "X-HTTP-Method-Override": "DELETE" };
    const { api } = await open({}, { extraHTTPHeaders });
    await expect(api.post(`${url}/orders`)).rejects.toThrow(/header X-HTTP-Method-Override/);
    await api.dispose();

    const other = await open();
    let error = "";
    await other.guard.test(async () => void (await other.api.post(`${url}/orders`).catch((e: Error) => (error = e.message))), { extraHTTPHeaders });
    expect(error).toMatch(/header X-HTTP-Method-Override/);
    begin(other.guard); // the next test has none
    await new Promise((done) => setImmediate(done));
    const own = await (require("@playwright/test") as { request: Guard["request"] }).request.newContext(); // a browser context's own is not guarded yet
    const context = { request: own, pages: () => [], setExtraHTTPHeaders: async () => undefined };
    await other.guard.fixtures.context({ context }, async () => {
      await context.request.post(`${url}/orders`);
      await (context.setExtraHTTPHeaders as (h: object) => Promise<void>)(extraHTTPHeaders);
      await expect(context.request.post(`${url}/orders`)).rejects.toThrow(/header X-HTTP-Method-Override/);
    });
    expect(lines()).toEqual(["POST /orders"]);
    await own.dispose();
    await other.api.dispose();
  });
  it("the `request` fixture, whose context newContext() has guarded already, takes one use per call", async () => {
    const { guard, api } = await open();
    await guard.fixtures.request({ request: api, cairnWriteGuard: [] }, async (r) => void (await r.post(`${url}/orders`)));
    expect(lines()).toEqual(["POST /orders"]);
    expect(await permitUses(dir)).toHaveLength(1);
    await api.dispose();
  });
  it("outside a test (a beforeAll), where the test's extra headers are not known, the permitted request is refused", async () => {
    const guard = await load([permit({ host: url })], [url]);
    const api = await guard.request.newContext();
    await expect(api.post(`${url}/orders`)).rejects.toThrow(/only while a test runs/);
    await guard.test(async () => undefined);
    await expect(api.post(`${url}/orders`)).rejects.toThrow(/only while a test runs/); // the test before it has ended
    expect(got).toEqual([]);
    expect(await permitUses(dir)).toEqual([]);
    await api.dispose();
  });
  it("a use counts when the request fails, and it is not sent again", async () => {
    const { api } = await open({ uses: 1 });
    answer = { status: 0 }; // the connection is cut
    await expect(api.post(`${url}/orders`, { maxRetries: 3 })).rejects.toThrow(/socket hang up|ECONNRESET/);
    await expect(api.post(`${url}/orders`)).rejects.toThrow(/no uses left/);
    expect(lines()).toEqual(["POST /orders"]);
    await api.dispose();
  });
});
