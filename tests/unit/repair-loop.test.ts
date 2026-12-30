import { describe, it, expect, vi } from "vitest";
import { runRepairLoop, failedTestsHint } from "../../src/agent/repair-loop.js";
import type { TriageResult } from "../../src/decider/uses/repair-triage.js";
import type { HealRecord } from "../../src/decider/uses/locator-heal.js";
import type { GeneratedSuite } from "../../src/codegen/index.js";
import type { ValidationReport } from "../../src/validate/index.js";

const report = (
  results: { test: string; status: "passed" | "failed" | "flaky"; error?: string }[],
  greenRatio: number,
): ValidationReport => ({ results, greenRatio, flakyCount: 0 });

/** Scripted generate/validate harness — no browser, no LLM. */
function harness(validations: ValidationReport[]) {
  const hints: (string | undefined)[] = [];
  let gen = 0;
  let val = 0;
  return {
    hints,
    genCount: (): number => gen,
    generate: async (hint?: string): Promise<GeneratedSuite> => {
      hints.push(hint);
      return { files: [{ path: `s${gen++}.spec.ts`, content: "// gen" }] };
    },
    validate: async (): Promise<ValidationReport> => validations[Math.min(val++, validations.length - 1)]!,
  };
}

describe("runRepairLoop (L1-04 #40 — shared validate⇄repair⇄keep-best)", () => {
  it("green on the first try → no repair (attempts 0, only the initial generate)", async () => {
    const h = harness([report([{ test: "t", status: "passed" }], 1)]);
    const r = await runRepairLoop({ generate: h.generate, validate: h.validate, maxRepair: 3 });
    expect(r.attempts).toBe(0);
    expect(r.bestValidation.greenRatio).toBe(1);
    expect(h.genCount()).toBe(1);
  });

  it("red → repair → green (attempts 1; the repair pass gets the failing test as a hint)", async () => {
    const h = harness([
      report([{ test: "t", status: "failed" }], 0),
      report([{ test: "t", status: "passed" }], 1),
    ]);
    const r = await runRepairLoop({ generate: h.generate, validate: h.validate, maxRepair: 3 });
    expect(r.attempts).toBe(1);
    expect(r.bestValidation.greenRatio).toBe(1);
    expect(h.hints[0]).toBeUndefined(); // initial generate — no hint
    expect(h.hints[1]).toContain("t"); // repair generate — failing test names
  });

  it("the repair hint carries the failing test's error (so codegen fixes the real cause, not just the name)", async () => {
    const h = harness([
      report([{ test: "TC-3", status: "failed", error: "strict mode violation: resolved to 3 elements" }], 0),
      report([{ test: "TC-3", status: "passed" }], 1),
    ]);
    const r = await runRepairLoop({ generate: h.generate, validate: h.validate, maxRepair: 3 });
    expect(r.attempts).toBe(1);
    expect(h.hints[1]).toContain("TC-3");
    expect(h.hints[1]).toContain("strict mode violation"); // the error reaches codegen, not just the name
  });

  it("persistent identical failures → stop early, NOT all maxRepair", async () => {
    const stuck = report([{ test: "a", status: "passed" }, { test: "b", status: "failed" }], 0.5);
    const h = harness([stuck, { ...stuck, results: [...stuck.results] }]);
    const r = await runRepairLoop({ generate: h.generate, validate: h.validate, maxRepair: 5 });
    expect(r.stoppedEarly).toBe(true);
    expect(r.attempts).toBe(1); // initial + 1 no-progress repair → bail (not 5)
    expect(r.bestValidation.greenRatio).toBe(0.5);
  });

  it("keeps repairing while improving, capped by maxRepair", async () => {
    const h = harness([
      report([{ test: "a", status: "failed" }], 0.2),
      report([{ test: "a", status: "failed" }], 0.4),
      report([{ test: "a", status: "failed" }], 0.6),
    ]);
    const r = await runRepairLoop({ generate: h.generate, validate: h.validate, maxRepair: 2 });
    expect(r.attempts).toBe(2);
    expect(r.stoppedEarly).toBe(false);
    expect(r.bestValidation.greenRatio).toBeCloseTo(0.6);
  });

  it("keep-best: a broken (0-test) regeneration does NOT replace the best", async () => {
    const h = harness([
      report([{ test: "a", status: "passed" }, { test: "b", status: "failed" }], 0.5),
      report([], 0), // broken regeneration
    ]);
    const r = await runRepairLoop({ generate: h.generate, validate: h.validate, maxRepair: 1 });
    expect(r.bestValidation.greenRatio).toBe(0.5); // kept, not dropped to 0
    expect(r.bestSuite.files[0]?.path).toBe("s0.spec.ts"); // the first (best) suite
  });

  it("with a lint dep, appends lint findings to the repair hint, keeping the failure cause (#57)", async () => {
    const h = harness([
      report([{ test: "t", status: "failed", error: "boom" }], 0),
      report([{ test: "t", status: "passed" }], 1),
    ]);
    const lint = (): string => "Flaky-hardening — fix these fragile patterns:\n- [bad-wait] s0.spec.ts: waitForTimeout";
    const r = await runRepairLoop({ generate: h.generate, validate: h.validate, maxRepair: 3, lint });
    expect(r.bestValidation.greenRatio).toBe(1);
    expect(h.hints[1]).toContain("t: boom");        // #73 failure cause preserved
    expect(h.hints[1]).toContain("Flaky-hardening"); // #57 lint findings appended
  });

  it("without a lint dep, the repair hint is byte-identical to failedTestsHint (#73 guard)", async () => {
    const h = harness([
      report([{ test: "t", status: "failed", error: "boom" }], 0),
      report([{ test: "t", status: "passed" }], 1),
    ]);
    await runRepairLoop({ generate: h.generate, validate: h.validate, maxRepair: 3 });
    expect(h.hints[1]).toBe("- t: boom"); // nothing appended
  });
});

