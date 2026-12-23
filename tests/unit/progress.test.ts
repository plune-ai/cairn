import { describe, it, expect } from "vitest";
import { progressSnapshot, madeProgress } from "../../src/agent/progress.js";
import type { ValidationReport } from "../../src/validate/index.js";

const report = (
  results: { test: string; status: "passed" | "failed" | "flaky" }[],
): ValidationReport => {
  const passed = results.filter((r) => r.status === "passed").length;
  return {
    results,
    greenRatio: results.length ? passed / results.length : 0,
    flakyCount: results.filter((r) => r.status === "flaky").length,
  };
};

describe("progressSnapshot (L1-04, Box 2)", () => {
  it("captures the green ratio and a stable failure signature", () => {
    const snap = progressSnapshot(report([
      { test: "A", status: "passed" },
      { test: "C", status: "failed" },
      { test: "B", status: "failed" },
    ]));
    expect(snap.greenRatio).toBeCloseTo(1 / 3);
    // signature is sorted → order-independent
    expect(snap.failSignature).toBe("B|C");
  });

  it("is order-independent for the same failing set", () => {
    const a = progressSnapshot(report([{ test: "Y", status: "failed" }, { test: "X", status: "failed" }]));
    const b = progressSnapshot(report([{ test: "X", status: "failed" }, { test: "Y", status: "failed" }]));
    expect(a.failSignature).toBe(b.failSignature);
  });

  it("treats undefined validation as zero-green, empty signature", () => {
    expect(progressSnapshot(undefined)).toEqual({ greenRatio: 0, failSignature: "" });
  });

  it("counts flaky as non-green (in the failure signature)", () => {
    const snap = progressSnapshot(report([{ test: "F", status: "flaky" }, { test: "P", status: "passed" }]));
    expect(snap.failSignature).toBe("F");
    expect(snap.greenRatio).toBeCloseTo(0.5);
  });
});

describe("madeProgress (L1-04, Box 2)", () => {
  it("the first attempt always counts as progress (nothing to compare)", () => {
    expect(madeProgress(undefined, { greenRatio: 0, failSignature: "B" })).toBe(true);
  });

  it("a higher green ratio is progress", () => {
    const prev = { greenRatio: 0.3, failSignature: "B|C" };
    const next = { greenRatio: 0.6, failSignature: "C" };
    expect(madeProgress(prev, next)).toBe(true);
  });

  it("a different failing set is progress (the repair changed something)", () => {
    const prev = { greenRatio: 0.5, failSignature: "B" };
    const next = { greenRatio: 0.5, failSignature: "C" };
    expect(madeProgress(prev, next)).toBe(true);
  });

  it("identical green ratio AND identical failures is NO progress → bail", () => {
    const prev = { greenRatio: 0.5, failSignature: "B" };
    const next = { greenRatio: 0.5, failSignature: "B" };
    expect(madeProgress(prev, next)).toBe(false);
  });
});

describe("madeProgress — the same test failing on another locator (#354)", () => {
  const failing = (error: string): ValidationReport => ({ results: [{ test: "A", status: "failed", error }], greenRatio: 0, flakyCount: 0 });
  it("a test that now waits for a different locator has moved on: progress", () => {
    const before = progressSnapshot(failing("Test timeout\nCall log:\n  - waiting for getByRole('link', { name: 'Sign Up', exact: true })"));
    const after = progressSnapshot(failing("Test timeout\nCall log:\n  - waiting for getByLabel('Full Name', { exact: true })"));
    expect(madeProgress(before, after)).toBe(true);
  });
  it("the same locator again is no progress", () => {
    const e = "Test timeout\nCall log:\n  - waiting for getByLabel('Full Name', { exact: true })";
    expect(madeProgress(progressSnapshot(failing(e)), progressSnapshot(failing(`${e}\n`)))).toBe(false);
  });
});

describe("progressSnapshot — reads the locator from the call log only (#354)", () => {
  it("Playwright's colour codes do not hide the locator (#405)", () => {
    const failing = (name: string): ValidationReport => ({ results: [{ test: "A", status: "failed", error: `Error: x\nCall log:\n\u001b[2m  - waiting for getByLabel('${name}')\u001b[22m` }], greenRatio: 0, flakyCount: 0 });
    expect(progressSnapshot(failing("B")).failSignature).toBe("A @ getByLabel('B')");
  });
  it("waiting for an event is not the same failure as waiting for a locator (#405)", () => {
    const failing = (error: string): ValidationReport => ({ results: [{ test: "A", status: "failed", error }], greenRatio: 0, flakyCount: 0 });
    expect(progressSnapshot(failing('Error: page.waitForEvent: closed\n=== logs ===\nwaiting for event "filechooser"\n===')).failSignature).toBe('A @ event "filechooser"');
  });
  it("an expect timeout's headline is not the locator", () => {
    const failing = (name: string): ValidationReport => ({
      results: [{ test: "A", status: "failed", error: `Timed out 5000ms waiting for expect(locator).toBeVisible()\nCall log:\n  - waiting for getByRole('heading', { name: '${name}' })` }],
      greenRatio: 0,
      flakyCount: 0,
    });
    expect(madeProgress(progressSnapshot(failing("A")), progressSnapshot(failing("B")))).toBe(true);
  });
});
