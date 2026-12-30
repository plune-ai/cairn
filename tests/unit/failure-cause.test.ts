import { describe, it, expect } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { causeFromError, DEFAULT_QUARANTINE_AFTER, labelFailures, nextQuarantine, readQuarantine, suiteFailure, writeQuarantine, type QuarantineFile } from "../../src/agent/failure-cause.js";
import { diagnoseFailures, type AppDiff, type DiffVerdict } from "../../src/agent/diff-repair.js";
import { renderRunSummary } from "../../src/agent/summary.js";

// K3 / K4 (ADR-0028). The error texts are Playwright's own wording; no model is called (the diagnosis is stubbed).

describe("causeFromError (K3: the error's signal decides first)", () => {
  it.each([
    ["Error: Cannot find module '@app/helpers'", "dependency", "missing module"],
    ["browserType.launch: Executable doesn't exist at /ms-playwright/chromium-1140/chrome", "dependency", "browser not installed"],
    ["page.goto: net::ERR_CONNECTION_REFUSED at http://localhost:3000/", "environment", "app unreachable"],
    ["Error: expect(received).toBe(expected)\n\nExpected: 200\nReceived: 503", "environment", "HTTP 502/503/504"],
    ["Error reading storage state from .auth/user.json:\nENOENT: no such file or directory", "environment", "setup failed"],
    ["Error: expect(received).toBe(expected)\n\nExpected: 200\nReceived: 500", "app-bug", "HTTP 500"],
    ["Error: POST /api/users: user@example.com already exists", "data", "data conflict"],
    ["Error: locator.click: Error: strict mode violation: getByRole('button', { name: 'Save' }) resolved to 2 elements", "selector", "strict mode: several elements"],
    ["Error: expect(locator).toBeVisible() failed\nLocator: getByText('Welcome')\nExpected: visible\nReceived: <element(s) not found>", "selector", "element not found"],
    ["Error: locator.click: Timeout 30000ms exceeded.\nCall log:\n  - waiting for getByRole('button', { name: 'Sign in' })", "selector", "locator matched nothing"],
    [
      "Error: locator.click: Timeout 30000ms exceeded.\nCall log:\n  - waiting for getByRole('button', { name: 'Pay' })\n  - locator resolved to <button>Pay</button>\n  - element is not enabled",
      "timing",
      "element not actionable in time",
    ],
    ["Test timeout of 30000ms exceeded.", "timing", "timeout"],
    ["Test timeout of 30000ms exceeded.\n\nError: page.waitForEvent: Target page, context or browser has been closed", "timing", "timeout"],
    ["Error: locator.click: Target page, context or browser has been closed", "environment", "setup failed"],
    // #373: the test timeout (lowercase) runs out while a locator still matches nothing
    ["Error: locator.click: Test timeout of 30000ms exceeded.\nCall log:\n  - waiting for getByRole('button', { name: 'Sign up' })\n", "selector", "locator matched nothing"],
    ["Test timeout of 30000ms exceeded.\n\nError: locator.fill: Test timeout of 30000ms exceeded.\nCall log:\n  - waiting for locator('#email')\n", "selector", "locator matched nothing"],
    [
      "Error: locator.click: Test timeout of 30000ms exceeded.\nCall log:\n  - waiting for getByRole('button', { name: 'Pay' })\n  - locator resolved to <button>Pay</button>\n  - attempting click action\n  - waiting for element to be visible, enabled and stable\n",
      "timing",
      "timeout",
    ],
  ])("%s → %s", (error, cause, signal) => {
    expect(causeFromError(error)).toEqual({ cause, signal });
  });

  it("an assertion on a value gives no signal: that is the model's to say", () => {
    expect(causeFromError('Error: expect(locator).toHaveText(expected) failed\nExpected: "Total: 10"\nReceived: "Total: 12"')).toBeUndefined();
    expect(causeFromError(undefined)).toBeUndefined();
  });
});

