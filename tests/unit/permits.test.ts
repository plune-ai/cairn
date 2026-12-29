import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadPermits, permitRefusal, PERMITS_FILE, type Permit } from "../../src/index.js";
import { permitsForRun, permitsSection, takePermit, type SentRequest } from "../../src/knowledge/permits.js";

// #387: the reader, the checks and how a use is taken. The write guard that acts on them: permit-guard.test.ts.

const PAY = { id: "pay-order", action: "pay for the order", host: "https://shop.example.com", requests: ["POST /orders"], data: "the test card 4242", uses: 1, expiresAt: "2026-12-31T12:00:00Z" };
let repo: string;
beforeEach(async () => {
  repo = await mkdtemp(join(tmpdir(), "cairn-permits-"));
  await mkdir(join(repo, "plune"));
});
afterEach(() => rm(repo, { recursive: true, force: true }));
const put = (value: unknown): Promise<void> => writeFile(join(repo, PERMITS_FILE), typeof value === "string" ? value : JSON.stringify(value), "utf8");

describe("loadPermits (#387)", () => {
  it("no file means no permits; a file asked for by name must be there", async () => {
    expect(await loadPermits(repo)).toEqual([]);
    await expect(loadPermits(repo, join(repo, "mine.json"))).rejects.toThrow(/Permits file not found: .*mine\.json/);
  });
  it("reads the permits, ignores unknown fields and a byte order mark, and keeps the host as a bare origin", async () => {
    await put(`\uFEFF${JSON.stringify({ version: 9, permits: [{ ...PAY, host: "https://Shop.example.com:443/", note: "x" }] })}`);
    expect(await loadPermits(repo)).toEqual([PAY]);
  });
  it("a request is kept as the browser sends it: the method in upper case, the path percent-encoded", async () => {
    await put({ permits: [{ ...PAY, requests: ["patch /замовлення", "POST /Orders/"] }] });
    expect((await loadPermits(repo))[0]?.requests).toEqual(["PATCH /%D0%B7%D0%B0%D0%BC%D0%BE%D0%B2%D0%BB%D0%B5%D0%BD%D0%BD%D1%8F", "POST /Orders/"]);
  });
  it("a named file is read instead of the repo's own", async () => {
    await put("not json");
    const file = join(repo, "mine.json");
    await writeFile(file, JSON.stringify({ permits: [PAY] }), "utf8");
    expect((await loadPermits(repo, file)).map((p) => p.id)).toEqual(["pay-order"]);
  });
  it.each<[string, unknown, RegExp]>([
    ["not JSON", "{ secret-4242", /is not valid JSON/],
    ["no list", {}, /: permits: /],
    ["no id", { permits: [{ ...PAY, id: " " }] }, /: permits\[0\]\.id: /],
    ["a missing action", { permits: [PAY, { ...PAY, id: "b", action: undefined }] }, /: permits\[1\]\.action: /],
    ["a missing data", { permits: [{ ...PAY, data: undefined }] }, /: permits\[0\]\.data: /],
    ["a host with a path", { permits: [{ ...PAY, host: "https://shop.example.com/pay" }] }, /: permits\[0\]\.host: .*origin/],
    ["a host with no scheme", { permits: [{ ...PAY, host: "shop.example.com" }] }, /: permits\[0\]\.host: /],
    ["a wildcard host", { permits: [{ ...PAY, host: "https://*.example.com" }] }, /: permits\[0\]\.host: /],
    ["a host with a user", { permits: [{ ...PAY, host: "https://a:b@shop.example.com" }] }, /: permits\[0\]\.host: /],
    ["uses as text", { permits: [{ ...PAY, uses: "1" }] }, /: permits\[0\]\.uses: /],
    ["uses below zero", { permits: [{ ...PAY, uses: -1 }] }, /: permits\[0\]\.uses: /],
    ["a fraction of a use", { permits: [{ ...PAY, uses: 1.5 }] }, /: permits\[0\]\.uses: /],
    ["a time with no zone", { permits: [{ ...PAY, expiresAt: "2026-12-31T12:00:00" }] }, /: permits\[0\]\.expiresAt: /],
    ["a day that does not exist", { permits: [{ ...PAY, expiresAt: "2026-02-30T12:00:00Z" }] }, /: permits\[0\]\.expiresAt: /],
    ["no requests", { permits: [{ ...PAY, requests: undefined }] }, /: permits\[0\]\.requests: /],
    ["an empty list of requests", { permits: [{ ...PAY, requests: [] }] }, /: permits\[0\]\.requests: /],
    ...["/orders", "POST", "POST orders", "GET /orders", "POST https://shop.example.com/orders", "POST /orders?x=1", "POST /orders#x", "POST /orders/*", "POST /orders/{id}", "POST /a/../orders", "POST /a/%2e%2e/orders", "POST /a%2Forders", "POST /a\\orders", "POST /orders /x"].map(
      (r): [string, unknown, RegExp] => [`the request ${r}`, { permits: [{ ...PAY, requests: ["POST /ok", r] }] }, /: permits\[0\]\.requests\[1\]: .*POST \/orders/],
    ),
    ["one id twice", { permits: [PAY, PAY] }, /: permits\[1\]\.id: .*pay-order/],
  ])("%s is an error that names the field, never «no permits»", async (_name, value, message) => {
    await put(value);
    const error = await loadPermits(repo).then(() => undefined, (e: Error) => e);
    expect(error?.message).toMatch(message);
    expect(error?.message).toContain(PERMITS_FILE);
    expect(error?.message).not.toContain("4242"); // the file's own text stays out of the log
  });
  it("a file that cannot be read is an error too", async () => {
    await mkdir(join(repo, PERMITS_FILE));
    await expect(loadPermits(repo)).rejects.toThrow();
  });
});

