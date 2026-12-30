import { createHash } from "node:crypto";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { FailedSteps, TestResult } from "../validate/index.js";
import type { AppDiff, DiffVerdict } from "./diff-repair.js";

/**
 * K3 (ADR-0028): why a red test is red — the cause label, beside K2's repair verdict (drift / intent-change / unclear).
 * Playwright's own error text decides first; only a test it says nothing clear about takes the cause from the one
 * diagnosis call K2 already makes. K4: a test fixme'd N runs in a row on the same error signal and app diff is
 * quarantined.
 */

/** What the diagnosis may answer. `guard-blocked` and `incomplete` (#386) are decided by code alone. */
export const MODEL_CAUSES = ["app-bug", "selector", "timing", "data", "environment", "dependency", "expectation"] as const;
export const FAILURE_CAUSES = [...MODEL_CAUSES, "guard-blocked", "incomplete"] as const;
export type FailureCause = (typeof FAILURE_CAUSES)[number];

/** #386: what a reader of `repair.json` needs to decide about a red test. Each text is one masked line, clipped. */
export interface FailureEvidence {
  /** The last `test.step()` that passed; absent when none did, or the test has no steps. */
  lastPassedStep?: string;
  /** The `test.step()` that failed or never ended, a nested one after the steps around it: `outer › inner`. */
  failedStep?: string;
  /** The error's first line. */
  error?: string;
  /** What the repair did about this test, in order; also why it did nothing. */
  tried: string[];
}

export interface CauseLabel {
  test: string;
  /** `unknown`: no signal in the error and no model answer (no diff, or the diagnosis failed). */
  cause: FailureCause | "unknown";
  /** `signal`: the error's text or how far the test got decided; `model`: the K2 diagnosis did. */
  by: "signal" | "model" | "none";
  /** The rule that matched (by: signal). */
  signal?: string;
  evidence: FailureEvidence;
}

/** Signal → cause, first match wins: what stops the suite from running at all goes before what one locator did. */
const RULES: { cause: FailureCause; signal: string; re: RegExp }[] = [
  // #386: cairn's own text, so it is exact. First, because a stopped write also makes a later wait time out.
  { cause: "guard-blocked", signal: "write guard", re: /The write guard (?:blocked|refuses) / },
  { cause: "dependency", signal: "missing module", re: /Cannot find (?:module|package)|ERR_MODULE_NOT_FOUND/ },
  { cause: "dependency", signal: "browser not installed", re: /Executable doesn't exist|playwright install/i },
  { cause: "environment", signal: "app unreachable", re: /net::ERR_(?:CONNECTION_REFUSED|CONNECTION_RESET|NAME_NOT_RESOLVED|INTERNET_DISCONNECTED|ADDRESS_UNREACHABLE|CONNECTION_TIMED_OUT)|ECONNREFUSED|ENOTFOUND|EAI_AGAIN/ },
  { cause: "environment", signal: "HTTP 502/503/504", re: /\b(?:50[234])\b[^\n]*(?:Bad Gateway|Service Unavailable|Gateway Time-?out)|(?:Received|status)[^\n]{0,40}\b50[234]\b/i },
  { cause: "environment", signal: "setup failed", re: /storage ?state|ENOENT|browserType\.launch/i },
  // not after a test timeout: Playwright itself closes the page then, and the wait that ran out of time says "closed"
  { cause: "environment", signal: "setup failed", re: /^(?![\s\S]*Test timeout of \d+ms exceeded)[\s\S]*Target page, context or browser has been closed/i },
  { cause: "app-bug", signal: "HTTP 500", re: /(?:Received|status)[^\n]{0,40}\b500\b|Internal Server Error/i },
  { cause: "data", signal: "data conflict", re: /already exists|duplicate key|unique constraint|(?:Received|status)[^\n]{0,40}\b409\b/i },
  { cause: "selector", signal: "strict mode: several elements", re: /strict mode violation/ },
  { cause: "selector", signal: "element not found", re: /element\(s\) not found/ },
  { cause: "timing", signal: "element not actionable in time", re: /element is not (?:visible|stable|enabled|editable|attached)|intercepts pointer events|outside of the viewport/ },
  // a locator wait that timed out with no "resolved to" line: the locator matched nothing. Case-insensitive: an action
  // timeout reads `Timeout 30000ms exceeded`, the test timeout `Test timeout of 30000ms exceeded` (#373)
  { cause: "selector", signal: "locator matched nothing", re: /\btimeout\b[\s\S]*waiting for (?:getBy|locator)(?![\s\S]*resolved to)/i },
  { cause: "timing", signal: "timeout", re: /Test timeout of \d+ms exceeded|page\.(?:goto|waitFor\w*): Timeout|Timeout \d+ms exceeded/ },
];

/** The cause Playwright's error text gives, or undefined when it gives none (an assertion on a value, say). */
export function causeFromError(error: string | undefined): { cause: FailureCause; signal: string } | undefined {
  const rule = error ? RULES.find((r) => r.re.test(error)) : undefined;
  return rule && { cause: rule.cause, signal: rule.signal };
}

/**
 * Why a red test says nothing about its code: the app itself does not answer, or Playwright is missing where the tests
 * run. An address that is not the app's, or another missing package, comes from the code, and a repair can correct it.
 */
export function brokenEnvironment(error: string | undefined, baseUrl: string): string | undefined {
  if (/Cannot find (?:module|package) '(?:@playwright\/test|playwright(?:-core)?)(?:\/[^']*)?'/.test(error ?? ""))
    return "Playwright is not installed where the tests run";
  const dead = /net::ERR_(?:CONNECTION_REFUSED|NAME_NOT_RESOLVED|INTERNET_DISCONNECTED|ADDRESS_UNREACHABLE) at (https?:\/\/[^\s/]+)/.exec(error ?? "")?.[1];
  const app = URL.canParse(baseUrl) ? new URL(baseUrl).origin : undefined;
  return dead && URL.canParse(dead) && new URL(dead).origin === app ? `the app does not answer at ${app}` : undefined;
}

