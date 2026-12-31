import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { causeFromError } from "../agent/failure-cause.js";
import type { HealRecord } from "../decider/uses/locator-heal.js";
import type { CostReport } from "../llm/cost.js";
import type { ValidationReport } from "./index.js";
import type { TestStatus } from "./runner.js";

/**
 * #389: the execution receipt - what a validation run proved, for a reader that must not trust «green» on its word.
 * HOW a test went red is `failureClass`; WHY is K3's cause (ADR-0028), which stays where it is.
 */
export const FAILURE_CLASSES = ["assertion", "timeout", "action-timeout", "environment", "other"] as const;
export type FailureClass = (typeof FAILURE_CLASSES)[number];

/** `--strict-exit`: a test did not run to a result, or nothing ran. The code `cairn api` and `mcp-test` use for «nothing proven». */
export const INCOMPLETE_EXIT_CODE = 5;

export interface ExecutionReceipt {
  /** `failed` wins over `incomplete`; `passed` only when every planned test passed in every run. */
  verdict: "passed" | "failed" | "incomplete";
  planned: number;
  passed: number;
  failed: number;
  incomplete: number;
  /** Failed tests by class; a class with none is absent. */
  failures: Partial<Record<FailureClass, number>>;
  /** Tests that passed and prove less than a pass says. */
  weakPasses: {
    onRetry: number;
    /** Absent when no result says how many assertions ran (the user's own suite, run with its own config). */
    withoutAssertion?: number;
    /** #415: sent a write that nothing read back before an assertion. Absent when a passed test's writes were blocked or not recorded. */
    withoutReadBack?: number;
  };
}

const COLOUR = /\u001b\[[0-9;]*m/g;

/** The class of one failed attempt, from Playwright's status and error (which may carry colour codes, inside `expect(` too). */
export function failureClassOf(status: TestStatus | undefined, raw: string | undefined): FailureClass {
  const error = raw?.replace(COLOUR, "") ?? "";
  const cause = causeFromError(error)?.cause;
  if (cause === "environment" || cause === "dependency") return "environment";
  if (status === "timedOut" || /^Test timeout of \d+ms exceeded/.test(error)) return "timeout";
  if (/\bexpect(?:\.\w+)*\(/.test(error)) return "assertion";
  if (/\bTimeout \d+ms exceeded/i.test(error)) return "action-timeout";
  return "other";
}

type Validated = Pick<ValidationReport, "results" | "heldBack">;

/** Derived from the final results each time, so it cannot disagree with them after a repair or a replay. */
export function executionReceipt({ results, heldBack = [] }: Validated): ExecutionReceipt {
  const passed = results.filter((r) => r.status === "passed");
  const incomplete = results.filter((r) => r.status !== "passed" && r.incomplete);
  const failed = results.filter((r) => r.status !== "passed" && !r.incomplete);
  const notRun = incomplete.length + heldBack.length;
  const failures: ExecutionReceipt["failures"] = {};
  for (const r of failed) {
    const c = r.failureClass ?? failureClassOf(undefined, r.error);
    failures[c] = (failures[c] ?? 0) + 1;
  }
  const recorded = results.some((r) => r.writeNotReadBack !== undefined) && passed.every((r) => r.writeNotReadBack !== undefined);
  const counted = results.some((r) => r.assertions !== undefined);
  return {
    verdict: failed.length ? "failed" : notRun || !results.length ? "incomplete" : "passed",
    planned: results.length + heldBack.length,
    passed: passed.length,
    failed: failed.length,
    incomplete: notRun,
    failures,
    weakPasses: {
      onRetry: passed.filter((r) => r.passedOnRetry).length,
      ...(counted ? { withoutAssertion: passed.filter((r) => r.assertions === 0).length } : {}),
      ...(recorded ? { withoutReadBack: passed.filter((r) => r.writeNotReadBack).length } : {}),
    },
  };
}

/**
 * The green share with its weak passes named beside it. A test that never reads its write back from the server may still
 * check a great deal, so these are counted, not taken off the share.
 */
export function greenShare(v: Pick<ValidationReport, "results" | "greenRatio">): string {
  const { withoutAssertion = 0, onRetry, withoutReadBack = 0 } = executionReceipt(v).weakPasses;
  const weak = [
    ...(withoutAssertion ? [`${withoutAssertion} checked nothing`] : []),
    ...(onRetry ? [`${onRetry} passed on a retry`] : []),
    ...(withoutReadBack ? [`${withoutReadBack} did not read a write back`] : []),
  ];
  return `${Math.round(v.greenRatio * 100)}% green${weak.length ? ` (${weak.join(", ")})` : ""}`;
}

/** The exit code of a run with `--strict-exit`; no validation at all proves nothing. */
export function strictExitCode(validation: Validated | undefined): number {
  const { verdict } = executionReceipt(validation ?? { results: [] });
  return verdict === "passed" ? 0 : verdict === "failed" ? 1 : INCOMPLETE_EXIT_CODE;
}

/**
 * `automate` writes no report.json of its own (the one in the run is the design's), so its receipt is a file beside it.
 * Without a validation the file goes: an earlier run's receipt does not speak for specs written now.
 * `cost` and `healed` are the keys `explore` has in its report.json; `healed` is absent when nothing was healed.
 */
export async function writeReceipt(runDir: string, validation: Validated | undefined, run: { cost?: CostReport; healed?: HealRecord[] } = {}): Promise<void> {
  const file = join(runDir, "receipt.json");
  if (!validation) return rm(file, { force: true });
  // the error and the page stay out: they may hold what the page showed, and the receipt is made to be passed on.
  // #406: a file that did not load met no page, and its reason is all there is to say.
  const tests = validation.results.map((r) => ({ ...r, error: r.notLoaded ? r.error : undefined, pageSnapshot: undefined, dialogs: undefined }));
  await writeFile(file, JSON.stringify({ schemaVersion: 1, ...executionReceipt(validation), tests, ...(validation.heldBack?.length ? { heldBack: validation.heldBack } : {}), ...run }, null, 2), "utf8");
}