describe("permitRefusal (#387)", () => {
  const permit: Permit = PAY;
  const at = { origin: "https://shop.example.com", now: Date.parse("2026-12-31T11:59:59Z"), used: 0 };
  it("applies on its host, before it expires, with a use left", () => {
    expect(permitRefusal(permit, at)).toBeUndefined();
    expect(permitRefusal(permit, { ...at, origin: "https://shop.example.com/cart?x=1" })).toBeUndefined();
  });
  it.each<[string, Partial<typeof at>, RegExp]>([
    ["another host", { origin: "https://pay.example.com" }, /https:\/\/shop\.example\.com, not https:\/\/pay\.example\.com/],
    ["a host that only starts alike", { origin: "https://shop.example.com.evil.test" }, /not https:/],
    ["another scheme", { origin: "http://shop.example.com" }, /not http:/],
    ["another port", { origin: "https://shop.example.com:8443" }, /:8443/],
    ["no address", { origin: "" }, /no address/],
    ["the moment it expires", { now: Date.parse("2026-12-31T12:00:00Z") }, /expired/],
    ["an unknown time", { now: NaN }, /expired/],
    ["no uses left", { used: 1 }, /no uses left \(of 1\)$/],
    ["an unknown count", { used: NaN }, /no uses left/],
  ])("refuses %s, and says why", (_name, change, reason) => {
    expect(permitRefusal(permit, { ...at, ...change })).toMatch(reason);
  });
  it("a permit with 0 uses never applies", () => {
    expect(permitRefusal({ ...permit, uses: 0 }, at)).toMatch(/no uses left/);
  });
});