describe("runRepairLoop — a suite that did not load (#406)", () => {
  it("its reason goes into the hint, and a suite that ran, red or not, is kept over it", async () => {
    const broken: ValidationReport = { results: [{ test: "a.spec.ts did not load", status: "failed", incomplete: true, notLoaded: true, error: "ReferenceError: x" }], greenRatio: 0, flakyCount: 0 };
    const h = harness([broken, report([{ test: "t", status: "failed", error: "boom" }], 0)]);
    const r = await runRepairLoop({ generate: h.generate, validate: h.validate, maxRepair: 1 });
    expect(h.hints[1]).toContain("a.spec.ts did not load: ReferenceError: x");
    expect(r.bestValidation.results[0]!.test).toBe("t");
  });
});

describe("runRepairLoop with repair-triage (ADR-0022, spec §6.1)", () => {
  const two = report(
    [
      { test: "a", status: "failed", error: "500 Internal Server Error" },
      { test: "b", status: "failed", error: "Timeout 5000ms exceeded" },
    ],
    0,
  );
  const tr = (test: string, category: TriageResult["category"], exclude: boolean): TriageResult => ({
    test,
    category,
    confidence: 0.9,
    exclude,
  });

  it("failedTestsHint without triage (or with an empty one) is byte-identical to today's", () => {
    expect(failedTestsHint(two.results, new Map())).toBe(failedTestsHint(two.results));
    expect(failedTestsHint(two.results)).toBe("- a: 500 Internal Server Error\n- b: Timeout 5000ms exceeded");
  });

  it("an excluded test leaves the hint and is reported as not repaired; a confident category tags the rest", async () => {
    const h = harness([two, report([{ test: "a", status: "failed", error: "500 Internal Server Error" }, { test: "b", status: "passed" }], 0.5)]);
    const triage = vi.fn(async () => [tr("a", "app-bug", true), tr("b", "timing", false)]);
    const r = await runRepairLoop({ generate: h.generate, validate: h.validate, maxRepair: 1, triage });
    expect(h.hints[1]).toBe("- b [triage: timing]: Timeout 5000ms exceeded");
    expect(r.notRepaired).toEqual([tr("a", "app-bug", true)]);
    expect(r.attempts).toBe(1);
  });

  it("triage answers nothing confident → the hint is exactly today's", async () => {
    const h = harness([two, report([{ test: "a", status: "passed" }, { test: "b", status: "passed" }], 1)]);
    const r = await runRepairLoop({ generate: h.generate, validate: h.validate, maxRepair: 1, triage: async () => [] });
    expect(h.hints[1]).toBe(failedTestsHint(two.results));
    expect("notRepaired" in r).toBe(false);
  });

  it("everything excluded → the loop ends before spending an attempt, and says why", async () => {
    const h = harness([two]);
    const progress: string[] = [];
    const r = await runRepairLoop({
      generate: h.generate,
      validate: h.validate,
      maxRepair: 3,
      onProgress: (e) => progress.push(e),
      triage: async () => [tr("a", "app-bug", true), tr("b", "env-or-session", true)],
    });
    expect(r.attempts).toBe(0);
    expect(h.genCount()).toBe(1); // only the initial generation
    expect(r.notRepaired).toHaveLength(2);
    expect(progress.join("\n")).toMatch(/repair — skipped: .*2 failing test/);
  });

  it("a test excluded once is not sent to the decider again while it fails the same way", async () => {
    const still = report(
      [
        { test: "a", status: "failed", error: "500 Internal Server Error" },
        { test: "b", status: "failed", error: "Timeout 2" },
      ],
      0.1,
    );
    const h = harness([
      two,
      still,
      report([{ test: "a", status: "failed", error: "500 Internal Server Error" }, { test: "b", status: "passed" }], 0.5),
    ]);
    const triage = vi.fn(async (failedTests: { test: string }[]) =>
      failedTests.map((t) => (t.test === "a" ? tr("a", "app-bug", true) : tr("b", "timing", false))),
    );
    const r = await runRepairLoop({ generate: h.generate, validate: h.validate, maxRepair: 2, triage });
    expect(triage.mock.calls[0]![0].map((t) => t.test)).toEqual(["a", "b"]);
    expect(triage.mock.calls[1]![0].map((t) => t.test)).toEqual(["b"]);
    expect(h.hints[2]).toBe("- b [triage: timing]: Timeout 2");
    expect(r.notRepaired).toEqual([tr("a", "app-bug", true)]);
  });

  it("green on the first try → triage is never called", async () => {
    const h = harness([report([{ test: "t", status: "passed" }], 1)]);
    const triage = vi.fn(async () => []);
    await runRepairLoop({ generate: h.generate, validate: h.validate, maxRepair: 3, triage });
    expect(triage).not.toHaveBeenCalled();
  });

  /** A decider that calls a 500 an app bug and anything else a locator problem. */
  const byError = () =>
    vi.fn(async (failed: ValidationReport["results"]) =>
      failed.map((r) => (r.error?.startsWith("500") ? tr(r.test, "app-bug", true) : tr(r.test, "locator-missing", false))),
    );

  it("an excluded test that passes after a repair is not reported as not repaired", async () => {
    const h = harness([two, report([{ test: "a", status: "passed" }, { test: "b", status: "passed" }], 1)]);
    const r = await runRepairLoop({ generate: h.generate, validate: h.validate, maxRepair: 3, triage: byError() });
    expect(r.bestValidation.greenRatio).toBe(1);
    expect("notRepaired" in r).toBe(false);
  });

  it("a test whose failure changed is asked about again — a stale verdict never keeps it out of repair", async () => {
    const script = [
      two,
      report([{ test: "a", status: "passed" }, { test: "b", status: "failed", error: "Timeout 5000ms exceeded" }], 0.5),
      report([{ test: "a", status: "failed", error: "locator resolved to 0 elements" }, { test: "b", status: "passed" }], 0.5),
      report([{ test: "a", status: "passed" }, { test: "b", status: "passed" }], 1),
    ];
    const withTriage = harness(script);
    const triage = byError();
    const r = await runRepairLoop({ generate: withTriage.generate, validate: withTriage.validate, maxRepair: 3, triage });
    const without = await runRepairLoop({ ...harness(script), maxRepair: 3 });
    expect(r.attempts).toBe(without.attempts); // 3: the same convergence as without a decider
    expect(r.bestValidation.greenRatio).toBe(1);
    // b failed the same way twice: asked once, its verdict still tags the second hint. a's new failure is asked anew.
    expect(triage.mock.calls.map((c) => c[0].map((t) => `${t.test}|${t.error}`))).toEqual([
      ["a|500 Internal Server Error", "b|Timeout 5000ms exceeded"],
      ["a|locator resolved to 0 elements"],
    ]);
    expect(withTriage.hints[2]).toBe("- b [triage: locator-missing]: Timeout 5000ms exceeded");
    expect(withTriage.hints[3]).toBe("- a [triage: locator-missing]: locator resolved to 0 elements");
    expect("notRepaired" in r).toBe(false);
  });

  it("Not repaired comes from the KEPT suite, not the last one: a test passing there is not listed", async () => {
    const h = harness([
      report([{ test: "a", status: "failed", error: "500 Internal Server Error" }, { test: "b", status: "failed", error: "locator X" }], 0),
      report([{ test: "a", status: "passed" }, { test: "b", status: "failed", error: "locator X2" }], 0.5), // kept
      report([{ test: "a", status: "failed", error: "500 Internal Server Error (2)" }, { test: "b", status: "failed", error: "locator X3" }], 0),
    ]);
    const triage = byError();
    const r = await runRepairLoop({ generate: h.generate, validate: h.validate, maxRepair: 2, triage });
    expect(r.bestValidation.greenRatio).toBe(0.5);
    expect("notRepaired" in r).toBe(false); // a fails with a 500 in the LAST validation only
    expect(triage).toHaveBeenCalledTimes(2); // the two loop heads; the discarded last suite is never asked about
  });

  it("after the loop only tests excluded earlier are asked: a new failure in the kept suite was never kept out of repair", async () => {
    const h = harness([
      report(
        [
          { test: "a", status: "failed", error: "500 Internal Server Error" },
          { test: "b", status: "failed", error: "locator X" },
          { test: "c", status: "passed" },
          { test: "d", status: "failed", error: "locator Y" },
        ],
        0.25,
      ),
      // kept AND last: b now fails with a 500 (it had a locator verdict), c fails for the first time
      report(
        [
          { test: "a", status: "passed" },
          { test: "b", status: "failed", error: "500 boom" },
          { test: "c", status: "failed", error: "500 new" },
          { test: "d", status: "passed" },
        ],
        0.5,
      ),
    ]);
    const triage = byError();
    const r = await runRepairLoop({ generate: h.generate, validate: h.validate, maxRepair: 1, triage });
    expect(r.bestValidation.greenRatio).toBe(0.5);
    expect(triage).toHaveBeenCalledTimes(1); // the loop head only
    expect("notRepaired" in r).toBe(false);
  });

  it("a failure is asked once: a doubt that sent it to repair is not overturned by a later answer", async () => {
    // a's "locator X" gets no confident answer at the first head; any later ask would call it an app bug.
    const seen = new Set<string>();
    const triage = vi.fn(async (failed: ValidationReport["results"]) =>
      failed.flatMap((r) => {
        const key = `${r.test}|${r.error}`;
        const first = !seen.has(key);
        seen.add(key);
        if (r.error?.startsWith("500") || (!first && r.test === "a")) return [tr(r.test, "app-bug", true)];
        return r.test === "a" ? [] : [tr(r.test, "locator-missing", false)];
      }),
    );
    const h = harness([
      report([{ test: "a", status: "failed", error: "locator X" }, { test: "b", status: "failed", error: "locator Y" }, { test: "c", status: "passed" }], 0.34),
      report([{ test: "a", status: "failed", error: "500 boom" }, { test: "b", status: "failed", error: "locator Y" }, { test: "c", status: "failed", error: "locator Z" }], 0),
      report([{ test: "a", status: "failed", error: "500 boom" }, { test: "b", status: "failed", error: "locator Y2" }, { test: "c", status: "failed", error: "locator Z" }], 0),
    ]);
    const r = await runRepairLoop({ generate: h.generate, validate: h.validate, maxRepair: 2, triage });
    expect(r.bestValidation.greenRatio).toBe(0.34); // the kept suite is the first: a failed there with "locator X"
    // b's "locator Y" is not asked twice; after the loop, a's "locator X" (the kept suite's) is not asked again.
    expect(triage.mock.calls.map((c) => c[0].map((t) => `${t.test}|${t.error}`))).toEqual([
      ["a|locator X", "b|locator Y"],
      ["a|500 boom", "c|locator Z"],
    ]);
    expect("notRepaired" in r).toBe(false); // a went into repair on "locator X" — it is not reported as excluded
  });

  it("the kept suite is the last, never-triaged one: an excluded test failing there with reworded text is asked once more and still reported", async () => {
    const run = (a: string, b: "passed" | "failed", c: "passed" | "failed", green: number) =>
      report(
        [
          { test: "a", status: "failed", error: `500 Internal Server Error (${a})` },
          { test: "b", status: b, ...(b === "failed" ? { error: "locator resolved to 0 elements" } : {}) },
          { test: "c", status: c, ...(c === "failed" ? { error: "locator resolved to 0 elements" } : {}) },
        ],
        green,
      );
    const h = harness([run("9 × retried", "failed", "failed", 0), run("8 × retried", "passed", "failed", 0.34), run("7 × retried", "passed", "passed", 0.67)]);
    const triage = byError();
    const r = await runRepairLoop({ generate: h.generate, validate: h.validate, maxRepair: 2, triage });
    expect(r.bestValidation.greenRatio).toBe(0.67); // the last validation is the kept one
    expect(triage.mock.calls.at(-1)![0]).toEqual([expect.objectContaining({ test: "a", error: "500 Internal Server Error (7 × retried)" })]);
    expect(r.notRepaired).toEqual([expect.objectContaining({ test: "a", category: "app-bug" })]);
  });
});