describe("labelFailures", () => {
  it("signal, else the diagnosis's cause, else unknown", () => {
    const failed = [
      { test: "a", status: "failed" as const, error: "Test timeout of 5000ms exceeded." },
      { test: "b", status: "failed" as const, error: "Expected: 1\nReceived: 2" },
      { test: "c", status: "failed" as const, error: "Expected: 1\nReceived: 2" },
    ];
    const verdicts: DiffVerdict[] = [{ test: "b", verdict: "intent-change", diagnosis: "x", cause: "app-bug" }];
    const none = { planned: () => [], tried: () => [], mask: (s: string) => s };
    expect(labelFailures(failed, verdicts, none).map(({ evidence, ...l }) => (expect(evidence.tried).toEqual([]), l))).toEqual([
      { test: "a", cause: "timing", by: "signal", signal: "timeout" },
      { test: "b", cause: "app-bug", by: "model" },
      { test: "c", cause: "unknown", by: "none" },
    ]);
  });
});

describe("diagnoseFailures asks the cause only where the error gives none", () => {
  it("a signalled test keeps its signal even when the model says otherwise", async () => {
    let prompt = "";
    const invoke = (async (_s: unknown, m: { content: string }[]) => {
      prompt = m[0]!.content;
      return {
        verdicts: [
          { test: "a", verdict: "drift", hunk: 1, diagnosis: "renamed", cause: "app-bug" },
          { test: "b", verdict: "intent-change", hunk: 1, diagnosis: "the rule changed", cause: "app-bug" },
        ],
      };
    }) as never;
    const diff = { range: "x..y", hunks: [{ file: "a.html", header: "@@ -1 +1 @@", text: "@@ -1 +1 @@\n-a\n+b\n" }] };
    const failed = [
      { test: "a", status: "failed" as const, error: "strict mode violation: resolved to 2 elements" },
      { test: "b", status: "failed" as const, error: "Expected: 1\nReceived: 2" },
    ];
    const v = await diagnoseFailures(failed, { diff, suite: { files: [] } }, invoke);
    expect(prompt).toContain("### a\nCause: selector (from the error; answer null)");
    expect(prompt).toContain("### b\nCause: give one, or unknown");
    expect(v.map((x) => x.cause)).toEqual([undefined, "app-bug"]);
  });
});

describe("suiteFailure (K3 short-circuit)", () => {
  const lab = (n: number, cause: "environment" | "unknown" = "environment") =>
    Array.from({ length: n }, (_, i) => ({ test: `t${i}`, cause, by: cause === "unknown" ? ("none" as const) : ("signal" as const) }));
  it("half of a suite of 4 or more red → one suite-level cause", () => {
    expect(suiteFailure(4, lab(2))).toMatchObject({ failed: 2, total: 4, cause: "environment" });
    expect(suiteFailure(4, lab(2))!.reason).toBe("2 of 4 tests failed (≥ 50 %): likely the app is down or the environment is broken — no per-test repair");
    expect(suiteFailure(10, lab(6, "unknown"))?.cause).toBe("environment"); // no signal at all: the usual story
  });
  it("below half, or a suite too small to tell, goes test by test", () => {
    expect(suiteFailure(5, lab(2))).toBeUndefined();
    expect(suiteFailure(2, lab(2))).toBeUndefined();
  });
});