describe("takePermit (#387): one exact request, and its use", () => {
  const permit: Permit = PAY;
  const now = Date.parse("2026-12-31T11:00:00Z");
  const sent: SentRequest = { method: "POST", url: "https://shop.example.com/orders", headers: { "content-type": "application/json" }, body: '{"payment_method":"card"}' };
  const take = (change: Partial<SentRequest> = {}, permits: Permit[] = [permit], at = now): { why: string | undefined; claims: number } => {
    let claims = 0;
    const why = takePermit(permits, { ...sent, ...change }, at, () => ((claims += 1), true));
    return { why, claims };
  };

  it("lets the named request through and takes one use", () => {
    expect(take()).toEqual({ why: undefined, claims: 1 });
    expect(take({ url: "https://SHOP.example.com:443/a/../orders#top" })).toEqual({ why: undefined, claims: 1 }); // the same request once parsed
  });
  it.each<[string, Partial<SentRequest>]>([
    ["another path", { url: "https://shop.example.com/refunds" }],
    ["a path below it", { url: "https://shop.example.com/orders/1" }],
    ["a trailing slash", { url: "https://shop.example.com/orders/" }],
    ["upper case", { url: "https://shop.example.com/Orders" }],
    ["an encoded letter", { url: "https://shop.example.com/%6Frders" }],
    ["an encoded slash", { url: "https://shop.example.com/x%2F..%2Forders" }],
    ["a double slash", { url: "https://shop.example.com//orders" }],
    ["a path parameter", { url: "https://shop.example.com/orders;x=1" }],
    ["dots that lead elsewhere", { url: "https://shop.example.com/orders/%2e%2e/refunds" }],
    ["another method", { method: "DELETE" }],
    ["a method in lower case", { method: "post" }],
    ["another host", { url: "https://pay.example.com/orders" }],
    ["a host that starts alike", { url: "https://shop.example.com.evil.test/orders" }],
    ["another port", { url: "https://shop.example.com:8443/orders" }],
    ["another scheme", { url: "http://shop.example.com/orders" }],
    ["a blob address", { url: "blob:https://shop.example.com/orders" }],
    ["a relative address", { url: "/orders" }],
  ])("%s is another request: no use is taken", (_name, change) => {
    expect(take(change)).toEqual({ why: "", claims: 0 });
  });
  it.each<[string, Partial<SentRequest>, RegExp]>([
    ["a query", { url: "https://shop.example.com/orders?_method=DELETE" }, /query/],
    ["an empty query", { url: "https://shop.example.com/orders?" }, /query/],
    ["a user in the address", { url: "https://a:b@shop.example.com/orders" }, /user/],
    ["X-HTTP-Method-Override", { headers: { "x-http-method-override": "DELETE" } }, /header x-http-method-override/],
    ["X-HTTP-Method", { headers: { "X-HTTP-Method": "DELETE" } }, /header/],
    ["X-Original-URL", { headers: { "X-Original-URL": "/admin" } }, /header/],
    ["a Host header", { headers: { Host: "pay.example.com" } }, /header/],
    ...["X-Forwarded-Method", "X-Forwarded-Path", "X-Forwarded-Url", "X-Forwarded-Host", "X-Forwarded-Port", "X-Original-Path", "X-Original-Method", "X-Original-Host", "X-Envoy-Original-Path", "X-Rewrite-URL", "X-HTTP-Host-Override", "X-HTTP-Path-Override", "X-Method-Override", "X-HTTP-Path", "X-Host", "X-Real-Host", "X-Proxy-Host", "X-Server", "Base-Url", "Request-Uri", "Forwarded", "X_Forwarded_Host", "X_HTTP_METHOD_OVERRIDE"].map((h): [string, Partial<SentRequest>, RegExp] => [`the header ${h}`, { headers: { [h]: "x" } }, new RegExp(`header ${h}$`)]),
    ["a packed body", { headers: { "Content-Encoding": "gzip" } }, /header/],
    ["_method in a form", { body: "a=1&_method=delete" }, /_method/],
    ["_method in a form, encoded", { body: "a=1&%5Fmethod=delete" }, /_method/],
    ["_method in JSON", { body: '{"_method":"delete"}' }, /_method/],
    ["_method in JSON, escaped", { body: '{"\\u005fmethod":"delete"}' }, /_method/],
    ["_method in a multipart body", { body: '--x\r\nContent-Disposition: form-data; name="_method"\r\n\r\nPUT' }, /_method/],
    ["the override header's name in a form", { body: "X-HTTP-Method-Override=PUT" }, /_method/],
    ["a body that cannot be read", { body: undefined }, /body/],
  ])("%s keeps the named request blocked, says why, and takes no use", (_name, change, why) => {
    const got = take(change);
    expect(got.why).toMatch(why);
    expect(got.why).toContain("permit pay-order");
    expect(got.claims).toBe(0);
  });
  it("headers that name no other request do not stop it", () => {
    const names = ["accept", "origin", "referer", "user-agent", "sec-fetch-site", "upgrade-insecure-requests", "x-requested-with", "x-csrf-token", "x-api-key", "x-forwarded-for", "x-forwarded-proto", "hx-current-url", "x-page-path", "x-method-count"];
    expect(take({ headers: Object.fromEntries(names.map((n) => [n, "x"])) })).toEqual({ why: undefined, claims: 1 });
  });
  it("an expired permit lets nothing through", () => {
    expect(take({}, [permit], Date.parse(permit.expiresAt))).toEqual({ why: expect.stringContaining("expired"), claims: 0 });
  });
  it("a use another worker took is not taken twice: the next one is tried, and none is left after the last", () => {
    const taken = new Set([0, 1]);
    const claim = (_: Permit, used: number): boolean => !taken.has(used) && !!taken.add(used);
    const three = { ...permit, uses: 3 };
    expect(takePermit([three], sent, now, claim)).toBeUndefined();
    expect(takePermit([three], sent, now, claim)).toMatch(/no uses left \(of 3\)/);
    expect(taken.size).toBe(3);
  });
  it("a second permit for the same request is used when the first is spent", () => {
    const got = take({}, [{ ...permit, uses: 0 }, { ...permit, id: "b" }]);
    expect(got).toEqual({ why: undefined, claims: 1 });
  });
});