describe("runRepairLoop with locator-heal (ADR-0022, spec §6.6)", () => {
  const ERR = "waiting for getByRole('button', { name: 'Sign' })";
  const verdict = (test: string): TriageResult => ({ test, category: "locator-missing", confidence: 0.9, exclude: false });
  const proposal = (test: string): HealRecord => ({
    test,
    from: "getByRole('button', { name: 'Sign' })",
    to: "getByRole('button', { name: 'Sign in', exact: true })",
    confidence: 0.9,
  });
  const LINE = " → replace getByRole('button', { name: 'Sign' }) with getByRole('button', { name: 'Sign in', exact: true }) (verified: 1 match)";
  /** Triage calls every failure of the named tests a locator failure. */
  const locatorTriage = (...tests: string[]) =>
    vi.fn(async (failed: ValidationReport["results"]) => failed.filter((r) => tests.includes(r.test)).map((r) => verdict(r.test)));

  it("a verified proposal travels with its test in the hint, and the kept suite reports it", async () => {
    const h = harness([report([{ test: "a", status: "failed", error: ERR }], 0), report([{ test: "a", status: "passed" }], 1)]);
    const heal = vi.fn(async (r: ValidationReport["results"][number]) => proposal(r.test));
    const progress: string[] = [];
    const r = await runRepairLoop({ generate: h.generate, validate: h.validate, maxRepair: 2, triage: locatorTriage("a"), heal, onProgress: (e) => progress.push(e) });
    expect(heal).toHaveBeenCalledWith({ test: "a", status: "failed", error: ERR }, verdict("a"));
    expect(h.hints[1]).toBe(`- a [triage: locator-missing]: ${ERR}\n ${LINE}`);
    expect(r.healed).toEqual([proposal("a")]);
    expect(progress.join("\n")).toMatch(/repair — locator-heal: a verified replacement for 1 test/);
  });

  it("no proposal → the hint is exactly triage's, and nothing is reported healed", async () => {
    const h = harness([report([{ test: "a", status: "failed", error: ERR }], 0), report([{ test: "a", status: "passed" }], 1)]);
    const r = await runRepairLoop({ generate: h.generate, validate: h.validate, maxRepair: 2, triage: locatorTriage("a"), heal: async () => undefined });
    expect(h.hints[1]).toBe(`- a [triage: locator-missing]: ${ERR}`);
    expect("healed" in r).toBe(false);
  });

  it("without a triage verdict heal is never asked", async () => {
    const h = harness([report([{ test: "a", status: "failed", error: ERR }], 0), report([{ test: "a", status: "passed" }], 1)]);
    const heal = vi.fn(async () => proposal("a"));
    await runRepairLoop({ generate: h.generate, validate: h.validate, maxRepair: 2, triage: async () => [], heal });
    expect(heal).not.toHaveBeenCalled();
  });

  it("a failure is healed once while it fails the same way; a changed failure is asked again", async () => {
    const ERR2 = "waiting for getByRole('button', { name: 'Sign-in' })";
    const h = harness([
      report([{ test: "a", status: "failed", error: ERR }, { test: "b", status: "failed", error: "x" }, { test: "c", status: "failed", error: "y" }], 0),
      report([{ test: "a", status: "failed", error: ERR }, { test: "b", status: "passed" }, { test: "c", status: "failed", error: "y" }], 0.33),
      report([{ test: "a", status: "failed", error: ERR2 }, { test: "b", status: "passed" }, { test: "c", status: "passed" }], 0.67),
      report([{ test: "a", status: "passed" }, { test: "b", status: "passed" }, { test: "c", status: "passed" }], 1),
    ]);
    const heal = vi.fn(async (r: ValidationReport["results"][number]) => proposal(r.test));
    const r = await runRepairLoop({ generate: h.generate, validate: h.validate, maxRepair: 3, triage: locatorTriage("a"), heal });
    expect(heal.mock.calls.map(([f]) => f.error)).toEqual([ERR, ERR2]);
    expect(h.hints[2]).toContain(LINE); // the same failure keeps its proposal without asking again
    expect(r.healed).toEqual([proposal("a")]);
  });

  it("healed lists only the proposals in the kept suite's hint: a repair that made things worse proposed nothing kept", async () => {
    const h = harness([
      report([{ test: "a", status: "failed", error: ERR }, { test: "b", status: "passed" }], 0.5),
      report([{ test: "a", status: "failed", error: ERR }, { test: "b", status: "failed", error: "boom" }], 0),
    ]);
    const heal = vi.fn(async (r: ValidationReport["results"][number]) => proposal(r.test));
    const r = await runRepairLoop({ generate: h.generate, validate: h.validate, maxRepair: 1, triage: locatorTriage("a"), heal });
    expect(heal).toHaveBeenCalledTimes(1);
    expect(r.bestValidation.greenRatio).toBe(0.5); // the initial suite is kept
    expect("healed" in r).toBe(false);
  });

  describe("rerunPassed: how the healed test ended in the run after the replacement", () => {
    const FROM = "getByRole('button', { name: 'Sign' })";
    const CHECK = "await expect(page).toHaveURL('/home');";
    const code = (...body: string[]): GeneratedSuite => ({
      files: [{ path: "a.spec.ts", content: `test('a', async ({ page }) => {\n${body.join("\n")}\n});\ntest('b', async ({ page }) => {\n  await page.${proposal("a").to}.click();\n});\n` }],
    });
    const RED = report([{ test: "a", status: "failed", error: ERR }, { test: "b", status: "failed", error: "x" }], 0);
    const healedOf = async (after: GeneratedSuite, second: ValidationReport): Promise<HealRecord[] | undefined> => {
      const suites = [code(`await page.${FROM}.click();`, CHECK), after];
      const runs = [RED, second];
      const r = await runRepairLoop({
        generate: async () => suites.shift()!,
        validate: async () => runs.shift()!,
        maxRepair: 1,
        triage: locatorTriage("a"),
        heal: async (f) => proposal(f.test),
      });
      return r.healed;
    };
    // as a model may write it: other quotes, other line breaks
    const REPLACED = `await page.getByRole("button", {\n  name: "Sign in",\n  exact: true\n}).click();`;
    const bPassed = { test: "b", status: "passed" as const };

    it("true when the test holds the replacement and passed, false when it failed again", async () => {
      expect(await healedOf(code(REPLACED, CHECK), report([{ test: "a", status: "passed" }, bPassed], 1))).toEqual([{ ...proposal("a"), rerunPassed: true }]);
      expect(await healedOf(code(REPLACED, CHECK), report([{ test: "a", status: "failed", error: "boom" }, bPassed], 0.5))).toEqual([{ ...proposal("a"), rerunPassed: false }]);
    });

    it("absent when the test passed without the replacement: step removed, only in a comment, or the old locator is still there", async () => {
      const green = report([{ test: "a", status: "passed" }, bPassed], 1);
      for (const body of [[CHECK], [`// ${proposal("a").to}`, CHECK], [REPLACED, `await page.${FROM}.click();`, CHECK]]) {
        expect(await healedOf(code(...body), green)).toEqual([proposal("a")]);
      }
    });

    it("absent when the repair also removed a check of the test: the pass may come from that", async () => {
      expect(await healedOf(code(REPLACED), report([{ test: "a", status: "passed" }, bPassed], 1))).toEqual([proposal("a")]);
    });

    it("absent when the run has no result for the test, or an incomplete one", async () => {
      expect(await healedOf(code(REPLACED, CHECK), report([bPassed], 1))).toEqual([proposal("a")]);
      const cut: ValidationReport = { results: [{ test: "a", status: "flaky", incomplete: true }, bPassed], greenRatio: 0.5, flakyCount: 1 };
      expect(await healedOf(code(REPLACED, CHECK), cut)).toEqual([proposal("a")]);
    });
  });

  it("heals one failure at a time — they share one browser page", async () => {
    const h = harness([
      report([{ test: "a", status: "failed", error: ERR }, { test: "b", status: "failed", error: ERR }], 0),
      report([{ test: "a", status: "passed" }, { test: "b", status: "passed" }], 1),
    ]);
    let inFlight = 0;
    let peak = 0;
    const heal = vi.fn(async (): Promise<HealRecord | undefined> => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((res) => setTimeout(res, 5));
      inFlight -= 1;
      return undefined;
    });
    await runRepairLoop({ generate: h.generate, validate: h.validate, maxRepair: 1, triage: locatorTriage("a", "b"), heal });
    expect(heal).toHaveBeenCalledTimes(2);
    expect(peak).toBe(1);
  });
});