describe("quarantine (K4)", () => {
  const fixme = (diagnosis = "the total changed", hunk = "a.ts @@ -1 +1 @@"): DiffVerdict => ({ test: "t", verdict: "intent-change", hunk, diagnosis, cause: "app-bug" });
  const empty: QuarantineFile = { schemaVersion: 1, tests: {} };
  const diff: AppDiff = { range: "main..HEAD", hunks: [{ file: "index.html", header: "@@ -1 +1 @@", text: "@@ -1 +1 @@\n-<h1>Create an account</h1>\n+<h1>Join us</h1>\n" }] };
  const red = [{ test: "t", error: 'Error: expect(locator).toHaveText(expected) failed\nExpected: "Create an account"\nReceived: "Join us"' }];
  const step = (prev: QuarantineFile, v: DiffVerdict[], after = 3, d = diff, r = red): QuarantineFile => nextQuarantine(prev, r, v, after, d);

  it("the same fixme diagnosis N runs in a row quarantines; the wording of the sentence does not matter", () => {
    const one = step(empty, [fixme()]);
    const two = step(one, [fixme("reworded, same hunk")]);
    const three = step(two, [fixme()]);
    expect([one, two, three].map((q) => [q.tests.t!.streak, q.tests.t!.quarantined])).toEqual([[1, false], [2, false], [3, true]]);
    expect(step(three, []).tests.t!.quarantined).toBe(true); // quarantined and red again: kept, not diagnosed
  });
  it("#374: the model's verdict, cause and hunk changing between runs on the same test and diff still quarantine at N", () => {
    // the four live runs from the issue: same test, same diff, the model's labels differ every time
    const runs: DiffVerdict[] = [
      { test: "t", verdict: "intent-change", hunk: "index.html @@ -1 +1 @@", diagnosis: "the heading changed; app-bug" },
      { test: "t", verdict: "intent-change", hunk: "index.html @@ -1 +1 @@", diagnosis: "the heading text moved", cause: "selector" },
      { test: "t", verdict: "intent-change", hunk: "index.html @@ -1 +1 @@", diagnosis: "the product renamed the heading", cause: "app-bug" },
      { test: "t", verdict: "unclear", diagnosis: "no hunk explains it", cause: "app-bug" },
    ];
    let q = empty;
    const seen: [number, boolean][] = [];
    for (const v of runs.slice(0, DEFAULT_QUARANTINE_AFTER)) {
      q = step(q, [v], DEFAULT_QUARANTINE_AFTER);
      seen.push([q.tests.t!.streak, q.tests.t!.quarantined]);
    }
    expect(seen).toEqual([[1, false], [2, false], [3, true]]);
    expect(q.tests.t!.key).toMatch(/^no signal · diff [0-9a-f]{12}$/);
    // run 4 named no hunk and said «unclear»: still the same key
    expect(step(step(empty, [runs[3]!], 2), [runs[0]!], 2).tests.t!.quarantined).toBe(true);
  });
  it("the key is the error's signal and the diff: either changing restarts the streak", () => {
    const two = step(step(empty, [fixme()]), [fixme()]);
    const otherDiff: AppDiff = { ...diff, hunks: [{ ...diff.hunks[0]!, text: "@@ -1 +1 @@\n-<h1>Create an account</h1>\n+<h1>Sign up</h1>\n" }] };
    expect(step(two, [fixme()], 3, otherDiff).tests.t!.streak).toBe(1);
    expect(step(two, [fixme()], 3, diff, [{ test: "t", error: "Test timeout of 30000ms exceeded." }]).tests.t!.streak).toBe(1);
    expect(step(two, [fixme("x", "b.ts @@ -9 +9 @@")]).tests.t!.streak).toBe(3); // the model naming another hunk is not new input
  });
  it("green, drift or 0 = off never quarantine", () => {
    const two = step(step(empty, [fixme()]), [fixme()]);
    expect(step(two, [], 3, diff, []).tests).toEqual({});
    expect(step(two, [{ ...fixme(), verdict: "drift" }]).tests).toEqual({});
    expect(step(two, [fixme()], 0).tests.t!.quarantined).toBe(false);
  });
  it("lives in quarantine.json; an empty state removes the file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cairn-k4-"));
    try {
      expect(await readQuarantine(dir)).toEqual(empty);
      const q = step(empty, [fixme()], 1);
      await writeQuarantine(dir, q);
      expect(JSON.parse(await readFile(join(dir, "quarantine.json"), "utf8"))).toEqual(q);
      await writeQuarantine(dir, empty);
      await expect(readFile(join(dir, "quarantine.json"), "utf8")).rejects.toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("K8: the heal budget in the run summary", () => {
  it("used / max, what is left, and the quarantined tests that took no call", () => {
    expect(renderRunSummary({ runDir: "runs/x", repair: { used: 1, max: 1, quarantined: 2 } })).toContain(
      "  Repair:    1 / 1 LLM calls (diff diagnosis + repair attempts) · 0 left · 2 quarantined (no calls)",
    );
  });
});
