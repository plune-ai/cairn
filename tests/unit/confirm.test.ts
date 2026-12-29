import { createServer, type Server } from "node:http";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildProgram } from "../../src/cli/index.js";
import {
  bindAddresses,
  classifyRun,
  confirmExitCode,
  confirmReproduction,
  confirmVerdict,
  renderConfirm,
  type ConfirmInput,
  type RunOutcome,
} from "../../src/validate/confirm.js";
import { configContent, type RawTestResult, type RunSpecsOptions } from "../../src/validate/runner.js";

/** #392: `cairn confirm` - one reproduction, red before the change and green after it. */

const assertionError = (received = "10", locator = "getByRole('status')"): string =>
  `Error: \u001b[2mexpect(\u001b[22mlocator\u001b[2m).\u001b[22mtoHaveText(expected) failed\n\nLocator:  ${locator}\nExpected: "20"\nReceived: "${received}"\nTimeout:  5000ms`;
const locatorTimeout = "TimeoutError: locator.click: Timeout 5000ms exceeded.\nCall log:\n  - waiting for getByRole('button', { name: 'Pay' })";

const raw = (over: Partial<RawTestResult> = {}): RawTestResult => ({ title: "t", status: "passed", assertions: 1, ...over });
const green = classifyRun([raw()], []);
const red = classifyRun([raw({ status: "failed", error: assertionError() })], []);
const three = (r: RunOutcome): RunOutcome[] => [r, r, r];

describe("Confirm · one run", () => {
  it("green needs a pass and at least one assertion", () => {
    expect(green.state).toBe("green");
    expect(classifyRun([raw({ assertions: 0 })], [])).toMatchObject({ state: "none", reason: "no-assertion" });
    expect(classifyRun([raw({ assertions: undefined })], [])).toMatchObject({ state: "none", reason: "no-assertion" });
  });

  it("red is a failed assertion, a timeout or a script error", () => {
    expect(red).toMatchObject({ state: "red", failureClass: "assertion" });
    expect(classifyRun([raw({ status: "timedOut", error: "Test timeout of 30000ms exceeded." })], [])).toMatchObject({ state: "red", failureClass: "timeout" });
    expect(classifyRun([raw({ status: "failed", error: "TypeError: x is not a function" })], [])).toMatchObject({ state: "red", failureClass: "other" });
  });

  it("a pass on a later attempt is no evidence, a failure of every attempt is one", () => {
    expect(classifyRun([raw({ retried: true })], [])).toMatchObject({ state: "none", reason: "unstable" });
    expect(classifyRun([raw({ status: "failed", error: assertionError(), retried: true })], [])).toMatchObject({ state: "red", failureClass: "assertion" });
    const flaky = classifyRun([raw({ retried: true })], []);
    expect(confirmVerdict(three(red), three(flaky))).toEqual({ verdict: "inconclusive", reasons: [{ reason: "unstable", side: "after" }] });
    expect(confirmVerdict(three(flaky), three(green))).toEqual({ verdict: "inconclusive", reasons: [{ reason: "unstable", side: "before" }] });
  });

  it.each([502, 503, 504])("a test that failed on a page answered %s is no evidence; one that passed there is green", (documentStatus) => {
    const missing = "Error: expect(locator).toBeVisible() failed\n\nError: element(s) not found";
    expect(classifyRun([raw({ status: "failed", error: missing, documentStatus })], [])).toMatchObject({ state: "none", reason: "environment", failureClass: "environment" });
    expect(classifyRun([raw({ status: "timedOut", error: locatorTimeout, documentStatus })], [])).toMatchObject({ state: "none", reason: "environment" });
    expect(classifyRun([raw({ documentStatus })], []).state).toBe("green");
  });

  it.each([200, 404, 500, 501, 505])("a test that failed on a page answered %s is red", (documentStatus) => {
    expect(classifyRun([raw({ status: "failed", error: assertionError(), documentStatus })], []).state).toBe("red");
  });

  it.each([
    ["no result at all", [], "not-loaded"],
    ["a file that did not load", [raw({ status: "interrupted", notLoaded: true })], "not-loaded"],
    ["interrupted", [raw({ status: "interrupted" })], "not-loaded"],
    ["skipped", [raw({ status: "skipped" })], "skipped"],
    ["the app was not started", [raw({ status: "failed", error: "Error: page.goto: net::ERR_CONNECTION_REFUSED at http://127.0.0.1:1/" })], "environment"],
  ] as [string, RawTestResult[], string][])("%s is no evidence", (_name, results, reason) => {
    expect(classifyRun(results, [])).toMatchObject({ state: "none", reason });
  });

  it("a blocked write is no evidence, whether the run is red or green", () => {
    expect(classifyRun([raw({ status: "failed", error: assertionError() })], ["POST http://a/x"])).toMatchObject({ state: "none", reason: "write-blocked" });
    expect(classifyRun([raw()], ["POST http://a/x"])).toMatchObject({ state: "none", reason: "write-blocked" });
    expect(classifyRun([raw({ status: "failed", error: "Error: The write guard refuses chromium.launch() in validation" })], [])).toMatchObject({ state: "none", reason: "write-blocked" });
  });
});