describe("runRepairLoop — errors in the generated code are repaired before the suite is run (#226)", () => {
  const bad = (): GeneratedSuite => ({ files: [{ path: "s.spec.ts", content: "await page.mouse.click(1, 1);" }] });
  const errorsOf = (s: GeneratedSuite) =>
    s.files.flatMap((f) => (f.content.includes("mouse.click") ? [{ file: f.path, kind: "mouse-click" as const, detail: "line 1: page.mouse.click clicks at coordinates" }] : []));

  it("a suite with an error is not run; the error is the repair hint; the clean suite is then run and kept", async () => {
    const hints: (string | undefined)[] = [];
    const validate = vi.fn(async () => report([{ test: "t", status: "passed" }], 1));
    let n = 0;
    const r = await runRepairLoop({
      generate: async (hint) => {
        hints.push(hint);
        return n++ === 0 ? bad() : { files: [{ path: "ok.spec.ts", content: "// fine" }] };
      },
      validate,
      errors: errorsOf,
      maxRepair: 3,
    });
    expect(validate).toHaveBeenCalledTimes(1); // only the clean suite ran
    expect(hints[0]).toBeUndefined();
    expect(hints[1]).toContain("mouse-click");
    expect(hints[1]).toContain("page.mouse.click clicks at coordinates");
    expect(r.attempts).toBe(1);
    expect(r.bestSuite.files[0]!.path).toBe("ok.spec.ts");
    expect(r.bestValidation.greenRatio).toBe(1);
  });

  it("an error that is not fixed stops the loop early (same failure twice) and shows in the kept validation", async () => {
    const validate = vi.fn(async () => report([{ test: "t", status: "passed" }], 1));
    const r = await runRepairLoop({ generate: async () => bad(), validate, errors: errorsOf, maxRepair: 5 });
    expect(validate).not.toHaveBeenCalled();
    expect(r.stoppedEarly).toBe(true);
    expect(r.attempts).toBeLessThan(5);
    expect(r.bestValidation.results[0]).toMatchObject({ status: "failed", test: expect.stringContaining("mouse-click") });
    expect(r.bestValidation.results[0]!.error).toContain("page.mouse.click");
  });

  it("without `errors` the loop is what it was", async () => {
    const validate = vi.fn(async () => report([{ test: "t", status: "passed" }], 1));
    await runRepairLoop({ generate: async () => bad(), validate, maxRepair: 2 });
    expect(validate).toHaveBeenCalledTimes(1);
  });
});

