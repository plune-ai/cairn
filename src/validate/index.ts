import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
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
}

export interface ValidationReport {
  results: TestResult[];
  /** Share of consistently green tests (flaky does NOT count as green). */
  greenRatio: number;
  flakyCount: number;
  /** #94: per-scenario screencasts (.webm + step chapters), present only when recording was enabled. */
  screencasts?: ScreencastEntry[];
}

/**
 * Classify N runs into pass/fail/flaky (Spike S4): passed = all runs green;
 * failed = none green; flaky = mixed. Flaky does not count as green (does not poison greenRatio).
 */
export function classifyRuns(runs: RawTestResult[][]): ValidationReport {
  const byTitle = new Map<string, string[]>();
  const errByTitle = new Map<string, Pick<RawTestResult, "error" | "pageSnapshot">>();
  for (const run of runs) {
    for (const t of run) {
      const arr = byTitle.get(t.title) ?? [];
      arr.push(t.status);
      byTitle.set(t.title, arr);
      // first failure message wins, with the page it failed on
      if (t.error && !errByTitle.has(t.title)) errByTitle.set(t.title, { error: t.error, ...(t.pageSnapshot ? { pageSnapshot: t.pageSnapshot } : {}) });
    }
  }

  const results: TestResult[] = [];
  for (const [title, statuses] of byTitle) {
    const passes = statuses.filter((s) => s === "passed").length;
    const status: TestResult["status"] =
      passes === statuses.length ? "passed" : passes === 0 ? "failed" : "flaky";
    const error = errByTitle.get(title);
    // carry the failure message only for non-green tests (a passed test has nothing to repair)
    results.push({ test: title, status, ...(status !== "passed" && error ? error : {}) });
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
  /**
   * #285: the target's origin, the studied pages' and the API's: a write blocked there fails its test. Writes to every
   * other origin are blocked too, and only logged. None given: every origin counts as the target's.
   */
  guardOrigins?: string[];
  /** #285: the suite carries the API flows fixture cairn wrote (--flows): its sign-in may send its login. */
  flowsFixture?: boolean;
  /** #285: the run log: each write the guard blocked on a guarded origin is named there, and every other origin once. */
  log?: (line: string) => void;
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
        guardOrigins: opts.guardOrigins,
        flowsFixture: opts.flowsFixture,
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
  for (const r of blocked) opts.log?.(`validate — write guard: blocked ${r} (writes are off; --allow-mutations allows them)`);
  for (const [origin, { methods, count }] of others) {
    opts.log?.(`validate — write guard: blocked ${[...methods].join(", ")} to another origin, ${origin} (${count}×; aborted, fails no test)`);
  }
  const report = classifyRuns(runs);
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