describe("Confirm · the verdict", () => {
  it.each([
    ["confirmed", red, green, 0],
    ["not-reproduced", green, green, 1],
    ["fix-ineffective", red, red, 1],
    ["regressed", green, red, 1],
  ] as const)("%s", (verdict, before, after, code) => {
    expect(confirmVerdict(three(before), three(after))).toEqual({ verdict, reasons: [] });
    expect(confirmExitCode(verdict)).toBe(code);
  });

  it("inconclusive exits 5", () => expect(confirmExitCode("inconclusive")).toBe(5));

  it.each([
    ["before", [red, green, red], three(green)],
    ["after", three(red), [green, green, red]],
  ] as const)("one run that differs on the %s side is unstable: no majority vote", (side, before, after) => {
    expect(confirmVerdict(before, after)).toEqual({ verdict: "inconclusive", reasons: [{ reason: "unstable", side }] });
  });

  it("one red run and two with no result are not a red side", () => {
    const missing = classifyRun([], []);
    expect(confirmVerdict([red, missing, missing], three(green))).toEqual({ verdict: "inconclusive", reasons: [{ reason: "not-loaded", side: "before" }] });
  });

  it("a side that was not started or did not load never gives a clear verdict", () => {
    const down = classifyRun([raw({ status: "failed", error: "Error: connect ECONNREFUSED 127.0.0.1:1" })], []);
    const broken = classifyRun([raw({ status: "interrupted", notLoaded: true })], []);
    for (const none of [down, broken])
      for (const other of [red, green]) {
        expect(confirmVerdict(three(none), three(other)).verdict).toBe("inconclusive");
        expect(confirmVerdict(three(other), three(none)).verdict).toBe("inconclusive");
      }
    expect(confirmVerdict(three(down), three(broken)).reasons).toEqual([
      { reason: "environment", side: "before" },
      { reason: "not-loaded", side: "after" },
    ]);
  });

  it("no runs are no evidence", () => expect(confirmVerdict([], []).verdict).toBe("inconclusive"));

  it("red on both sides with a locator timeout proves nothing about the fix", () => {
    const stuck = classifyRun([raw({ status: "failed", error: locatorTimeout })], []);
    expect(confirmVerdict(three(stuck), three(stuck))).toEqual({ verdict: "inconclusive", reasons: [{ reason: "reproduction-not-proven" }] });
  });

  it("another received value is the same failure, another locator is not", () => {
    const value = classifyRun([raw({ status: "failed", error: assertionError("11") })], []);
    const locator = classifyRun([raw({ status: "failed", error: assertionError("10", "getByRole('alert')") })], []);
    expect(confirmVerdict(three(red), three(value)).verdict).toBe("fix-ineffective");
    expect(confirmVerdict(three(red), three(locator))).toEqual({ verdict: "inconclusive", reasons: [{ reason: "fails-differently" }] });
  });

  const plain = (expected: string, received: string): RunOutcome =>
    classifyRun([raw({ status: "failed", error: `Error: expect(received).toBe(expected) // Object.is equality\n\nExpected: ${expected}\nReceived: ${received}` })], []);

  it("another expected value is another assertion, though the first line is the same and there is no locator", () => {
    expect(confirmVerdict(three(plain("20", "10")), three(plain('"paid"', '"open"')))).toEqual({ verdict: "inconclusive", reasons: [{ reason: "fails-differently" }] });
    expect(confirmVerdict(three(plain("20", "10")), three(plain("20", "11"))).verdict).toBe("fix-ineffective");
  });

  it("an expected address that differs only in the side's origin is the same failure", () => {
    const at = (origin: string, path = "/done"): RunOutcome[] => three(plain(`"${origin}${path}"`, `"${origin}/cart"`));
    expect(confirmVerdict(at("https://old.example.com"), at("http://localhost:3000")).verdict).toBe("fix-ineffective");
    expect(confirmVerdict(at("https://old.example.com"), at("http://localhost:3000", "/paid")).verdict).toBe("inconclusive");
  });
});