describe("runRepairLoop — a repair that removes a check is reported (#408)", () => {
  const spec = (...checks: string[]): GeneratedSuite => ({ files: [{ path: "a.spec.ts", content: `test('t', async ({ page }) => {\n${checks.join("\n")}\n});` }] });
  const heading = "await expect(page.getByRole('heading')).toBeVisible();";
  const twelve = "await expect(page.getByRole('listitem')).toHaveCount(12);";
  const run = async (suites: GeneratedSuite[], green: number[]) => {
    const said: string[] = [];
    let g = 0;
    let v = 0;
    const r = await runRepairLoop({
      generate: async () => suites[g++]!,
      // another error each time, so the loop does not stop for lack of progress
      validate: async () => report([{ test: "t", status: green[v] === 1 ? "passed" : "failed", error: `Error: locator.click: Timeout ${v}ms\nwaiting for getByText('${v}')` }], green[v++]!),
      maxRepair: suites.length - 1,
      onProgress: (l) => said.push(l),
    });
    return { r, said: said.filter((l) => l.includes("has fewer")) };
  };

  it("green because the check is gone: named in the log and in the result", async () => {
    const { r, said } = await run([spec(heading, twelve), spec(heading)], [0, 1]);
    expect(r.bestValidation.greenRatio).toBe(1);
    expect(r.droppedByRepair).toEqual([{ attempt: 1, matcher: "toHaveCount", before: 1, after: 0, gone: [twelve] }]);
    expect(said).toEqual([`repair — attempt 1 has fewer checks: toHaveCount 1 → 0; gone: ${twelve}`]);
  });

  const press = "await page.getByRole('button', { name: 'Place the order' }).click();";
  it("green because the click is gone: named in the log and in the result", async () => {
    const { r, said } = await run([spec(press, heading), spec(heading)], [0, 1]);
    expect(r.droppedByRepair).toEqual([{ attempt: 1, matcher: "click()", before: 1, after: 0, gone: [press] }]);
    expect(said).toEqual([`repair — attempt 1 has fewer actions: click() 1 → 0; gone: ${press}`]);
  });

  it("a click with a corrected locator, or a fill typed key by key, is not a removed action", async () => {
    const fill = "await page.getByLabel('Name').fill('John Doe');";
    const { r, said } = await run([spec(press, fill), spec(press.replace("Place the", "Send"), fill.replace("fill", "pressSequentially"))], [0, 1]);
    expect(r.droppedByRepair).toBeUndefined();
    expect(said).toEqual([]);
  });

  it("a corrected locator, or a check moved into a helper, is not a removed check", async () => {
    const moved = spec(heading.replace("heading", "banner"), "await twelveItems(page);");
    moved.files.push({ path: "helper.ts", content: `export const twelveItems = async (page) => { ${twelve} };` });
    const { r, said } = await run([spec(heading, twelve), moved], [0, 1]);
    expect(r.droppedByRepair).toBeUndefined();
    expect(said).toEqual([]);
  });

  it("a check that turned into its opposite is a removed one", async () => {
    const { r } = await run([spec(heading), spec(heading.replace(").toBe", ").not.toBe"))], [0, 1]);
    expect(r.droppedByRepair).toMatchObject([{ matcher: "toBeVisible", before: 1, after: 0 }]);
  });

  it("put back by a later attempt: in the log, not in the result", async () => {
    const { r, said } = await run([spec(heading, twelve), spec(heading), spec(heading, twelve)], [0, 0, 1]);
    expect(said).toHaveLength(1);
    expect(r.droppedByRepair).toBeUndefined();
  });
});