describe("permitsForRun (#387)", () => {
  const live = { ...PAY, expiresAt: "2999-01-01T00:00:00Z" };
  const run = async (origin: string): Promise<{ got: Awaited<ReturnType<typeof permitsForRun>>; log: string[] }> => {
    const log: string[] = [];
    return { got: await permitsForRun({ repoDir: repo, url: origin, log: (l) => log.push(l) }), log };
  };
  it("no file: nothing for the guard, nothing for the prompt, nothing said", async () => {
    expect(await run("https://shop.example.com/")).toEqual({ got: { permits: [], section: undefined }, log: [] });
  });
  it("a permit for the run's origin goes to the guard and the prompt; one for another host goes to neither, and the log says why", async () => {
    await put({ permits: [live, { ...live, id: "other", action: "ship it", host: "https://pay.example.com" }] });
    const { got, log } = await run("https://shop.example.com/cart?x=1");
    expect(got.permits.map((p) => p.id)).toEqual(["pay-order"]);
    expect(got.section).toContain("pay for the order");
    expect(got.section).not.toContain("ship it");
    expect(log).toEqual([expect.stringMatching(/pay-order.*POST \/orders/), expect.stringMatching(/other is for https:\/\/pay\.example\.com/)]);
  });
  it("an expired one is not planned, and the guard still has it, to say why it blocks", async () => {
    await put({ permits: [{ ...live, expiresAt: "2020-01-01T00:00:00Z" }] });
    const { got, log } = await run("https://shop.example.com/");
    expect(got.section).toBeUndefined();
    expect(got.permits).toHaveLength(1);
    expect(log).toEqual([expect.stringContaining("expired")]);
  });
  it("uses already taken in the run folder count", async () => {
    await put({ permits: [live] });
    await mkdir(join(repo, "permits-used"));
    await writeFile(join(repo, "permits-used", "x-1.json"), JSON.stringify({ permit: "pay-order", at: "t", method: "POST", url: "u" }), "utf8");
    const log: string[] = [];
    const got = await permitsForRun({ repoDir: repo, url: "https://shop.example.com/", runDir: repo, log: (l) => log.push(l) });
    expect(got.section).toBeUndefined();
    expect(log).toEqual([expect.stringMatching(/no uses left \(of 1\); 1 taken by an earlier run in this run folder: .*new run folder/)]);
    expect(got.permits[0]?.takenBefore).toBe(1); // the guard says it too
  });
});

describe("permitsSection (#387)", () => {
  it("names each action, its request and its data, as the one exception to ACTION SAFETY", () => {
    const text = permitsSection([PAY]);
    expect(text).toMatch(/one exception to ACTION SAFETY/);
    expect(text).toContain("pay for the order");
    expect(text).toContain("POST /orders");
    expect(text).toContain("the test card 4242");
    expect(text).toMatch(/Every other action that changes data/);
  });
});