describe("Confirm · the address the test opens", () => {
  const origins = ["https://old.example.com", "https://new.example.com"] as const;
  const bind = (src: string, target: string = origins[1]) => bindAddresses(src, origins, target);

  it("both origins become the side's, in every kind of string", () => {
    const b = bind("await page.goto('https://old.example.com/cart'); expect(u).toBe(\"https://new.example.com\"); f(`https://OLD.example.com:443${p}`);");
    expect(b.content).toBe("await page.goto('https://new.example.com/cart'); expect(u).toBe(\"https://new.example.com\"); f(`https://new.example.com${p}`);");
    expect(b).toMatchObject({ changed: 3, otherAt: [] });
  });

  it("an origin that only begins the same is another one", () => {
    const src = "const a = 'https://old.example.com.evil/'; const b = 'https://old.example.com:8443/'; const c = `https://old.example.com:${port}/`;";
    expect(bind(src)).toMatchObject({ content: src, changed: 0 });
  });

  it("a comment and a regular expression are not strings, and do not hide the code after them", () => {
    const src = "// 'https://old.example.com'\nconst r = /['\"`]/; await page.goto('https://old.example.com');";
    expect(bind(src)).toMatchObject({ content: src.replace("goto('https://old", "goto('https://new"), changed: 1 });
  });

  it("a relative address is bound by the config; one built at run time is not", () => {
    expect(bind("await page.goto('/cart')").relative).toBe(1);
    expect(bind("await request.get(`/items/${id}`)").relative).toBe(1);
    expect(bind("await page.goto(`${BASE}/cart`); await page.goto(BASE + '/cart'); await page.goto('about:blank')").relative).toBe(0);
  });

  it.each([
    ["goto", "x();\nawait page.goto('https://third.example.com/');"],
    ["goto over lines", "await page.goto(\n  'https://third.example.com/');"],
    ["a request", "x();\nawait page.request.post(`https://third.example.com/a`);"],
    ["a host built at run time", "x();\nawait page.goto(`https://${host}/`);"],
    ["no scheme", "x();\nawait page.goto('//third.example.com/');"],
    ["a base address of its own", "x();\ntest.use({ baseURL: 'https://third.example.com' });"],
  ])("%s to a third origin is found with its line", (_name, src) => expect(bind(src).otherAt).toEqual([2]));

  it("a third origin that is not opened is left alone", () => {
    const src = "await expect(link).toHaveAttribute('href', 'https://third.example.com/');";
    expect(bind(src)).toMatchObject({ content: src, otherAt: [] });
  });
});

