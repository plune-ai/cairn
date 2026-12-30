import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { evidenceIn, causeFromError, labelFailures, nextQuarantine, stepNotReached, suiteFailure } from "../../src/agent/failure-cause.js";
import { diagnoseFailures, plannedSteps, type AppDiff } from "../../src/agent/diff-repair.js";
import { classifyRuns } from "../../src/validate/index.js";
import { resultsFromRunnerOutput } from "../../src/validate/runner.js";

// #386. `report.json` is what Playwright 1.65 wrote for `shop.spec.ts` under cairn's write guard, with the machine's
// paths taken out: a write the guard blocked, a value that differs, an error of the test's own, a step that hung.

const at = (name: string): string => readFileSync(new URL(`../fixtures/repair-evidence/${name}`, import.meta.url), "utf8");
const suite = { files: [{ path: "shop.spec.ts", content: at("shop.spec.ts").replace(/\r\n/g, "\n") }] };
const results = classifyRuns([resultsFromRunnerOutput(at("report.json"), "")]).results;
const red = (test: string) => results.filter((r) => r.test === test);
const evidence = { planned: (t: string) => plannedSteps(suite, t), tried: () => ["not diagnosed: no app diff"], mask: (s: string) => s };
const diff: AppDiff = { range: "a..b", hunks: [{ file: "cart.ts", header: "@@ -1 +1 @@", text: "@@ -1 +1 @@\n-10\n+12\n" }] };
/** The diagnosis with a stubbed answer; also what it asked. */
const diagnose = async (test: string, cause: string | null, says: { verdict: string; hunk: number | null } = { verdict: "unclear", hunk: null }) => {
  const asked: { prompt: string; allowed: boolean }[] = [];
  const answer = { verdicts: [{ test, ...says, diagnosis: "the cart always says 12", cause }] };
  const verdicts = await diagnoseFailures(red(test), { diff, suite }, (async (schema: { safeParse(v: unknown): { success: boolean } }, m: { content: string }[]) => {
    asked.push({ prompt: m[0]!.content, allowed: schema.safeParse(answer).success });
    return answer;
  }) as never);
  return { verdicts, asked: asked[0]! };
};

describe("#386 the steps a red test went through", () => {
  it("resultsFromRunnerOutput + classifyRuns: the last step that passed and the path to the one that failed, a hung step included", () => {
    expect(results.map((r) => [r.test, r.steps])).toEqual([
      ["places an order", { lastPassed: "open the cart", failed: ["pay"] }],
      ["shows the total", { lastPassed: "open the cart", failed: ["read the total", "format the sum"] }],
      ["applies a coupon", { lastPassed: "open the cart", failed: ["enter the coupon"] }],
      ["waits for the courier", { lastPassed: "open the order", failed: ["wait for the courier"] }],
    ]);
  });
  it("plannedSteps: the steps of that test's own code, not the next test's", () => {
    expect(plannedSteps(suite, "places an order")).toEqual(["open the cart", "pay", "see the receipt"]);
    expect(plannedSteps(suite, "waits for the courier [chromium]")).toEqual(["open the order", "wait for the courier"]);
    expect(plannedSteps(suite, "no such test")).toEqual([]);
  });
});

