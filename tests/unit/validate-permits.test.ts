import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Permit } from "../../src/knowledge/permits.js";
import type { RawTestResult } from "../../src/validate/runner.js";

// #387: what validateSuite makes of a repeat whose permit has no use left, and the file it leaves. The guard itself: permit-guard.test.ts.

const { runSpecs } = vi.hoisted(() => ({ runSpecs: vi.fn() }));
vi.mock("../../src/validate/runner.js", async (original) => ({ ...(await original<object>()), runSpecs }));
const { validateSuite } = await import("../../src/validate/index.js");

const PERMIT: Permit = { id: "pay", action: "pay", host: "https://shop.test", requests: ["POST /orders"], data: "", uses: 1, expiresAt: "2999-01-01T00:00:00Z" };
const SPENT = "Error: expect(locator).toBeVisible() failed\n\nError: The write guard blocked POST https://shop.test/orders (permit pay has no uses left (of 1)): validation sends no writes unless the run allows them (--allow-mutations).";
let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "cairn-validate-permits-"));
  runSpecs.mockReset();
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const validate = async (runs: RawTestResult[][], permits: Permit[] | undefined = [PERMIT]): Promise<{ report: Awaited<ReturnType<typeof validateSuite>>; log: string[] }> => {
  for (const run of runs) runSpecs.mockResolvedValueOnce(run);
  const log: string[] = [];
  return { report: await validateSuite(dir, { reruns: runs.length, permits, log: (l) => log.push(l) }), log };
};
const used = async (): Promise<unknown> => JSON.parse(await readFile(join(dir, "permits-used.json"), "utf8"));

describe("validateSuite with permits (#387)", () => {
  it("a test that passed with the one use stays passed when the repeat had none left; the result and the log say it was not repeated", async () => {
    const { report, log } = await validate([[{ title: "pays", status: "passed" }, { title: "reads", status: "passed" }], [{ title: "pays", status: "failed", error: SPENT }, { title: "reads", status: "passed" }]]);
    expect(report.results).toEqual([expect.objectContaining({ test: "pays", status: "passed", notRepeated: true }), { test: "reads", status: "passed" }]);
    expect(report.flakyCount).toBe(0);
    expect(log).toContainEqual(expect.stringMatching(/"pays".*judged by one run.*no uses left/));
  });
  it("a test that failed with the use keeps its own error, not the repeat's", async () => {
    const { report } = await validate([[{ title: "pays", status: "failed", error: "Error: wrong total" }], [{ title: "pays", status: "failed", error: SPENT }]]);
    expect(report.results[0]).toMatchObject({ status: "failed", error: "Error: wrong total", notRepeated: true });
  });
  it("a test that never had a use is red, and its error says the permit has none left", async () => {
    const { report } = await validate([[{ title: "pays", status: "failed", error: SPENT }], [{ title: "pays", status: "failed", error: SPENT }]]);
    expect(report.results[0]?.status).toBe("failed");
    expect(report.results[0]?.error).toContain("permit pay has no uses left (of 1)");
    expect(report.results[0]).not.toHaveProperty("notRepeated");
  });
  it("a repeat that fails for another reason is flaky as before, also when the page shows the guard's words", async () => {
    const { report } = await validate([[{ title: "pays", status: "passed" }], [{ title: "pays", status: "failed", error: `Error: expected "ok", received "The write guard blocked X (permit pay has no uses left (of 1))"` }]]);
    expect(report.results[0]?.status).toBe("flaky");
  });
  it("permits-used.json lists the uses taken in the run folder, also when a run breaks", async () => {
    await mkdir(join(dir, "permits-used"));
    const use = { permit: "pay", at: "2026-12-29T10:00:00.000Z", method: "POST", url: "https://shop.test/orders" };
    await writeFile(join(dir, "permits-used", "a-1.json"), JSON.stringify(use), "utf8");
    runSpecs.mockRejectedValueOnce(new Error("broke"));
    await expect(validateSuite(dir, { reruns: 1, permits: [PERMIT] })).rejects.toThrow("broke");
    expect(await used()).toEqual({ used: [use] });
    const { log } = await validate([[]]);
    expect(log).toEqual(["permits — 1 use(s) taken in this run folder so far: pay (permits-used.json)"]);
  });
  it("while a validation runs there is no permits-used.json, so one that is killed leaves no list that looks complete; the next one lists every use", async () => {
    await mkdir(join(dir, "permits-used"));
    const use = (n: number) => ({ permit: "pay", at: `2026-12-29T10:00:0${n}.000Z`, method: "POST", url: "https://shop.test/orders", runId: "r", step: `s${n}` });
    await writeFile(join(dir, "permits-used", "a-1.json"), JSON.stringify(use(1)), "utf8");
    await validate([[]]);
    expect(await used()).toEqual({ used: [use(1)] });
    runSpecs.mockImplementationOnce(async () => {
      await writeFile(join(dir, "permits-used", "a-2.json"), JSON.stringify(use(2)), "utf8");
      await expect(used()).rejects.toThrow(/ENOENT/); // what a kill at this moment leaves
      return [];
    });
    await validateSuite(dir, { reruns: 1, permits: [PERMIT] });
    expect(runSpecs).toHaveBeenCalledTimes(2);
    expect(await used()).toEqual({ used: [use(1), use(2)] });
  });
  it("a repeat with no use left is known as one also when an earlier run of the folder took some", async () => {
    const error = SPENT.replace("(of 1)", "(of 2); 1 taken by an earlier run in this run folder: a permits file pulled after that run needs a new run folder");
    const { report } = await validate([[{ title: "pays", status: "passed" }], [{ title: "pays", status: "failed", error }]]);
    expect(report.results[0]).toMatchObject({ status: "passed", notRepeated: true });
  });
  it("a use keeps the run and the step it was taken with: when it is read again, when more are added, and in a renamed folder", async () => {
    await mkdir(join(dir, "permits-used"));
    const put = (file: string, at: string): Promise<void> => writeFile(join(dir, "permits-used", file), JSON.stringify({ permit: "pay", at, method: "POST", url: "https://shop.test/orders", runId: "first-name", step: `key of ${file}` }), "utf8");
    await put("a-2.json", "2026-12-29T10:00:00.000Z");
    await writeFile(join(dir, "permits-used", "a-3.json"), "", "utf8"); // its worker died
    await validate([[]]);
    await put("a-1.json", "2026-12-29T10:00:00.000Z"); // the same moment, read before the first
    await validate([[]]);
    const got = (await used()) as { used: { permit: string; runId: string; step: string }[] };
    expect(got.used.map((u) => [u.step, u.permit, u.runId]).sort()).toEqual([[undefined, "unknown", undefined], ["key of a-1.json", "pay", "first-name"], ["key of a-2.json", "pay", "first-name"]]);
  });
  it("the permits reach the guard; without any, nothing is written and nothing said", async () => {
    await validate([[]]);
    expect(runSpecs.mock.calls[0]?.[1]).toMatchObject({ permits: [PERMIT] });
    expect(await used()).toEqual({ used: [] });
    await rm(join(dir, "permits-used.json"));
    const { log } = await validate([[]], []);
    expect(log).toEqual([]);
    await expect(used()).rejects.toThrow(/ENOENT/);
  });
});
