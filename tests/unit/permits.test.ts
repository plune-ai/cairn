import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadPermits, permitRefusal, PERMITS_FILE, type Permit } from "../../src/index.js";

// #387: the reader and the checks. Nothing lets a write through on a permit yet: see docs/configuration.md.

const PAY = { id: "pay-order", action: "pay for the order", host: "https://shop.example.com", data: "the test card 4242", uses: 1, expiresAt: "2026-12-31T12:00:00Z" };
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
    ["no uses left", { used: 1 }, /no uses left/],
    ["an unknown count", { used: NaN }, /no uses left/],
  ])("refuses %s, and says why", (_name, change, reason) => {
    expect(permitRefusal(permit, { ...at, ...change })).toMatch(reason);
  });
  it("a permit with 0 uses never applies", () => {
    expect(permitRefusal({ ...permit, uses: 0 }, at)).toMatch(/no uses left/);
  });
});
