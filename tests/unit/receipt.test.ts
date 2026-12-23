import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { withoutTests } from "../../src/agent/diff-repair.js";
import { renderRunSummary } from "../../src/agent/summary.js";
import { classifyRuns } from "../../src/validate/index.js";
import { executionReceipt, failureClassOf, strictExitCode, writeReceipt } from "../../src/validate/receipt.js";
import { resultsFromRunnerOutput } from "../../src/validate/runner.js";

const passed = (title: string, assertions?: number) => ({ title, status: "passed" as const, ...(assertions === undefined ? {} : { assertions }) });

describe("Validation · execution receipt (#389)", () => {
  it("a test green in one run and absent from the other is incomplete, never passed", () => {
    const v = classifyRuns([[passed("a"), passed("b")], [passed("a")]]);
    expect(v.results.find((r) => r.test === "b")).toMatchObject({ status: "flaky", incomplete: true, error: expect.stringContaining("No result in 1 of 2 runs") });
    expect(v.greenRatio).toBe(0.5);
    expect(executionReceipt(v)).toMatchObject({ verdict: "incomplete", planned: 2, passed: 1, failed: 0, incomplete: 1, failures: {} });
    expect(strictExitCode(v)).toBe(5);
  });

  it("two tests of one title in one run do not stand in for the run that has none", () => {
    const v = classifyRuns([[passed("a"), passed("a")], []]);
    expect(v.results[0]).toMatchObject({ status: "flaky", incomplete: true });
  });

  it("interrupted and skipped are incomplete; a failure beside them makes the run failed", () => {
    const v = classifyRuns([[{ title: "cut", status: "interrupted" }, { title: "off", status: "skipped" }]]);
    expect(executionReceipt(v)).toMatchObject({ verdict: "incomplete", incomplete: 2, failed: 0 });
    const red = classifyRuns([[{ title: "cut", status: "interrupted" }, { title: "red", status: "failed", error: "Error: expect(received).toBe(expected)" }]]);
    expect(executionReceipt(red)).toMatchObject({ verdict: "failed", incomplete: 1, failed: 1, failures: { assertion: 1 } });
    expect(strictExitCode(red)).toBe(1);
  });

  it("nothing ran: incomplete, exit 5; all green: exit 0", () => {
    expect(executionReceipt(classifyRuns([[]])).verdict).toBe("incomplete");
    expect(strictExitCode(undefined)).toBe(5);
    expect(strictExitCode(classifyRuns([[passed("a")], [passed("a")]]))).toBe(0);
  });

  it("a red test held back as fixme still counts as not run", () => {
    const v = withoutTests(classifyRuns([[passed("a"), { title: "held", status: "failed" }]]), new Set(["held"]));
    expect(executionReceipt(v)).toMatchObject({ verdict: "incomplete", planned: 2, passed: 1, incomplete: 1 });
    expect(withoutTests(classifyRuns([[passed("a")]]), new Set())).not.toHaveProperty("heldBack");
  });

  it.each([
    ["failed", "Error: expect(locator).toHaveText(expected) failed\n\nTimeout: 5000ms", "assertion"],
    ["timedOut", "Test timeout of 30000ms exceeded.\n\nError: expect(locator).toBeVisible() failed", "timeout"],
    ["failed", "TimeoutError: locator.click: Timeout 5000ms exceeded.\nCall log:\n  - waiting for getByRole('button')", "action-timeout"],
    ["failed", "Error: page.goto: net::ERR_CONNECTION_REFUSED at http://localhost:1/", "environment"],
    ["failed", "Error: \u001b[2mexpect(\u001b[22m\u001b[31mreceived\u001b[39m\u001b[2m).\u001b[22mtoBe", "assertion"],
    ["failed", "TypeError: x is not a function", "other"],
    ["failed", undefined, "other"],
  ] as const)("%s with «%s» is %s", (status, error, expected) => {
    expect(failureClassOf(status, error)).toBe(expected);
  });

  it("weak passes: no assertion in one of the runs, and green only on a retry", () => {
    const v = classifyRuns([[passed("empty", 0), passed("ok", 2), { ...passed("again", 1), retried: true }], [passed("empty", 3), passed("ok", 2), passed("again", 1)]]);
    expect(executionReceipt(v)).toMatchObject({ verdict: "passed", weakPasses: { onRetry: 1, withoutAssertion: 1 } });
    expect(renderRunSummary({ runDir: "runs/x", validation: v }).join("\n")).toContain("weak passes: 1 without an assertion · 1 on a retry");
  });

  it("assertions not counted: the receipt does not claim zero", () => {
    expect(executionReceipt(classifyRuns([[passed("a")]])).weakPasses).toEqual({ onRetry: 0 });
  });

  it("the runner joins the counts to the tests by id", () => {
    const json = { suites: [{ specs: [{ id: "t1", title: "a", tests: [{ results: [{ status: "failed" }, { status: "passed" }] }] }, { id: "t2", title: "b", tests: [{ results: [{ status: "passed" }] }] }] }] };
    expect(resultsFromRunnerOutput(JSON.stringify(json), "", { t1: 2 })).toEqual([
      { title: "a", status: "passed", retried: true, assertions: 2 },
      { title: "b", status: "passed" },
    ]);
  });

  it("a skipped test has no assertion count: it did not run", () => {
    const json = { suites: [{ specs: [{ id: "t1", title: "off", tests: [{ results: [{ status: "skipped" }] }] }] }] };
    expect(resultsFromRunnerOutput(JSON.stringify(json), "", { t1: 0 })).toEqual([{ title: "off", status: "skipped" }]);
  });

  it("a clean run's summary says nothing new", () => {
    const text = renderRunSummary({ runDir: "runs/x", validation: classifyRuns([[passed("a", 1)]]) }).join("\n");
    expect(text).not.toMatch(/weak|Failures|did not run/);
  });

  it("receipt.json leaves the page and the error text out, and goes when nothing was validated", async () => {
    const dir = await mkdtemp(join(tmpdir(), "receipt-"));
    try {
      await writeReceipt(dir, classifyRuns([[{ title: "a", status: "failed", error: "Error: boom", pageSnapshot: "- text: secret" }]]));
      const text = await readFile(join(dir, "receipt.json"), "utf8");
      expect(JSON.parse(text)).toMatchObject({ schemaVersion: 1, verdict: "failed", tests: [{ test: "a", status: "failed", failureClass: "other" }] });
      expect(text).not.toMatch(/secret|boom/);
      await writeReceipt(dir, undefined);
      await expect(readFile(join(dir, "receipt.json"))).rejects.toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
