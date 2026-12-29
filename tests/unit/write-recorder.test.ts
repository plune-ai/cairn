import { EventEmitter } from "node:events";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderRunSummary } from "../../src/agent/summary.js";
import { classifyRuns } from "../../src/validate/index.js";
import { executionReceipt } from "../../src/validate/receipt.js";
import { installWriteRecorder, leavesWriteUnread, parseWriteLog, type RecordedCall } from "../../src/validate/write-recorder.js";

const APP = "https://app.test";
/** `POST /items` at 10, or `GET /items 20-25`: sent at 20, answered at 25. */
const call = (line: string): RecordedCall => {
  const [method = "", url = "", time = ""] = line.split(" ");
  const [at, answered] = time.split("-").map(Number);
  return { test: "t", retry: 0, method, url: url.startsWith("/") ? APP + url : url, at: at!, ...(answered === undefined ? {} : { answered }) };
};
const unread = (lines: string[], times: { expectEnd?: number; hooksAt?: number } = { expectEnd: 100 }, origins = [APP]): boolean =>
  leavesWriteUnread(lines.map(call), { worker: 0, retry: 0, ...times }, origins);

describe("Validation · a write nobody read back (#415)", () => {
  it.each<[string, string[], boolean]>([
    ["saves and checks only the toast", ["GET / 1-2", "PUT /items/1 10-12"], true],
    ["reloads after the save", ["GET / 1-2", "PUT /items/1 10-12", "GET /items/1 20-25"], false],
    ["posts a form that redirects to the saved page", ["GET / 1-2", "POST /items 10-12", "GET /items/1 12-15"], false],
    ["reads the first write back but not the second", ["POST /items 10-11", "GET /items 12-13", "DELETE /items/1 20-21"], true],
    ["the read got no answer", ["PUT /items/1 10-12", "GET /items/1 20"], true],
    ["the read is of another origin", ["PUT /items/1 10-12", "GET https://cdn.test/x 20-25"], true],
    ["writes nothing", ["GET / 1-2"], false],
    ["writes only to another origin", ["POST https://stats.test/e 10-11"], false],
    ["the page's own analytics", ["POST /cdn-cgi/rum?x=1 10-11"], false],
    ["HEAD and OPTIONS are no read-backs but no writes", ["GET / 1-2", "OPTIONS /items 5-6", "HEAD /items 7-8"], false],
    ["signs in", ["POST /login 1-2"], false],
    ["signs in through an auth route", ["POST /api/auth/callback/credentials 1-2"], false],
    ["signs out", ["POST /api/sign-out 1-2"], false],
    ["asks for a token", ["POST /oauth/token 1-2"], false],
    ["makes an API key: a write, not a sign-in", ["POST /account/tokens 1-2"], true],
    ["changes a profile below /auth: a write", ["PATCH /api/auth/profile 1-2"], true],
  ])("a test that %s", (_name, lines, expected) => {
    expect(unread(lines)).toBe(expected);
  });

  it("the read must be answered before an expect ends", () => {
    const lines = ["PUT /items/1 10-12", "GET /items/1 20-25"];
    expect(unread(lines, { expectEnd: 24 })).toBe(true);
    expect(unread(lines, { expectEnd: 25 })).toBe(false);
    expect(unread(lines, {})).toBe(true); // no expect at all
  });

  it("what the after hooks send is cleanup; what another attempt sent is not this one's", () => {
    const lines = ["PUT /items/1 10-12", "GET /items/1 20-25", "DELETE /items/1 40-41"];
    expect(unread(lines, { expectEnd: 30, hooksAt: 35 })).toBe(false);
    expect(unread(lines, { expectEnd: 30 })).toBe(true);
    expect(leavesWriteUnread(["POST /x 1-2"].map(call), { worker: 0, retry: 1 }, [])).toBe(false);
  });

  it("with no origins given every origin is the run's", () => {
    expect(unread(["POST https://any.test/x 1-2"], {}, [])).toBe(true);
  });

  it("the receipt counts them, and changes no verdict", () => {
    const run = (writeNotReadBack?: boolean) => ({ title: "saves", status: "passed" as const, assertions: 1, ...(writeNotReadBack === undefined ? {} : { writeNotReadBack }) });
    const v = classifyRuns([[run(false), { ...run(false), title: "ok" }], [run(true), { ...run(false), title: "ok" }]]);
    expect(executionReceipt(v)).toMatchObject({ verdict: "passed", weakPasses: { withoutReadBack: 1 } });
    expect(renderRunSummary({ runDir: "runs/x", validation: v }).join("\n")).toContain("1 with a write not read back");
    expect(executionReceipt(classifyRuns([[run(false)]])).weakPasses).toHaveProperty("withoutReadBack", 0);
  });

  it("not measured is absent, never zero: writes blocked, or one passed test not recorded", () => {
    const passed = (title: string, writeNotReadBack?: boolean) => ({ title, status: "passed" as const, ...(writeNotReadBack === undefined ? {} : { writeNotReadBack }) });
    expect(executionReceipt(classifyRuns([[passed("a")]])).weakPasses).not.toHaveProperty("withoutReadBack");
    expect(executionReceipt(classifyRuns([[passed("a", false), passed("b")]])).weakPasses).not.toHaveProperty("withoutReadBack");
    expect(classifyRuns([[passed("a", false)], [passed("a")]]).results[0]).not.toHaveProperty("writeNotReadBack");
    expect(executionReceipt(classifyRuns([[]])).weakPasses).not.toHaveProperty("withoutReadBack");
  });
});