describe("Confirm · the run", () => {
  let dir = "";
  let spec = "";
  const servers: Server[] = [];
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "cairn-confirm-"));
    spec = join(dir, "cart.spec.ts");
  });
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
    await rm(dir, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  const serve = async (total: string): Promise<{ url: string; hits: string[] }> => {
    const hits: string[] = [];
    const server = createServer((req, res) => {
      hits.push(req.url ?? "");
      res.end(total);
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, hits };
  };
  const calls: { side: string; opts: RunSpecsOptions }[] = [];
  /** Plays the test: opens the address that stands in the side's own copy, and expects «20» there. */
  const play = async (runDir: string, opts: RunSpecsOptions = {}): Promise<RawTestResult[]> => {
    const src = await readFile(join(runDir, "tests", "cart.spec.ts"), "utf8");
    const titles = [...src.matchAll(/^test\('([^']+)'/gm)].map((m) => m[1]!);
    if (opts.list) return titles.map((title) => ({ title, status: "failed" }));
    calls.push({ side: runDir.endsWith("before") ? "before" : "after", opts });
    const address = new URL(/goto\('([^']+)'/.exec(src)![1]!, opts.baseURL);
    try {
      const text = await (await fetch(address)).text();
      return [text === "20" ? raw({ title: titles[0]! }) : raw({ title: titles[0]!, status: "failed", error: assertionError(text) })];
    } catch {
      return [raw({ title: titles[0]!, status: "failed", error: `Error: page.goto: net::ERR_CONNECTION_REFUSED at ${address.href}` })];
    }
  };
  const confirm = async (over: Partial<ConfirmInput>) => {
    calls.length = 0;
    const said: string[] = [];
    const out = await confirmReproduction({ spec, beforeUrl: "http://a.test", afterUrl: "http://b.test", runsBaseDir: join(dir, "runs"), run: play, say: (l) => said.push(l), ...over });
    return { ...out, said: said.join("\n"), json: await readFile(join(out.runDir, "confirm.json"), "utf8") };
  };
  const writeSpec = (address: string, title = "cart keeps the discount"): Promise<void> =>
    writeFile(spec, `import { test, expect } from '@playwright/test';\ntest('${title}', async ({ page }) => {\n  await page.goto('${address}');\n});\n`);

  it("a spec with an absolute address: each side opens its own server, three times", async () => {
    const [old, fixed] = [await serve("10"), await serve("20")];
    await writeSpec(`${old.url}/cart`);
    const { result, json } = await confirm({ beforeUrl: old.url, afterUrl: fixed.url });
    expect(old.hits).toEqual(["/cart", "/cart", "/cart"]);
    expect(fixed.hits).toEqual(["/cart", "/cart", "/cart"]);
    expect(calls.map((c) => c.side)).toEqual(["before", "before", "before", "after", "after", "after"]);
    expect(result).toMatchObject({ schemaVersion: 1, verdict: "confirmed", reasons: [], test: "cart keeps the discount", repeat: 3, spec: { files: ["cart.spec.ts"], addressesChanged: 1 } });
    expect(result.before).toMatchObject({ url: `${old.url}/`, state: "red" });
    expect(result.after).toMatchObject({ url: `${fixed.url}/`, state: "green" });
    expect(JSON.parse(json)).toEqual(result);
    expect(result.spec.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("the sides swapped are a regression, not a confirmation", async () => {
    const [old, fixed] = [await serve("10"), await serve("20")];
    await writeSpec(`${old.url}/cart`);
    expect((await confirm({ beforeUrl: fixed.url, afterUrl: old.url })).result.verdict).toBe("regressed");
  });

  it("a relative address goes to each side through the config", async () => {
    const [old, fixed] = [await serve("10"), await serve("20")];
    await writeSpec("/cart");
    const { result } = await confirm({ beforeUrl: old.url, afterUrl: fixed.url, repeat: 2 });
    expect([old.hits.length, fixed.hits.length]).toEqual([2, 2]);
    expect(result).toMatchObject({ verdict: "confirmed", spec: { addressesChanged: 0 } });
  });

  it("a server that is down gives no verdict", async () => {
    const [old, fixed] = [await serve("10"), await serve("20")];
    await writeSpec("/cart");
    await new Promise((r) => servers.pop()!.close(r));
    const { result, said } = await confirm({ beforeUrl: old.url, afterUrl: fixed.url });
    expect(result).toMatchObject({ verdict: "inconclusive", reasons: [{ reason: "environment", side: "after" }], after: { state: "unclear" } });
    expect(said).toContain("after 3/3: none (environment)");
  });

  it("an address nothing binds is inconclusive, and the test does not run", async () => {
    await writeFile(spec, "test('t', async ({ page }) => { await page.goto(process.env.BASE!); });");
    const { result } = await confirm({});
    expect(result).toMatchObject({ verdict: "inconclusive", reasons: [{ reason: "address-not-bound" }], before: { state: "unclear", runs: [] } });
    expect(calls).toEqual([]);
  });

  it("the write guard is on for both sides, unless writes are allowed", async () => {
    await writeSpec("/cart");
    await confirm({});
    expect(calls).toHaveLength(6);
    for (const { opts } of calls) expect(opts).toMatchObject({ allowWrites: false, guardOrigins: ["http://a.test", "http://b.test"] });
    await confirm({ allowMutations: true });
    expect(calls.every((c) => c.opts.allowWrites === true)).toBe(true);
  });

  it("the blocked writes of one run are not those of the next", async () => {
    await writeSpec("/cart");
    const { result, said } = await confirm({
      run: async (_dir, opts = {}) => {
        if (opts.list) return [raw({ title: "t" })];
        const first = calls.push({ side: "", opts }) === 1;
        opts.onWriteGuard?.({ blocked: first ? ["POST http://a.test/save"] : [], otherOrigins: new Map([["https://stats.test", { methods: new Set(["POST"]), count: 1 }]]), workers: new Set([0]) });
        return [raw({ title: "t" })];
      },
    });
    expect(result.reasons).toEqual([{ reason: "write-blocked", side: "before" }]);
    expect(result.before.runs.map((r) => r.state)).toEqual(["none", "green", "green"]);
    expect(said).toContain("POST http://a.test/save");
    expect(said).toContain("https://stats.test");
  });

  it.each([
    ["the same address", "https://a.test", "https://a.test/?a=b"],
    ["the same address with its default port", "https://a.test", "https://A.test:443/"],
    ["two names of this computer", "http://localhost:3000", "http://127.0.0.1:3000"],
    ["every address of this computer", "http://0.0.0.0:3000", "http://localhost:3000"],
    ["the same in IPv6", "http://[::]:3000", "http://[::1]:3000"],
    ["another loopback address", "http://127.0.0.2:3000", "http://[::1]:3000"],
    ["a dot at the end of this computer's name", "http://localhost.:3000", "http://127.0.0.1:3000"],
    ["a dot at the end of a host", "https://a.test.", "https://a.test"],
  ])("%s on both sides is refused before anything runs", async (_name, beforeUrl, afterUrl) => {
    await writeSpec("/cart");
    await expect(confirm({ beforeUrl, afterUrl })).rejects.toThrow(/same address/);
    expect(calls).toEqual([]);
  });

  it.each([
    ["another port", "http://localhost:3000", "http://127.0.0.1:3001"],
    ["a host that only begins like this computer", "http://127.0.0.1.a.test:3000", "http://localhost:3000"],
  ])("%s is another server", async (_name, beforeUrl, afterUrl) => {
    await writeSpec("/cart");
    const { result } = await confirm({ beforeUrl, afterUrl, run: async () => [raw()] });
    expect(result.verdict).toBe("not-reproduced");
  });

  it("a path in an address is refused without repeating it", async () => {
    await writeSpec("/cart");
    await expect(confirm({ beforeUrl: "http://a.test/s3cret-Path" })).rejects.toThrow(/^--before-url must have no path.*page\.goto/);
    await expect(confirm({ afterUrl: "http://b.test/s3cret-Path" })).rejects.toThrow(/^--after-url must have no path/);
    await expect(confirm({ afterUrl: "http://b.test/s3cret-Path" })).rejects.not.toThrow(/s3cret/);
    expect(calls).toEqual([]);
  });

  it("an address that is none is refused without repeating it", async () => {
    await writeSpec("/cart");
    await expect(confirm({ beforeUrl: "user:hunter2secret" })).rejects.toThrow(/^--before-url must be an http/);
    await expect(confirm({ afterUrl: "nonsense hunter2secret" })).rejects.toThrow(/^--after-url must be an http/);
  });

  it.each([1, 0, 2.5, Number.NaN])("--repeat %s is refused", async (repeat) => {
    await writeSpec("/cart");
    await expect(confirm({ repeat })).rejects.toThrow(/--repeat/);
  });

  it("no test and two tests are errors, not verdicts", async () => {
    await writeFile(spec, "await page.goto('/')");
    await expect(confirm({})).rejects.toThrow(/exactly one test.*found 0/);
    await writeFile(spec, "test('a', () => page.goto('/'));\ntest('b', () => page.goto('/'));\n");
    await expect(confirm({})).rejects.toThrow(/exactly one test.*found 2/);
    expect(calls).toEqual([]);
  });

  it("a third origin stops the command and names the file and the line", async () => {
    await writeSpec("https://third.test/cart?token=hunter2secret");
    await expect(confirm({})).rejects.toThrow(/cart\.spec\.ts:3/);
    await expect(confirm({})).rejects.not.toThrow(/hunter2/);
    expect(calls).toEqual([]);
  });

  it("a folder is taken whole and the user's own files stay as they were", async () => {
    const suite = join(dir, "suite");
    await mkdir(join(suite, "pages"), { recursive: true });
    await mkdir(join(suite, "node_modules", "x"), { recursive: true });
    await writeFile(join(suite, "cart.spec.ts"), "test('t', () => page.goto('/cart'));\n");
    await writeFile(join(suite, "pages", "cart.ts"), "export const at = 'http://a.test/x';\n");
    await writeFile(join(suite, "node_modules", "x", "i.js"), "");
    const { result, runDir } = await confirm({ spec: suite });
    expect(result.spec).toMatchObject({ files: ["cart.spec.ts", "pages/cart.ts"], addressesChanged: 1 });
    expect(await readFile(join(runDir, "before", "tests", "pages", "cart.ts"), "utf8")).toContain("http://a.test/x");
    expect(await readFile(join(runDir, "after", "tests", "pages", "cart.ts"), "utf8")).toContain("http://b.test/x");
    expect(await readFile(join(suite, "pages", "cart.ts"), "utf8")).toContain("http://a.test/x");
  });

  it("dot entries and the folder of the runs are left out of the copy, and the output says so", async () => {
    const suite = join(dir, "suite");
    const put = async (file: string, text = ""): Promise<void> => {
      await mkdir(dirname(join(suite, file)), { recursive: true });
      await writeFile(join(suite, file), text);
    };
    await put("cart.spec.ts", "test('t', () => page.goto('/cart'));\n");
    await put(".env", "SHOP_KEY=hunter2secret");
    await put(".auth/john.storageState.json", "{}");
    await put("pages/.cache/x.json", "{}");
    await put("pages/runs/list.ts", "export {};");
    await put("runs/confirm-old/before/tests/cart.spec.ts", "test('old', () => page.goto('/cart'));\n");
    const { result, runDir } = await confirm({ spec: suite, runsBaseDir: join(suite, "runs") });
    expect(result.spec.files).toEqual(["cart.spec.ts", "pages/runs/list.ts"]);
    expect(result.spec.leftOut).toEqual([".auth/", ".env", "pages/.cache/", "runs/"]);
    const copied = (await readdir(runDir, { recursive: true })).map((f) => f.split("\\").join("/"));
    expect(copied.filter((f) => /\.env|\.auth|\.cache|tests\/runs/.test(f))).toEqual([]);
    expect(renderConfirm(result, runDir)).toMatch(/left out of the copy: \.auth\/, \.env, pages\/\.cache\/, runs\/.*fails/);
    // the folder given may have any name, and nothing left out is not mentioned
    const dotted = join(dir, ".suite");
    await mkdir(dotted);
    await writeFile(join(dotted, "cart.spec.ts"), "test('t', () => page.goto('/cart'));\n");
    const whole = await confirm({ spec: dotted });
    expect(whole.result.spec).not.toHaveProperty("leftOut");
    expect(renderConfirm(whole.result, whole.runDir)).not.toContain("left out");
  });

  it("no test found names what was left out", async () => {
    const suite = join(dir, "suite");
    await mkdir(join(suite, ".e2e"), { recursive: true });
    await writeFile(join(suite, "cart.spec.ts"), "page.goto('/cart');\n");
    await expect(confirm({ spec: suite })).rejects.toThrow(/found 0\..*\.e2e\//);
  });

  it("secrets are in neither confirm.json nor the output", async () => {
    vi.stubEnv("SHOP_PASSWORD", "Tr0ub4dor&3x");
    await writeSpec("/cart", "signs in with Tr0ub4dor&3x and hunter2secret");
    const run: ConfirmInput["run"] = async (_dir, opts = {}) => {
      const title = "signs in with Tr0ub4dor&3x and hunter2secret";
      return [opts.list ? raw({ title }) : raw({ title, status: "interrupted", notLoaded: true, error: "SyntaxError: token=abc Tr0ub4dor&3x (cart.spec.ts:1)" })];
    };
    const { result, json, said, runDir } = await confirm({ run, beforeUrl: "http://bob:hunter2secret@a.test/?key=k3y-Value-99", afterUrl: "http://b.test/#frag" });
    const all = json + said + renderConfirm(result, runDir);
    for (const secret of ["Tr0ub4dor", "hunter2secret", "bob", "k3y-Value", "token=abc"]) expect(all).not.toContain(secret);
    expect(result.before.url).toBe("http://a.test/");
    expect(said).toContain("SyntaxError");
  });

  it("neither error texts nor page snapshots reach confirm.json", async () => {
    await writeSpec("/cart");
    const { json } = await confirm({ run: async () => [raw({ status: "failed", error: assertionError("Jane Roe"), pageSnapshot: "- text: Jane Roe" })] });
    expect(json).not.toContain("Jane Roe");
    expect(json).not.toContain("Locator");
  });

  it("the output shows the counts, the changed addresses and what to do next", async () => {
    const [old, fixed] = [await serve("10"), await serve("20")];
    await writeSpec(`${old.url}/cart`);
    const good = await confirm({ beforeUrl: old.url, afterUrl: fixed.url });
    expect(renderConfirm(good.result, good.runDir)).toMatch(/confirmed[\s\S]*before 3\/3 red, after 3\/3 green[\s\S]*1 address/);
    let n = 0;
    const flaky = await confirm({ beforeUrl: old.url, afterUrl: fixed.url, run: async (_d, opts = {}) => [opts.list || ++n !== 2 ? raw({ status: "failed", error: assertionError() }) : raw()] });
    const text = renderConfirm(flaky.result, flaky.runDir);
    expect(text).toContain("before 2/3 red 1/3 green, after 3/3 red");
    expect(text).toMatch(/unstable \(before\).*--repeat/);
  });
});

describe("Confirm · the runner's config", () => {
  it("has the side's address only when one is given", () => {
    expect(configContent("/runs/x", undefined, undefined, 1, undefined, undefined, false, undefined, undefined, "http://a.test/")).toContain('baseURL: "http://a.test/"');
    expect(configContent("/runs/x")).not.toContain("baseURL");
  });
});

describe("CLI · confirm", () => {
  const cmd = () => buildProgram().commands.find((c) => c.name() === "confirm")!;

  it("takes the inputs of version 1, 3 runs a side by default", () => {
    expect(cmd().options.map((o) => o.long)).toEqual(["--spec", "--before-url", "--after-url", "--repeat", "--session", "--channel", "--allow-mutations"]);
    expect(cmd().opts()).toMatchObject({ repeat: "3" });
  });

  it("needs no model key", async () => {
    for (const key of ["ANTHROPIC_API_KEY", "OPENROUTER_API_KEY", "GROQ_API_KEY"]) vi.stubEnv(key, "");
    const args = ["confirm", "--spec", "x", "--before-url", "http://a.test", "--after-url", "http://a.test"];
    await expect(buildProgram().parseAsync(args, { from: "user" })).rejects.toThrow(/same address/);
    vi.unstubAllEnvs();
  });
});