describe("#386 three more causes", () => {
  it("guard-blocked: the write guard's own text decides, before any other signal", () => {
    expect(labelFailures(red("places an order"), [], evidence)[0]).toMatchObject({ cause: "guard-blocked", by: "signal", signal: "write guard" });
    expect(causeFromError(`Error: locator.click: Timeout 5000ms exceeded.\n  - waiting for getByText('Thanks')\n\n${red("places an order")[0]!.error}`)?.cause).toBe("guard-blocked");
    expect(causeFromError("Error: The write guard refuses chromium.launch() in validation: a browser of the spec's own")?.cause).toBe("guard-blocked");
  });
  it("expectation: the model may answer it, and only there; guard-blocked and incomplete are never the model's", async () => {
    const { verdicts, asked } = await diagnose("shows the total", "expectation", { verdict: "intent-change", hunk: 1 });
    expect(asked.allowed).toBe(true);
    expect(asked.prompt).toContain("expectation (");
    expect(labelFailures(red("shows the total"), verdicts, evidence)[0]).toMatchObject({ cause: "expectation", by: "model" });
    for (const own of ["guard-blocked", "incomplete"]) {
      const d = await diagnose("shows the total", own);
      expect(d.asked.allowed).toBe(false);
      expect(d.verdicts[0]!.cause).toBeUndefined();
    }
  });
  it("incomplete: a step of the code was never reached and nothing else explains it", async () => {
    expect(labelFailures(red("applies a coupon"), [], evidence)[0]).toMatchObject({ cause: "incomplete", by: "signal", signal: "stopped before its last step" });
    // a diagnosis says more than how far the test got
    const { verdicts } = await diagnose("applies a coupon", "data");
    expect(labelFailures(red("applies a coupon"), verdicts, evidence)[0]).toMatchObject({ cause: "data", by: "model" });
    // the timeout signal stands
    expect(labelFailures(red("waits for the courier"), [], evidence)[0]).toMatchObject({ cause: "timing", signal: "timeout" });
  });
  it("incomplete: a run that ended before the test reported", () => {
    const [r] = classifyRuns([[{ title: "t", status: "passed" }], []]).results;
    expect(labelFailures([r!], [], evidence)[0]).toMatchObject({ cause: "incomplete", signal: "no result in a run" });
  });
  it("stepNotReached: a failure in the last step, in a helper's step inside it, or a computed title is not «incomplete»", () => {
    expect(stepNotReached({ lastPassed: "a", failed: ["b"] }, ["a", "b"])).toBe(false);
    expect(stepNotReached({ failed: ["b", "helper step"] }, ["a", "b"])).toBe(false);
    expect(stepNotReached({ lastPassed: "b", failed: [] }, ["a", "b"])).toBe(false); // failed after its steps
    expect(stepNotReached({ lastPassed: "a", failed: [] }, ["a", "row ${i}"])).toBe(false);
    expect(stepNotReached({ lastPassed: "a", failed: [] }, ["a", "b"])).toBe(true);
    expect(stepNotReached(undefined, ["a"])).toBe(false); // the run named no step at all
  });
  it("a suite mostly «incomplete» still reads as a broken environment", () => {
    const labels = Array.from({ length: 4 }, (_, i) => ({ test: `t${i}`, cause: "incomplete" as const, by: "signal" as const, evidence: { tried: [] } }));
    expect(suiteFailure(4, labels)?.cause).toBe("environment");
  });
  it("the quarantine key of a value that differs stays «no signal», whatever the label says", () => {
    const q = nextQuarantine({ schemaVersion: 1, tests: {} }, red("applies a coupon"), [{ test: "applies a coupon", verdict: "unclear", diagnosis: "x", cause: "expectation" }], 3, diff);
    expect(q.tests["applies a coupon"]!.key).toMatch(/^no signal · diff /);
  });
});

describe("#386 evidence", () => {
  it("unknown carries the steps, the error's first line without colour codes, and what was tried", () => {
    expect(labelFailures(red("shows the total"), [], evidence)).toEqual([
      {
        test: "shows the total",
        cause: "unknown",
        by: "none",
        evidence: {
          lastPassedStep: "open the cart",
          failedStep: "read the total › format the sum",
          error: "Error: expect(received).toBe(expected) // Object.is equality",
          tried: ["not diagnosed: no app diff"],
        },
      },
    ]);
  });
  it("every field is one masked line of a bounded size, the notes too", () => {
    const e = evidenceIn(
      { steps: { lastPassed: "type hunter22", failed: ["x".repeat(500)] }, error: `\n\nError: password=abc123 ${"y".repeat(900)}\nsecond line` },
      Array.from({ length: 40 }, (_, i) => `note ${i} hunter22\nmore ${"z".repeat(900)}`),
      (s) => s.split("hunter22").join("[REDACTED]").replace("abc123", "[REDACTED]"),
    );
    expect(JSON.stringify(e)).not.toMatch(/hunter22|abc123|\\n|second line/);
    expect(e.lastPassedStep).toBe("type [REDACTED]");
    expect(e.failedStep!.length).toBeLessThanOrEqual(301);
    expect(e.error!.length).toBeLessThanOrEqual(301);
    expect(e.tried).toHaveLength(12);
    expect(e.tried.every((t) => t.length <= 301)).toBe(true);
  });
});