describe("Validation · the write recorder's module, on a stand-in for Playwright (#415)", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "recorder-"));
    vi.stubEnv("TEST_WORKER_INDEX", "3");
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  });

  /** The part of Playwright the module touches, with no browser behind it. */
  const FAKE = `
const { EventEmitter } = require('node:events');
class Api { ${"_innerFetch"}(o) { return Promise.resolve({ status: 200, o }); } post(url, o) { return this._innerFetch({ url, method: 'POST', ...o }); } }
class Browser extends EventEmitter { contexts() { return []; } open() { const c = new EventEmitter(); c.request = new Api(); this.emit('context', c); return c; } }
const type = () => ({ launch: async () => new Browser(), connect: async () => new Browser(), connectOverCDP: async () => new Browser(), launchPersistentContext: async () => new Browser().open() });
let info = { testId: 't1', retry: 0 };
module.exports = { chromium: type(), firefox: type(), webkit: type(), request: { newContext: async () => new Api() },
  setInfo(i) { info = i; }, test: { info() { if (!info) throw new Error('no test'); return info; } } };`;
  interface FakeApi { post(url: string, o?: object): Promise<{ status: number }> }
  type FakeContext = EventEmitter & { request: FakeApi };
  interface FakePw { chromium: { launch(): Promise<{ open(): FakeContext }> }; request: { newContext(): Promise<FakeApi> }; setInfo(i: unknown): void }
  const load = async (fake = FAKE) => {
    await writeFile(join(dir, "pw.cjs"), fake);
    const recorder = await installWriteRecorder(dir, join(dir, "pw.cjs"));
    const require = createRequire(join(dir, "x.cjs"));
    require(recorder.module);
    return { recorder, pw: require("./pw.cjs") as FakePw };
  };
  const request = (method: string, url: string, type: string) => ({ method: () => method, url: () => url, resourceType: () => type });
  const seenBy = (context: FakeContext, ...rs: ReturnType<typeof request>[]): void => {
    for (const r of rs) {
      context.emit("request", r);
      context.emit("response", { request: () => r });
    }
  };

  it("notes a page's writes and reads in order, and leaves out beacons, CSP reports, scripts and images", async () => {
    const { recorder, pw } = await load();
    const context = (await pw.chromium.launch()).open();
    seenBy(
      context,
      request("GET", `${APP}/`, "document"),
      request("GET", `${APP}/a.js`, "script"),
      request("POST", `${APP}/collect`, "ping"),
      request("POST", `${APP}/collect`, "beacon"),
      request("POST", `${APP}/csp`, "cspreport"),
      request("POST", `${APP}/items`, "fetch"),
      request("GET", `${APP}/logo.svg`, "image"),
      request("GET", `${APP}/items`, "xhr"),
    );
    const { calls, workers } = await recorder.read();
    expect(calls.map((c) => `${c.method} ${new URL(c.url).pathname}`)).toEqual(["GET /", "POST /items", "GET /items"]);
    expect(calls.every((c) => c.answered !== undefined && c.test === "t1")).toBe(true);
    expect([...workers]).toEqual([3]);
    expect((await readdir(dir)).filter((f) => f.startsWith("write-recorder"))).toEqual([]);
  });

  it("keeps the method, the masked URL and the time, and nothing of the body or the headers", async () => {
    const { recorder, pw } = await load();
    const secret = "9f86d081884c7d659a2feaa0c55ad015";
    await (await pw.request.newContext()).post(`https://me:pw12@app.test/reset/${secret}?token=abc`, { data: { pin: "body-4711" }, headers: { authorization: "Bearer head-0815" } });
    const text = await readFile(join(dir, "write-recorder.log"), "utf8");
    expect(text).not.toMatch(/9f86|abc|pw12|4711|0815|Bearer/);
    const { calls } = await recorder.read();
    expect(calls).toEqual([{ test: "t1", retry: 0, method: "POST", url: "https://app.test/reset/‹v›?token=‹v›", at: expect.any(Number), answered: expect.any(Number) }]);
  });

  it("a request outside a test is not noted, and is still sent", async () => {
    const { recorder, pw } = await load();
    const ctx = await pw.request.newContext();
    pw.setInfo(undefined);
    expect((await ctx.post(`${APP}/seed`)).status).toBe(200);
    expect((await recorder.read()).calls).toEqual([]);
  });

  it("in a Playwright it does not know, it records nothing and says so: no worker counts as measured", async () => {
    const { recorder, pw } = await load(FAKE.replaceAll("_innerFetch", "_other"));
    expect((await (await pw.request.newContext()).post(`${APP}/x`)).status).toBe(200);
    expect((await recorder.read()).workers.size).toBe(0);
  });

  it("in the main process, which runs no test, it does nothing", async () => {
    vi.stubEnv("TEST_WORKER_INDEX", undefined);
    const { recorder } = await load();
    expect(await recorder.read()).toEqual({ calls: [], workers: new Set() });
  });

  it("two workers' requests of one number are kept apart, and a line cut short is left out", () => {
    const line = (pid: number, test: string) => JSON.stringify({ pid, n: 1, test, retry: 0, method: "POST", url: `${APP}/x`, at: 1 });
    const { calls } = parseWriteLog([line(1, "a"), line(2, "b"), JSON.stringify({ pid: 2, answer: 1, at: 5 }), '{"pid":1,"ans'].join("\n"));
    expect(calls.map((c) => [c.test, c.answered])).toEqual([["a", undefined], ["b", 5]]);
  });
});