/**
 * #386: the test stopped before the last `test.step()` of its code. False when that cannot be told: no step in the code,
 * none in the run, or a last title that the code computes.
 */
export function stepNotReached(steps: FailedSteps | undefined, planned: readonly string[]): boolean {
  const last = planned.at(-1);
  return steps !== undefined && last !== undefined && !last.includes("${") && steps.lastPassed !== last && !steps.failed.includes(last);
}

const COLOUR = /\u001b\[[0-9;]*m/g;
const MAX_LINE = 300;
const MAX_TRIED = 12;

/** Masked before it is cut, so no half of a secret stays. */
export function evidenceIn(r: Pick<TestResult, "error" | "steps">, tried: readonly string[], mask: (text: string) => string): FailureEvidence {
  const clean = (text: string): string => mask(text.replace(COLOUR, ""));
  const cut = (text: string): string => {
    const one = text.replace(/\s+/g, " ").trim();
    return one.length > MAX_LINE ? `${one.slice(0, MAX_LINE)}…` : one;
  };
  const line = (text: string): string => cut(clean(text));
  const error = r.error && clean(r.error).split("\n").find((l) => l.trim());
  return {
    ...(r.steps?.lastPassed ? { lastPassedStep: line(r.steps.lastPassed) } : {}),
    ...(r.steps?.failed.length ? { failedStep: line(r.steps.failed.join(" › ")) } : {}),
    ...(error ? { error: cut(error) } : {}),
    tried: tried.slice(0, MAX_TRIED).map(line),
  };
}

/** The first note of `tried`: what the diagnosis against the app diff said, or why there was none. */
export function diagnosisNote(verdict: DiffVerdict | undefined, notRun?: string): string {
  if (notRun !== undefined) return `not diagnosed: ${notRun}`;
  return verdict ? `diagnosis against the app diff: ${verdict.verdict} — ${verdict.diagnosis}` : "the diagnosis against the app diff failed";
}

export interface EvidenceSources {
  /** The titles of the test's `test.step()` calls, read from its code. */
  planned: (test: string) => string[];
  tried: (test: string) => string[];
  mask: (text: string) => string;
}

/**
 * Each red test's cause: the error's signal, else the model's answer from the K2 diagnosis, else `incomplete` when the
 * test never got to its end (#386), else unknown.
 */
export function labelFailures(failed: readonly TestResult[], verdicts: readonly DiffVerdict[], from: EvidenceSources): CauseLabel[] {
  return failed.map((r) => {
    const evidence = evidenceIn(r, from.tried(r.test), from.mask);
    const s = causeFromError(r.error);
    if (s) return { test: r.test, by: "signal", ...s, evidence };
    const m = verdicts.find((v) => v.test === r.test)?.cause;
    if (m) return { test: r.test, cause: m, by: "model", evidence };
    const signal = r.incomplete ? "no result in a run" : stepNotReached(r.steps, from.planned(r.test)) ? "stopped before its last step" : undefined;
    return signal ? { test: r.test, cause: "incomplete", by: "signal", signal, evidence } : { test: r.test, cause: "unknown", by: "none", evidence };
  });
}

/** Short-circuit: at least this share of the suite red means the suite, not each test, is the story. */
export const SUITE_FAIL_RATIO = 0.5;
// ponytail: below 4 tests one red test is already 50 %; raise when small suites short-circuit too eagerly
const SUITE_FAIL_MIN_TESTS = 4;

export interface SuiteFailure {
  failed: number;
  total: number;
  cause: FailureCause;
  reason: string;
}

/** One suite-level cause when ≥ 50 % of the suite is red: the commonest error signal, else environment. */
export function suiteFailure(total: number, labels: readonly CauseLabel[]): SuiteFailure | undefined {
  if (total < SUITE_FAIL_MIN_TESTS || labels.length / total < SUITE_FAIL_RATIO) return undefined;
  const counts = new Map<FailureCause, number>();
  // `incomplete` says how far a test got, not why: like `unknown`, no cause for a suite
  for (const l of labels) if (l.cause !== "unknown" && l.cause !== "incomplete") counts.set(l.cause, (counts.get(l.cause) ?? 0) + 1);
  const cause = [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "environment";
  return {
    failed: labels.length,
    total,
    cause,
    reason: `${labels.length} of ${total} tests failed (≥ ${SUITE_FAIL_RATIO * 100} %): likely ${cause === "environment" || cause === "dependency" ? "the app is down or the environment is broken" : `one ${cause} cause for the whole suite`} — no per-test repair`,
  };
}

/** K4: default N — runs in a row a test is fixme'd on the same error signal and diff before it is quarantined. */
export const DEFAULT_QUARANTINE_AFTER = 3;

export interface QuarantineEntry {
  /** What stayed the same run after run: the error's signal · the app diff's hash (never the model's labels). */
  key: string;
  streak: number;
  quarantined: boolean;
  verdict: DiffVerdict;
}

export interface QuarantineFile {
  schemaVersion: 1;
  tests: Record<string, QuarantineEntry>;
}

const FILE = "quarantine.json";
/**
 * #374: only what the run's input fixes goes into the key: the cause Playwright's error gives (the same rules as K3) and
 * a hash of the whole app diff. The model's verdict, cause and chosen hunk change between runs on the same input, so
 * a key holding them never repeated. A new commit in the range changes the diff and restarts the streak.
 */
const keyOf = (error: string | undefined, diff: AppDiff): string => {
  const s = causeFromError(error);
  const hash = createHash("sha256")
    .update(diff.hunks.map((h) => `${h.file}\n${h.text}`).join("\n"))
    .digest("hex")
    .slice(0, 12);
  return [s ? `${s.cause} (${s.signal})` : "no signal", `diff ${hash}`].join(" · ");
};

export async function readQuarantine(runDir: string): Promise<QuarantineFile> {
  try {
    const q = JSON.parse(await readFile(join(runDir, FILE), "utf8")) as QuarantineFile;
    if (q.schemaVersion === 1 && q.tests && typeof q.tests === "object") return q;
  } catch {
    // none yet, or unreadable: start empty
  }
  return { schemaVersion: 1, tests: {} };
}

export async function clearQuarantine(runDir: string): Promise<void> {
  await rm(join(runDir, FILE), { force: true });
}

/**
 * The next state after a run that diagnosed against a diff. A fixme verdict (intent-change or unclear) with the same
 * key as last time adds one to the streak; N in a row quarantines. A test that is no longer red, or drifted, leaves
 * the file. Quarantined tests that are red again stay as they are (they were not diagnosed).
 */
export function nextQuarantine(
  prev: QuarantineFile,
  red: readonly Pick<TestResult, "test" | "error">[],
  verdicts: readonly DiffVerdict[],
  after: number,
  diff: AppDiff,
): QuarantineFile {
  const tests: QuarantineFile["tests"] = {};
  for (const { test: t, error } of red) {
    const old = prev.tests[t];
    if (old?.quarantined) {
      tests[t] = old;
      continue;
    }
    const v = verdicts.find((x) => x.test === t);
    if (!v || v.verdict === "drift") continue;
    const key = keyOf(error, diff);
    const streak = old?.key === key ? old.streak + 1 : 1;
    tests[t] = { key, streak, quarantined: after > 0 && streak >= after, verdict: v };
  }
  return { schemaVersion: 1, tests };
}

export async function writeQuarantine(runDir: string, q: QuarantineFile): Promise<void> {
  if (!Object.keys(q.tests).length) return clearQuarantine(runDir);
  await writeFile(join(runDir, FILE), JSON.stringify(q, null, 2), "utf8");
}