describe("runRepairLoop — a name that differs from the page only by case (#354)", () => {
  const SNAPSHOT = [
    "- main [ref=e2]:",
    '  - heading "Create an account" [level=1] [ref=e3]',
    "  - text: Full name",
    '  - textbox "Full name" [ref=e5]',
    '  - button "Sign up" [ref=e7]',
  ].join("\n");
  const timeout = (locator: string): string =>
    `Test timeout of 30000ms exceeded.\n\nError: locator.fill: Test timeout of 30000ms exceeded.\nCall log:\n  - waiting for ${locator}`;
  const spec = (label: string): GeneratedSuite => ({
    files: [{ path: "t.spec.ts", content: `await page.getByLabel('${label}', { exact: true }).fill('John Doe');` }],
  });

  /** A codegen that sees no page: it changes a locator only when the hint names the replacement. */
  function caseOnlyHarness() {
    const hints: (string | undefined)[] = [];
    return {
      hints,
      generate: async (hint?: string): Promise<GeneratedSuite> => {
        hints.push(hint);
        return spec(hint?.includes("getByLabel('Full name', { exact: true })") ? "Full name" : "Full Name");
      },
    };
  }

  it("heals getByLabel from Playwright's page snapshot, with no decider, and does not stop on no progress", async () => {
    const h = caseOnlyHarness();
    let current: GeneratedSuite | undefined;
    const red: ValidationReport = {
      results: [{ test: "Sign up", status: "failed", error: timeout("getByLabel('Full Name', { exact: true })"), pageSnapshot: SNAPSHOT }],
      greenRatio: 0,
      flakyCount: 0,
    };
    const r = await runRepairLoop({
      generate: async (hint) => (current = await h.generate(hint)),
      validate: async () => (current!.files[0]!.content.includes("'Full name'") ? report([{ test: "Sign up", status: "passed" }], 1) : red),
      maxRepair: 3,
    });
    expect(h.hints[1]).toContain("replace getByLabel('Full Name', { exact: true }) with getByLabel('Full name', { exact: true })");
    expect(r.stoppedEarly).toBe(false);
    expect(r.bestValidation.greenRatio).toBe(1);
    expect(r.healed).toEqual([
      { test: "Sign up", from: "getByLabel('Full Name', { exact: true })", to: "getByLabel('Full name', { exact: true })", confidence: 1 },
    ]);
  });

  it("heals getByRole the same way, keeping the role", async () => {
    const h = harness([
      { results: [{ test: "t", status: "failed", error: timeout("getByRole('button', { name: 'Sign Up', exact: true })"), pageSnapshot: SNAPSHOT }], greenRatio: 0, flakyCount: 0 },
      report([{ test: "t", status: "passed" }], 1),
    ]);
    await runRepairLoop({ generate: h.generate, validate: h.validate, maxRepair: 2 });
    expect(h.hints[1]).toContain("with getByRole('button', { name: 'Sign up', exact: true })");
  });

  it("heals a guessed exact label that differs from the page by a hyphen: Email → E-mail (#359)", async () => {
    // Playwright's snapshot of the live 0.14.3 run's page, as error-context.md printed it.
    const live = [
      "- main [ref=e2]:",
      '  - heading "Create an account" [level=1] [ref=e3]',
      "  - generic [ref=e4]:",
      "    - text: Full name",
      '    - textbox "Full name" [ref=e5]',
      "    - text: E-mail",
      '    - textbox "E-mail" [ref=e6]',
      '    - button "Sign up" [ref=e7]',
      "  - status",
    ].join("\n");
    const h = harness([
      { results: [{ test: "t", status: "failed", error: timeout("getByLabel('Email', { exact: true })"), pageSnapshot: live }], greenRatio: 0, flakyCount: 0 },
      report([{ test: "t", status: "passed" }], 1),
    ]);
    const r = await runRepairLoop({ generate: h.generate, validate: h.validate, maxRepair: 2 });
    expect(h.hints[1]).toContain("replace getByLabel('Email', { exact: true }) with getByLabel('E-mail', { exact: true })");
    expect(r.healed).toEqual([{ test: "t", from: "getByLabel('Email', { exact: true })", to: "getByLabel('E-mail', { exact: true })", confidence: 1 }]);
  });

  it("keeps the page snapshot out of the validation it returns (it holds what a test typed)", async () => {
    const h = harness([{ results: [{ test: "t", status: "failed", error: "boom", pageSnapshot: SNAPSHOT }], greenRatio: 0, flakyCount: 0 }]);
    const r = await runRepairLoop({ generate: h.generate, validate: h.validate, maxRepair: 0 });
    expect(r.bestValidation.results).toEqual([{ test: "t", status: "failed", error: "boom" }]);
  });

  it("offers nothing when the page has no such name, two elements share it, or the locator did not ask for case", async () => {
    const twice = `${SNAPSHOT}\n  - textbox "Full name" [ref=e9]`;
    for (const [locator, snap] of [
      ["getByLabel('Surname', { exact: true })", SNAPSHOT],
      ["getByLabel('Full Name', { exact: true })", twice],
      ["getByRole('link', { name: 'Sign Up', exact: true })", SNAPSHOT], // a button, not a link
      ["getByLabel('Sign Up', { exact: true })", SNAPSHOT], // a button is named by its text, not a label
      ["getByLabel('Full Name')", SNAPSHOT], // no exact: Playwright ignored case already, so case is not why it failed
    ] as const) {
      const h = harness([
        { results: [{ test: "t", status: "failed", error: timeout(locator), pageSnapshot: snap }], greenRatio: 0, flakyCount: 0 },
        report([{ test: "t", status: "passed" }], 1),
      ]);
      const r = await runRepairLoop({ generate: h.generate, validate: h.validate, maxRepair: 2 });
      expect(h.hints[1]).not.toContain("replace ");
      expect(r.healed).toBeUndefined();
    }
  });
});
