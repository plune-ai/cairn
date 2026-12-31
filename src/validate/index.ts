import { readFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { PERMITS_USED_FILE, writePermitsUsed, type Permit } from "../knowledge/permits.js";
import { failureClassOf, type FailureClass } from "./receipt.js";
import { runSpecs, type RawTestResult, type ScreencastEntry } from "./runner.js";

export { runSpecs, screencastsFromJson, screencastsFromRunnerOutput } from "./runner.js";
export type { RawTestResult, TestStatus, ScreencastEntry, ScreencastChapter } from "./runner.js";

export interface TestResult {
  test: string;
  status: "passed" | "failed" | "flaky";
  /** Playwright's failure message for a non-green test (carried into the repair hint). */
  error?: string;
  /**
   * #354: Playwright's snapshot of the page when the test failed (`# Page snapshot` in its error-context.md), from the
   * same run as `error`. The repair loop reads it to heal a name that differs from the page only by case.
   */
  pageSnapshot?: string;
  /** #386: from the same run as `error`; for the repair report only, no other file of the run keeps it. */
  steps?: FailedSteps;
  /** Browser dialogs nobody answered, from the same run as `error`; for the repair only. */
  dialogs?: string[];
  /** #389: how the first failed attempt went red; absent for a passed test and for one that only did not run to a result. */
  failureClass?: FailureClass;
  /** #389: no run failed it, but in at least one it had no result: absent from the report, interrupted or skipped. Never `passed`. */
  incomplete?: true;
  /** #389: passed only after Playwright retried it (a user's config may retry; cairn's does not). */
  passedOnRetry?: true;
  /** #389: the fewest assertions a run of it made; absent when they were not counted. */
  assertions?: number;
  /** #415: in at least one run nothing read its last write back before an assertion; absent when a run did not record its writes. */
  writeNotReadBack?: boolean;
  /** #387: judged by the run that had a use of its permit: a repeat had none left, so a flaky test would not show. */
  notRepeated?: true;
  /** #406: not a test but a spec file that did not load; `error` says why. No test of the suite ran. */
  notLoaded?: true;
  /** `--between`: the test of one possible answer to an open question; inside the repair loop only, no report has it. */
  ofAnswer?: true;
}

/** #386: how far the first failed attempt got through its `test.step()` calls. */
export interface FailedSteps {
  /** The last step that passed before it. */
  lastPassed?: string;
  /** The step that failed or never ended, after the steps around it; empty when it failed outside any step. */
  failed: string[];
}

export interface ValidationReport {
  results: TestResult[];
  /** Share of consistently green tests (flaky does NOT count as green). */
  greenRatio: number;
  flakyCount: number;
  /** #389: red tests held back as `test.fixme` (K2): not in `results`, not run again, and no pass. */
  heldBack?: string[];
  /** #94: per-scenario screencasts (.webm + step chapters), present only when recording was enabled. */
  screencasts?: ScreencastEntry[];
}

/**
 * Classify N runs into pass/fail/flaky (Spike S4): passed = all runs green;
 * failed = none green; flaky = mixed. Flaky does not count as green (does not poison greenRatio).
 * #389: a run that has no result for a test another run has is not a pass of it: green in 1 of 2 runs, when the other
 * broke off, is `flaky` with `incomplete`, never `passed`.
 */
export function classifyRuns(runs: RawTestResult[][]): ValidationReport {
  const byTitle = new Map<string, RawTestResult[]>();
  const ranIn = new Map<string, number>();
  const errByTitle = new Map<string, Pick<RawTestResult, "error" | "pageSnapshot" | "steps" | "dialogs">>();
  for (const run of runs) {
    for (const title of new Set(run.map((t) => t.title))) ranIn.set(title, (ranIn.get(title) ?? 0) + 1);
    for (const t of run) {
      const arr = byTitle.get(t.title) ?? [];
      arr.push(t);
      byTitle.set(t.title, arr);
      // first failure message wins, with the page it failed on
      if (t.error && !errByTitle.has(t.title)) errByTitle.set(t.title, { error: t.error, ...(t.pageSnapshot ? { pageSnapshot: t.pageSnapshot } : {}), ...(t.steps ? { steps: t.steps } : {}), ...(t.dialogs ? { dialogs: t.dialogs } : {}) });
    }
  }

  const results: TestResult[] = [];
  for (const [title, attempts] of byTitle) {
    const passes = attempts.filter((t) => t.status === "passed").length;
    const missing = runs.length - ranIn.get(title)!;
    const status: TestResult["status"] =
      passes === attempts.length && missing === 0 ? "passed" : passes === 0 ? "failed" : "flaky";
    const error = errByTitle.get(title) ?? (missing > 0 ? { error: `No result in ${missing} of ${runs.length} runs: the run ended before this test reported.` } : undefined);
    const red = attempts.find((t) => t.status === "failed" || t.status === "timedOut");
    const counts = attempts.flatMap((t) => t.assertions ?? []);
    const unread = attempts.flatMap((t) => t.writeNotReadBack ?? []);
    const receipt = {
      ...(red ? { failureClass: failureClassOf(red.status, red.error) } : status !== "passed" ? { incomplete: true as const } : {}),
      ...(status === "passed" && attempts.some((t) => t.retried) ? { passedOnRetry: true as const } : {}),
      ...(attempts.some((t) => t.notRepeated) ? { notRepeated: true as const } : {}),
      ...(counts.length ? { assertions: Math.min(...counts) } : {}),
      ...(unread.includes(true) || unread.length === attempts.length ? { writeNotReadBack: unread.includes(true) } : {}),
      ...(attempts.some((t) => t.notLoaded) ? { notLoaded: true as const } : {}),
    };
    // carry the failure message only for non-green tests (a passed test has nothing to repair)
    results.push({ test: title, status, ...(status !== "passed" && error ? error : {}), ...receipt });
  }

  const passed = results.filter((r) => r.status === "passed").length;
  const flakyCount = results.filter((r) => r.status === "flaky").length;
  const greenRatio = results.length > 0 ? passed / results.length : 0;
  return { results, greenRatio, flakyCount };
}

export interface ValidateOptions {
  /** Number of runs for flaky detection (Spike S4; default 2). */
  reruns?: number;
  /** storageState file for authenticated runs (passed to playwright.config). */
  storageStatePath?: string;
  /** Browser channel (chrome/msedge) → run the suite on the system browser (no bundled Chromium). */
  channel?: string;
  /** Parallel Playwright workers (default 5; from cfg.playwrightWorkers / PLAYWRIGHT_WORKERS). */
  workers?: number;
  /** #94 (BORROW-05): record a `.webm` per scenario for the review gate. Off by default. */
  screencast?: boolean;
  /** Basic Auth for the run: environment variable NAMES (values are read from process.env by the runner). */
  httpCredentialsEnv?: { usernameVar: string; passwordVar: string };
  /** The suite types environment or mailbox secrets: a screencast then keeps no trace (#210). */
  secretsInRun?: boolean;
  /** #285: the user allowed writes for this run (--allow-mutations). Off: the write guard blocks them. */
  allowWrites?: boolean;
  /** #387: the permits of the run's own origin (`permitsForRun`). None: every write is blocked, and no file is written. */
  permits?: Permit[];
  /**
   * #285: the target's origin, the studied pages' and the API's: a write blocked there fails its test. Writes to every
   * other origin are blocked too, and only logged. None given: every origin counts as the target's.
   */
  guardOrigins?: string[];
  /** #285: the suite carries the API flows fixture cairn wrote (--flows): its sign-in may send its login. */
  flowsFixture?: boolean;
  /**
   * #405: the JSON file of the desktop app the suite runs against (`--app`). The suite then carries `DESKTOP_FIXTURE`
   * (`withDesktopFixture`), which reads the file when a test runs and is the one caller the guard lets connect.
   */
  appFile?: string;
  /** The address a relative `page.goto('/x')` opens. */
  baseURL?: string;
  /** #285: the run log: each write the guard blocked on a guarded origin is named there, and every other origin once. */
  log?: (line: string) => void;
}

/** The guard's own error, at the start of one of the test's errors: elsewhere the words can be the page's. */
const PERMIT_SPENT = /(?:^|\n\n)(?:Error: )?The write guard blocked [^\n]*\(permit [^\n]* has no uses left \(of \d+\)/;

/**
 * #387: a repeat that the guard stopped because the permit was spent says nothing about the test. The run that had a use
 * stands in for it. A test no run had a use for keeps its red results, whose error says that no use was left.
 */
function withoutSpentRepeats(runs: RawTestResult[][]): RawTestResult[][] {
  const spent = (t: RawTestResult): boolean => PERMIT_SPENT.test(t.error ?? "");
  return runs.map((run) =>
    run.map((t) => {
      const own = spent(t) ? runs.flat().find((x) => x.title === t.title && !spent(x)) : undefined;
      return own ? { ...own, notRepeated: true as const } : t;
    }),
  );
}

/**
 * Run the generated suite (already written to runDir/tests) N times and classify it.
 * ⚠️ runDir must be INSIDE the project (spec files resolve @playwright/test via node_modules).
 */
export async function validateSuite(
  runDir: string,
  opts: ValidateOptions = {},
): Promise<ValidationReport> {
  const reruns = Math.max(1, opts.reruns ?? 2);
  // #94: record under <runDir>/screencasts. Each rerun's run overwrites it (Playwright clears the output
  // dir), so the surviving .webm files + sidecar match the LAST run — read back once after the loop.
  const screencastDir = opts.screencast ? join(resolve(runDir), "screencasts") : undefined;
  const runs: RawTestResult[][] = [];
  const blocked = new Set<string>();
  const others = new Map<string, { methods: Set<string>; count: number }>();
  const permits = opts.permits?.length ? opts.permits : undefined;
  // A validation that is killed leaves no list, not the older one, which would hide the uses it took.
  if (permits) await rm(join(resolve(runDir), PERMITS_USED_FILE), { force: true });
  try {
  for (let i = 0; i < reruns; i += 1) {
    runs.push(
      await runSpecs(runDir, {
        storageStatePath: opts.storageStatePath,
        channel: opts.channel,
        workers: opts.workers,
        screencastDir,
        httpCredentialsEnv: opts.httpCredentialsEnv,
        secretsInRun: opts.secretsInRun,
        allowWrites: opts.allowWrites,
        permits,
        guardOrigins: opts.guardOrigins,
        flowsFixture: opts.flowsFixture,
        appFile: opts.appFile,
        baseURL: opts.baseURL,
        onWriteGuard: (record) => {
          for (const r of record.blocked) blocked.add(r);
          for (const [origin, seen] of record.otherOrigins) {
            const all = others.get(origin) ?? { methods: new Set<string>(), count: 0 };
            for (const m of seen.methods) all.methods.add(m);
            all.count += seen.count;
            others.set(origin, all);
          }
        },
      }),
    );
  }
  } finally {
    if (permits) {
      const used = await writePermitsUsed(resolve(runDir));
      if (used.length) opts.log?.(`permits — ${used.length} use(s) taken in this run folder so far: ${[...new Set(used.map((u) => u.permit))].join(", ")} (${PERMITS_USED_FILE})`);
    }
  }
  for (const r of blocked) opts.log?.(`validate — write guard: blocked ${r} (writes are off; --allow-mutations allows them)`);
  for (const [origin, { methods, count }] of others) {
    opts.log?.(`validate — write guard: blocked ${[...methods].join(", ")} to another origin, ${origin} (${count}×; aborted, fails no test)`);
  }
  const report = classifyRuns(permits ? withoutSpentRepeats(runs) : runs);
  for (const r of report.results) if (r.notRepeated) opts.log?.(`permits — "${r.test}" is judged by one run: its permit has no uses left for a repeat`);
  if (screencastDir) {
    try {
      report.screencasts = JSON.parse(
        await readFile(join(screencastDir, "screencasts.json"), "utf8"),
      ) as ScreencastEntry[];
    } catch {
      // no sidecar (recorder produced nothing) — leave screencasts undefined, don't fail validation
    }
  }
  return report;
}
