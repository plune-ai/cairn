import type { ValidationReport } from "../validate/index.js";

/**
 * A comparable snapshot of one validate attempt — the seam for no-progress detection (L1-04, Box 2).
 * Pure and unit-testable: the repair loop compares consecutive snapshots to decide whether to keep going.
 */
export interface ProgressSnapshot {
  /** Share of consistently-green tests in this attempt. */
  greenRatio: number;
  /** Sorted, joined names of the non-passing tests, each with the locator it waited for — the "failure signature". */
  failSignature: string;
}

/**
 * Playwright's call log: `- waiting for getByLabel('Name', { exact: true })`, or `waiting for event "dialog"`. The first
 * one is the locator (or the event) that failed. Read without the colour codes, which Playwright puts before the dash.
 */
const WAITING_FOR = /^\s*(?:-\s*)?waiting for (.+)$/m;

/** Build a {@link ProgressSnapshot} from a validation report (or zero/empty when there is none). */
export function progressSnapshot(v: ValidationReport | undefined): ProgressSnapshot {
  if (!v) return { greenRatio: 0, failSignature: "" };
  // #354: with the locator it waited for — a test that now fails further on, at another locator, has moved on.
  const failing = v.results
    .filter((r) => r.status !== "passed")
    .map((r) => {
      const waited = WAITING_FOR.exec((r.error ?? "").replace(/\u001b\[[0-9;]*m/g, ""))?.[1]?.trim();
      return waited ? `${r.test} @ ${waited}` : r.test;
    })
    .sort();
  return { greenRatio: v.greenRatio, failSignature: failing.join("|") };
}

/**
 * Did a repair attempt make progress over the previous one?
 * Progress = a higher green ratio OR a different set of failing tests, or a test failing on another locator
 * (the repair changed *something*).
 * No progress = the same green ratio AND an identical failure signature → the loop is stuck and should
 * bail early instead of burning the rest of `maxRepair`. Together with the `maxRepair` cap this makes the
 * repair loop provably converge.
 */
export function madeProgress(prev: ProgressSnapshot | undefined, next: ProgressSnapshot): boolean {
  if (!prev) return true; // first attempt — nothing to compare against
  if (next.greenRatio > prev.greenRatio) return true;
  return next.failSignature !== prev.failSignature;
}
