import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { decoded, SENDS_PAST_FETCH } from "../browser/click-effect.js";
import { isMissingBrowserError, missingBrowsersError } from "../browser/preflight.js";
import { CASE_ANNOTATION } from "../codegen/schema.js";
import { APP_FILE_ENV } from "./desktop-fixture.js";
import type { FailedSteps } from "./index.js";
import { stepsFromTrace, traceHasFrame, videoLengthMs } from "./trace-chapters.js";
import type { Permit } from "../knowledge/permits.js";
import { installWriteGuard, type GuardRecord } from "./write-guard.js";
import { installWriteRecorder, leavesWriteUnread, type TestTimes } from "./write-recorder.js";

const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);
/** Run via `node <playwright>/cli.js test` — cross-platform, without npx/.cmd. */
const PW_CLI = join(dirname(require.resolve("playwright/package.json")), "cli.js");
/** Absolute path to @playwright/test — so the config resolves it from any runDir folder. */
const PW_TEST = require.resolve("@playwright/test");

export type TestStatus = "passed" | "failed" | "timedOut" | "skipped" | "interrupted";
export interface RawTestResult {
  title: string;
  status: TestStatus;
  /** Playwright's failure message (assertion/strict-mode/timeout) — fed into the repair hint so codegen can fix the CAUSE. */
  error?: string;
  /** #354: Playwright's snapshot of the page at the failure (its error-context.md), for a test that has `error`. */
  pageSnapshot?: string;
  /** #386: how far the attempt whose error comes first got; absent when it ran no `test.step()`. */
  steps?: FailedSteps;
  /** Browser dialogs nobody answered in the attempt whose error comes first (`confirm "Leave?"`): Playwright pressed Cancel. */
  dialogs?: string[];
  /** #389: it took more than one attempt. */
  retried?: true;
  /** #387: this run's own result is left out: its permit had no use left. The one that had a use stands here. */
  notRepeated?: true;
  /** #389: assertions the last attempt made; absent when they were not counted. */
  assertions?: number;
  /** #415: its last write was not read back before an assertion; absent when the run's writes were blocked or not recorded. */
  writeNotReadBack?: boolean;
  /** #392: the HTTP status of the last page the last attempt opened; only with `watchDocuments`. */
  documentStatus?: number;
  /** #406: no test but a spec file that did not load; `error` says why. Playwright then runs no test of any file. */
  notLoaded?: true;
}

/** Names of the environment variables that hold Basic Auth (never the values). */
export interface HttpCredentialsEnv {
  usernameVar: string;
  passwordVar: string;
  /** The one server they are for. Optional in the type only: a config without it is refused (`configContent`). */
  origin?: string;
}

/** #392: the two that hold the user and password of `baseURL`, in the test process only. */
const BASE_AUTH_ENV: HttpCredentialsEnv = { usernameVar: "CAIRN_BASE_URL_USERNAME", passwordVar: "CAIRN_BASE_URL_PASSWORD" };

const DOCUMENT_ANNOTATION = "cairn-main-document";
const DIALOG_ANNOTATION = "cairn-dialog";

/**
 * Two things a test's error does not say, noted on the test itself.
 *
 * A browser dialog nobody answered: Playwright presses Cancel in it and goes on, so the action was not done, and the test
 * fails later on something else. The answer stays Playwright's own; a dialog the test listens for is left to the test.
 *
 * #392 (with `documents`): notes the status of each page a test opens, on the test itself: an error such as "element not found" does not say
 * that a proxy's 502 stood in the page's place. It stands in the config, which each worker loads before its first browser
 * and before the write guard takes the same browser types over. Only the number is kept.
 */
const pageWatch = (documents: boolean): string => `
if (process.env.TEST_WORKER_INDEX !== undefined) {
  const pw = require(${JSON.stringify(PW_TEST)});
  const note = (type, description) => { try { pw.test.info().annotations.push({ type, description }); } catch {} };
  const watch = (context) => {
  context.on('dialog', (d) => {
    const page = d.page();
    if (context.listenerCount('dialog') > 1 || (page && page.listenerCount('dialog') > 0)) return;
    if (d.type() !== 'beforeunload') note('${DIALOG_ANNOTATION}', d.type() + ' "' + d.message().replace(/\\s+/g, ' ').slice(0, 200) + '"');
    (d.type() === 'beforeunload' ? d.accept() : d.dismiss()).catch(() => {});
  });${documents ? `
  context.on('response', (r) => {
    try {
      if (r.request().isNavigationRequest() && r.frame().parentFrame() === null) pw.test.info().annotations.push({ type: '${DOCUMENT_ANNOTATION}', description: String(r.status()) });
    } catch {} // outside a test, or a page that is gone
  });` : ""}
  };
  for (const type of [pw.chromium, pw.firefox, pw.webkit]) {
    const { launch, launchPersistentContext } = type;
    type.launch = async function (...args) {
      const browser = await launch.apply(this, args);
      browser.on('context', watch);
      return browser;
    };
    type.launchPersistentContext = async function (...args) {
      const context = await launchPersistentContext.apply(this, args);
      watch(context);
      return context;
    };
  }
}`;

/**
 * #256: where Playwright writes a run's files. Always inside the run: without it Playwright uses `test-results/` beside
 * the nearest `package.json`, the user's project, which every run then shares and clears.
 */
function outputDirOf(runDir: string, screencastDir?: string): string {
  return screencastDir ?? join(runDir, "test-results");
}

export function configContent(
  runDir: string,
  storageStatePath?: string,
  channel?: string,
  workers = 5,
  screencastDir?: string,
  httpCredentialsEnv?: HttpCredentialsEnv,
  secretsInRun = false,
  guardTsconfig?: string,
  recorder?: string,
  baseURL?: string,
  watchDocuments = false,
  watchPages = watchDocuments,
): string {
  // #285: under the write guard, without the one API seen sending past the browser's Fetch interception (as observe's press browser)
  const blinkOff = guardTsconfig ? `AutomationControlled,${SENDS_PAST_FETCH}` : "AutomationControlled";
  const launchOpts = `launchOptions: { args: ['--disable-blink-features=${blinkOff}'] }`;
  const parts = ["headless: true"];
  if (storageStatePath) parts.push(`storageState: ${JSON.stringify(storageStatePath)}`);
  // FIX B (0.3.3): when a channel is set, the runner drives the SYSTEM browser (chrome/msedge) —
  // no bundled Chromium needed, so cairn works inside projects that already have their own Playwright.
  if (baseURL) parts.push(`baseURL: ${JSON.stringify(baseURL)}`); // #392
  if (channel) parts.push(`channel: ${JSON.stringify(channel)}`);
  // #94 (BORROW-05): opt-in per-scenario screencast — Playwright's built-in video. One .webm per test,
  // landing under <screencastDir> (the JSON reporter then carries the path + steps → chapter sidecar).
  // #210: a trace beside each video - its steps and frames give the chapters their exact offsets (#214).
  // Playwright writes the context options (Basic Auth in the clear), every request's headers and cookies and every
  // typed value into it, so a run with a session, Basic Auth, environment secrets, a mailbox or API flows keeps the video alone.
  if (screencastDir) parts.push(`video: 'on'`);
  if (screencastDir && !storageStatePath && !httpCredentialsEnv && !secretsInRun) parts.push(`trace: 'on'`);
  // Basic Auth: the generated config only NAMES the variables; the runner process reads the values from its own
  // environment, so no secret is ever written to disk.
  if (httpCredentialsEnv) {
    // Without an origin Playwright answers any server's 401 with them.
    if (!httpCredentialsEnv.origin) throw new Error("Basic Auth needs the origin it is for.");
    const read = (name: string): string => `process.env[${JSON.stringify(name)}] ?? ''`;
    parts.push(
      `httpCredentials: { username: ${read(httpCredentialsEnv.usernameVar)}, password: ${read(httpCredentialsEnv.passwordVar)}, origin: ${JSON.stringify(httpCredentialsEnv.origin)} }`,
    );
  }
  parts.push(launchOpts);
  const use = `{ ${parts.join(", ")} }`;
  return `const { defineConfig } = require(${JSON.stringify(PW_TEST)});${recorder ? `
require(${JSON.stringify(recorder)});` : ""}${watchPages ? pageWatch(watchDocuments) : ""}
module.exports = defineConfig({
  testDir: ${JSON.stringify(join(runDir, "tests"))},${guardTsconfig ? `
  tsconfig: ${JSON.stringify(guardTsconfig)},` : ""}
  fullyParallel: true,
  workers: ${workers},
  retries: 0,
  reporter: [['json'], [${JSON.stringify(join(runDir, ASSERTION_REPORTER))}]],
  outputDir: ${JSON.stringify(outputDirOf(runDir, screencastDir))},
  use: ${use},
});
`;
}

export interface RunSpecsOptions {
  /** storageState file for authenticated runs (use.storageState). */
  storageStatePath?: string;
  /** Browser channel (chrome/msedge) → drive the system browser instead of the bundled Chromium. */
  channel?: string;
  /** Parallel Playwright workers (default 5; from cfg.playwrightWorkers / PLAYWRIGHT_WORKERS). */
  workers?: number;
  /**
   * #94 (BORROW-05): when set, record a `.webm` per test into this dir (Playwright video) and write a
   * step-chapter sidecar (`<dir>/screencasts.json`) for the review gate. Opt-in; off when undefined.
   */
  screencastDir?: string;
  /** Basic Auth for the generated suite: variable NAMES; the runner reads the values from process.env. */
  httpCredentialsEnv?: HttpCredentialsEnv;
  /** The suite types environment or mailbox secrets: no trace is recorded, since it would keep them (#210). */
  secretsInRun?: boolean;
  /** #285: send the suite's writes to the target. Off: the write guard blocks them (see write-guard.ts). */
  allowWrites?: boolean;
  /** #387: the permits of the run's own origin: the guard lets out the exact requests they name, use by use. */
  permits?: Permit[];
  /** #285: the origins a blocked write fails its test on (the target's, the API's); none given: every origin. */
  guardOrigins?: string[];
  /** #285: the suite carries the API flows fixture cairn wrote (--flows): its sign-in is the one caller the guard exempts. */
  flowsFixture?: boolean;
  /**
   * #405: the JSON file of the desktop app the suite runs against (`--app`). The suite then carries `DESKTOP_FIXTURE`
   * (`withDesktopFixture`), which reads the file when a test runs and is the one caller the guard lets connect.
   */
  appFile?: string;
  /**
   * #392: the address a relative `page.goto('/x')` opens. A user and password in it answer the Basic Auth of
   * its origin alone; they go to the test process by its environment, and they, the query and the fragment are not written into the config.
   */
  baseURL?: string;
  /** #392: give each result the status of the last page it opened (`documentStatus`). */
  watchDocuments?: boolean;
  /** #392: name the suite's tests and run none: each comes back as `failed`, as a test with no result does. */
  list?: boolean;
  /** #285: what the guard blocked in this run. */
  onWriteGuard?: (record: GuardRecord) => void;
}

/** #94: one chapter marker — a scenario step title at its offset (ms) from the start of the `.webm`. */
export interface ScreencastChapter {
  title: string;
  atMs: number;
  /** #339: the step began before the video's first frame, so the video does not show it; `atMs` is then 0. */
  beforeVideo?: true;
  /** #341: the estimated offset fell past the video's end, so `atMs` is the video's length instead. */
  afterVideo?: true;
}
/** #94: a recorded scenario screencast — the `.webm` (relative to runDir) + its step chapters. */
export interface ScreencastEntry {
  /** The Playwright test title, as the model wrote it. */
  test: string;
  /**
   * The case's `stableId`, from the annotation cairn writes onto each generated test: match a screencast to its case
   * by this, not by `test`. Absent for a hand-written spec and for a test the model did not map to a listed case.
   */
  stableId?: string;
  /** Path to the `.webm`, relative to runDir (the artifact travels with the run dir), with `/` on any OS (#214). */
  video: string;
  /** #210: the Playwright trace of the same test, relative to runDir with `/`; absent when none was written. */
  trace?: string;
  /**
   * #214: where the chapter offsets come from. `trace` — the steps' start times against the video's first frame;
   * `estimated` — the sum of the step durations before each, which runs late by the hooks' time before the first frame.
   * Absent in a `screencasts.json` written before it existed: read that as `estimated`.
   */
  timing?: "trace" | "estimated";
  chapters: ScreencastChapter[];
  /**
   * #341: why the `.webm` at `video` was not kept (the test ended before the browser's first frame, so the video was
   * blank); `chapters` is then empty. Absent when the video is there, and in a `screencasts.json` written before it existed.
   */
  noVideo?: string;
}

interface PwAttachment {
  name?: string;
  path?: string;
  contentType?: string;
}
interface PwStep {
  title?: string;
  /** -1: the step never ended (a test timeout). */
  duration?: number;
  error?: unknown;
  /** Only `test.step()` calls, as the reporter writes them. */
  steps?: PwStep[];
}
interface PwResult {
  status?: string;
  error?: { message?: string };
  errors?: { message?: string }[];
  steps?: PwStep[];
  attachments?: PwAttachment[];
  annotations?: { type?: string; description?: string }[];
}
interface PwSpec {
  id?: string;
  title: string;
  tests?: { projectName?: string; annotations?: { type?: string; description?: string }[]; results?: PwResult[] }[];
}
interface PwSuite {
  specs?: PwSpec[];
  suites?: PwSuite[];
}
interface PwJson {
  /** `rootDir`: the test folder, absolute. */
  config?: { rootDir?: string };
  suites?: PwSuite[];
  /** What failed outside any test: a config or a spec file that did not load, a crash in a global hook. */
  errors?: { message?: string; location?: { file?: string; line?: number } }[];
}

/** Playwright's two fixed top-level hook step titles — kept out of the reviewer's chapter list. */
const HOOK_STEP_TITLES = new Set(["Before Hooks", "After Hooks"]);

/**
 * #94: build the screencast index from the JSON reporter output. For each spec's first result, pair its
 * `video` attachment with chapter markers from `steps`. The JSON reporter omits per-step startTime, so the
 * offset is the cumulative duration of preceding top-level steps — hook steps advance the clock but are
 * dropped from the visible chapters (they aren't scenario steps). Pure (no IO) so it unit-tests cleanly.
 */
export function screencastsFromJson(json: PwJson, runDir: string): ScreencastEntry[] {
  const out: ScreencastEntry[] = [];
  const walk = (s: PwSuite): void => {
    for (const spec of s.specs ?? []) {
      const result = spec.tests?.[0]?.results?.[0];
      const stableId = spec.tests?.[0]?.annotations?.find((a) => a.type === CASE_ANNOTATION && a.description)?.description;
      const videoPath = result?.attachments?.find((a) => a.name === "video" && a.path)?.path;
      if (!videoPath) continue; // no recording for this test → nothing to link
      const tracePath = result?.attachments?.find((a) => a.name === "trace" && a.path)?.path;
      const chapters: ScreencastChapter[] = [];
      let atMs = 0;
      for (const step of result?.steps ?? []) {
        if (!HOOK_STEP_TITLES.has(step.title ?? "")) {
          chapters.push({ title: step.title ?? "(step)", atMs });
        }
        atMs += step.duration ?? 0; // hooks still advance the clock so offsets stay aligned to the video
      }
      const fromRun = (p: string): string => relative(runDir, p).split(sep).join("/");
      out.push({ test: spec.title, ...(stableId ? { stableId } : {}), video: fromRun(videoPath), ...(tracePath ? { trace: fromRun(tracePath) } : {}), timing: "estimated", chapters });
    }
    for (const child of s.suites ?? []) walk(child);
  };
  for (const s of json.suites ?? []) walk(s);
  return out;
}

/** #94: parse the reporter stdout into screencast entries (empty on no/garbled JSON). Pure. */
export function screencastsFromRunnerOutput(stdout: string, runDir: string): ScreencastEntry[] {
  const start = stdout.indexOf("{");
  if (start < 0) return [];
  try {
    return screencastsFromJson(JSON.parse(stdout.slice(start)) as PwJson, runDir);
  } catch {
    return [];
  }
}

/**
 * #214: each entry with a trace takes its chapter offsets from it. The titles and their order stay the reporter's; the
 * trace's times replace the estimate only when its top-level steps are the same list, so a mismatch keeps `estimated`.
 * A trace that cannot be read keeps the estimate too: the chapters are a review aid and never fail the run.
 * #341: a trace with no frame deletes its blank `.webm` and says so in `noVideo`; a chapter past the video's end is clamped.
 */
export async function withTraceTiming(entries: ScreencastEntry[], runDir: string): Promise<ScreencastEntry[]> {
  return Promise.all(
    entries.map(async (entry) => {
      let out = entry;
      if (entry.trace !== undefined) {
        try {
          const zip = await readFile(join(runDir, entry.trace));
          // #341: no frame in the trace means a blank video - do not ship it as if it showed the test.
          if (!traceHasFrame(zip)) {
            await rm(join(runDir, entry.video), { force: true });
            return { ...entry, chapters: [], noVideo: "the test ended before the browser sent its first screencast frame (no frame in its trace)" };
          }
          const steps = stepsFromTrace(zip);
          const same = steps !== undefined && steps.length === entry.chapters.length && steps.every((s, i) => s.title === entry.chapters[i]!.title);
          if (same) out = { ...entry, timing: "trace" as const, chapters: steps };
        } catch {
          // keep the estimate
        }
      }
      // #341: no chapter past the video's end - an estimate can run seconds late.
      try {
        const length = videoLengthMs(await readFile(join(runDir, entry.video)));
        if (length !== undefined) out = { ...out, chapters: out.chapters.map((c) => (c.atMs > length ? { ...c, atMs: length, afterVideo: true as const } : c)) };
      } catch {
        // no readable video: nothing to clamp against
      }
      return out;
    }),
  );
}

/**
 * The first code-frame line (`  8 |`, `> 8 |`) or stack line (`at …:8:54`, and a helper file's `at helpers.ts:5`) of
 * a formatted error. Only `[ \t]`, never `\s`, after the newline: two `\s*` runs share a run of newlines and
 * backtrack cubically (2 000 newlines took over a second).
 */
const FRAME = /\n[ \t]*(?:>[ \t]*)?(?:\d+ \||at .+:\d+(?::\d+)?\)?$)/m;

/**
 * An error without its code frame and stack. They carry the spec's absolute path, and with it the machine's user
 * name, which must not reach an LLM or a report; their line numbers would also make one failure look new after
 * every regeneration.
 */
function withoutFrame(message: string | undefined): string | undefined {
  return message?.split(FRAME)[0]?.trim();
}

/** A colour code, real or as a test's own text printed it (`\x1b[2m` inside a diff). */
const COLOUR = /(?:\u001b|\\x1b|\\u001b)\[[0-9;]*m/g;
/** What may stand before a line of a call log: Playwright's `- `, a diff's `+ `, an indent, a test's own quote. */
const LINE_PREFIX = /^[\s+\-|>"]*/;
/** A line as written, without colour codes and that prefix. */
const lineText = (line: string): string => line.replace(COLOUR, "").replace(LINE_PREFIX, "").trimEnd();

const REQUEST_SENT = /^→ [A-Z]+ /;
const REQUEST_ANSWERED = /^← (\d{3})(?: (.*))?$/;
/** A header in a request's log. Only right after `→` or `←`: elsewhere `name: value` is just text. */
const LOGGED_HEADER = /^:?[!#$%&'*+.^_`|~0-9A-Za-z-]+:(?: |$)/;
/** A status's reason as a server may write it: the server chooses this text, so anything else is left out. */
const PLAIN_REASON = /^[A-Za-z][A-Za-z '-]{0,60}$/;

/**
 * #250: an error without a request's log. Playwright writes `→ POST <url>` and `← 401 Unauthorized`, each with its
 * headers, into the error of a failed request and of `expect(response).toBeOK()`; they hold tokens and cookies, which
 * must not reach an LLM or a report. Of the log only each status stays, which is what repair needs to know. The lines
 * are found by what they are, wherever they stand: a test may carry the text on in a diff, indented, or cut from its
 * heading. On a single line (`JSON.stringify(e.message)`) they are not found. A locator's call log stays whole: it
 * names the locator that failed and what stopped it.
 */
function withoutRequestLog(message: string | undefined): string | undefined {
  if (!message?.includes("→") && !message?.includes("←")) return message;
  const kept: string[] = [];
  let inRequestLog = false;
  for (const line of message.split("\n")) {
    const text = lineText(line);
    const answered = REQUEST_ANSWERED.exec(text);
    if (answered || REQUEST_SENT.test(text)) {
      if (lineText(kept.at(-1) ?? "") === "Call log:") kept.pop();
      if (answered) kept.push(`← ${answered[1]}${PLAIN_REASON.test(answered[2] ?? "") ? ` ${answered[2]}` : ""}`);
      inRequestLog = true;
    } else if (!inRequestLog || !LOGGED_HEADER.test(text)) {
      inRequestLog = false;
      kept.push(line);
    }
  }
  return kept.join("\n").trim();
}

/**
 * #256: Playwright writes each failed test's error into `error-context.md` in the output folder, a failed request's
 * log included, and no option turns that off. The file keeps the rest (the page snapshot, the test source) and loses
 * the log by the same rule as the report. A file that cannot be rewritten is removed rather than left whole.
 */
async function scrubErrorContexts(outputDir: string): Promise<void> {
  let files: string[];
  try {
    files = await readdir(outputDir, { recursive: true });
  } catch {
    return; // nothing was written
  }
  for (const file of files.filter((f) => basename(f) === "error-context.md")) {
    const path = join(outputDir, file);
    try {
      const text = await readFile(path, "utf8");
      const clean = withoutRequestLog(text);
      if (clean !== text) await writeFile(path, `${clean}\n`, "utf8");
    } catch {
      await rm(path, { force: true });
    }
  }
}

/**
 * #354: the page snapshot in an error-context.md; undefined when the file or the block is not there. Playwright writes it
 * under `# Page snapshot`, but for a failed `expect` under the error itself, with no heading: the first yaml block is it.
 */
function pageSnapshotIn(path: string): string | undefined {
  try {
    return /^```yaml\r?\n([\s\S]*?)\r?\n```/m.exec(readFileSync(path, "utf8"))?.[1]?.trimEnd() || undefined;
  } catch {
    return undefined;
  }
}

const ASSERTION_REPORTER = "assertion-reporter.cjs";
const ASSERTION_COUNTS = "assertion-counts.json";

/**
 * #389: the JSON reporter leaves assertions out, so this one counts them, by test id: every `expect` step, a helper's and a
 * hook's too. It runs beside the JSON reporter and prints nothing. #415: with when the last of them ended and the after
 * hooks began, to set beside the recorded writes.
 */
const assertionReporter = (countsFile: string): string => `// Written by cairn for one validation run (#389).
const { writeFileSync } = require('node:fs');
module.exports = class {
  counts = {};
  times = {};
  printsToStdio() { return false; }
  onTestBegin(test, result) { this.counts[test.id] = 0; this.times[test.id] = { worker: result.workerIndex, retry: result.retry }; }
  onStepBegin(test, _result, step) { if (step.category === 'hook' && step.title === 'After Hooks') this.times[test.id].hooksAt = step.startTime.getTime(); }
  onStepEnd(test, _result, step) {
    if (step.category !== 'expect') return;
    this.counts[test.id] += 1;
    const t = this.times[test.id];
    t.expectEnd = Math.max(t.expectEnd ?? 0, step.startTime.getTime() + step.duration);
  }
  onEnd() { writeFileSync(${JSON.stringify(countsFile)}, JSON.stringify({ counts: this.counts, times: this.times })); }
};
`;

/** The counts of the run that just ended; none when it wrote none. The two files are the runner's own and do not stay. */
async function takeAssertionCounts(runDir: string): Promise<{ counts: Record<string, number>; times: Record<string, TestTimes> }> {
  const file = join(runDir, ASSERTION_COUNTS);
  try {
    return JSON.parse(await readFile(file, "utf8")) as Awaited<ReturnType<typeof takeAssertionCounts>>;
  } catch {
    return { counts: {}, times: {} };
  } finally {
    await rm(file, { force: true });
    await rm(join(runDir, ASSERTION_REPORTER), { force: true });
  }
}

/** #386: the last step that failed or never ended, with the steps around it, and the last one that passed before it. */
function failedSteps(steps: readonly PwStep[] | undefined): FailedSteps | undefined {
  if (!steps?.length) return undefined;
  const red = (s: PwStep): boolean => s.error !== undefined || s.duration === -1;
  const failed: string[] = [];
  let lastPassed: string | undefined;
  for (let level: readonly PwStep[] = steps; level.length > 0; ) {
    // a step that failed before one that passed was caught by the test: only the last one stopped it
    // ponytail: a step with a soft failure that later steps followed is not named; match its error to the test's if that bites
    const at = level.at(-1)!;
    const before = red(at) ? level.slice(0, -1) : level;
    lastPassed = before.findLast((s) => !red(s))?.title ?? lastPassed;
    if (!red(at)) break;
    failed.push(at.title ?? "(step)");
    level = at.steps ?? [];
  }
  return { ...(lastPassed !== undefined ? { lastPassed } : {}), failed };
}

function extract(json: PwJson, counts: Record<string, number>, unread: Record<string, boolean>): RawTestResult[] {
  const out: RawTestResult[] = [];
  const walk = (s: PwSuite): void => {
    for (const spec of s.specs ?? []) {
      // #252: every test of the spec (one per project) and every attempt of it (retries), not only the first of each.
      // The status is the last attempt's, which is the one Playwright counts; the errors are every attempt's.
      const tests = spec.tests?.length ? spec.tests : [{}];
      for (const test of tests) {
        const results = test.results ?? [];
        const status = (results.at(-1)?.status ?? "failed") as TestStatus;
        // Every error, once each: on a test timeout `error` is the timeout alone, and the action's own error — the call
        // log that names the locator — is a later entry of `errors`. Those entries come formatted (message, code
        // frame, `at <absolute path>`); without the frame, `errors[0]` is `error` again.
        const messages = results
          .flatMap((r) => [r.error?.message, ...(r.errors ?? []).map((e) => e.message)])
          .map((m) => withoutRequestLog(withoutFrame(m)));
        const error = [...new Set(messages.filter(Boolean))].join("\n\n");
        const title = tests.length > 1 && test.projectName ? `${spec.title} [${test.projectName}]` : spec.title;
        // #354: the page of the attempt whose error comes first in `error`, as the first locator there is that attempt's.
        const first = results.find((r) => r.error?.message || r.errors?.some((e) => e.message));
        const context = first?.attachments?.find((a) => a.name === "error-context" && a.path)?.path;
        const pageSnapshot = error && context ? pageSnapshotIn(context) : undefined;
        const steps = error ? failedSteps(first?.steps) : undefined;
        const assertions = spec.id === undefined || status === "skipped" ? undefined : counts[spec.id]; // a skipped test made none: it did not run
        const writeNotReadBack = spec.id === undefined || status === "skipped" ? undefined : unread[spec.id];
        const documentStatus = results.at(-1)?.annotations?.findLast((a) => a.type === DOCUMENT_ANNOTATION)?.description;
        const dialogs = error ? [...new Set((first?.annotations ?? []).filter((a) => a.type === DIALOG_ANNOTATION).flatMap((a) => a.description ?? []))] : [];
        out.push({
          title,
          status,
          ...(error ? { error } : {}),
          ...(pageSnapshot ? { pageSnapshot } : {}),
          ...(steps ? { steps } : {}),
          ...(dialogs.length ? { dialogs } : {}),
          ...(results.length > 1 ? { retried: true as const } : {}),
          ...(assertions !== undefined ? { assertions } : {}),
          ...(documentStatus !== undefined ? { documentStatus: Number(documentStatus) } : {}),
          ...(writeNotReadBack !== undefined ? { writeNotReadBack } : {}),
        });
      }
    }
    for (const child of s.suites ?? []) walk(child);
  };
  for (const s of json.suites ?? []) walk(s);
  return out;
}

/**
 * Run the generated suite (runDir/tests) through the playwright test runner and return
 * a per-test result. The JSON reporter writes to stdout; a non-zero exit code (there are failures) is not an error.
 */
export async function runSpecs(runDir: string, opts: RunSpecsOptions = {}): Promise<RawTestResult[]> {
  const absRunDir = resolve(runDir); // testDir in the config must be absolute
  const configPath = join(absRunDir, "playwright.config.cjs");
  const screencastDir = opts.screencastDir ? resolve(opts.screencastDir) : undefined;
  const guard = opts.allowWrites ? undefined : await installWriteGuard(absRunDir, opts.guardOrigins ?? [], PW_TEST, opts.flowsFixture, opts.appFile !== undefined, opts.permits);
  // #415: with writes allowed nothing guards them, so they are recorded. Not for a desktop app: its window's requests mix
  // with the commands it sends its own native part, so its tests are not measured.
  const recorder = opts.allowWrites && !opts.appFile ? await installWriteRecorder(absRunDir, PW_TEST, opts.flowsFixture) : undefined;
  const base = opts.baseURL === undefined ? undefined : new URL(opts.baseURL);
  const baseAuth = base && (base.username || base.password) ? { [BASE_AUTH_ENV.usernameVar]: decoded(base.username), [BASE_AUTH_ENV.passwordVar]: decoded(base.password) } : undefined;
  if (base) base.username = base.password = base.search = base.hash = "";
  await writeFile(
    configPath,
    configContent(absRunDir, opts.storageStatePath, opts.channel, opts.workers, screencastDir, baseAuth ? { ...BASE_AUTH_ENV, origin: base!.origin } : opts.httpCredentialsEnv, opts.secretsInRun, guard?.tsconfig, recorder?.module, base?.href, opts.watchDocuments, !opts.appFile),
    "utf8",
  );
  await rm(join(absRunDir, ASSERTION_COUNTS), { force: true }); // an earlier run's, had it been cut off
  await writeFile(join(absRunDir, ASSERTION_REPORTER), assertionReporter(join(absRunDir, ASSERTION_COUNTS)), "utf8");

  // Do not inherit the parent runner's NODE_OPTIONS (vitest/tsx loader) — otherwise the child
  // playwright process tries to apply a foreign loader and crashes.
  const childEnv: NodeJS.ProcessEnv = { ...process.env, ...baseAuth, FORCE_COLOR: "0" };
  delete childEnv.NODE_OPTIONS;
  if (opts.appFile) childEnv[APP_FILE_ENV] = resolve(opts.appFile);

  let stdout = "";
  let stderr = "";
  try {
    const r = await execFileAsync(process.execPath, [PW_CLI, "test", `--config=${configPath}`, ...(opts.list ? ["--list"] : [])], {
      maxBuffer: 64 * 1024 * 1024,
      env: childEnv,
    });
    stdout = r.stdout;
    stderr = r.stderr;
  } catch (e) {
    // A non-zero exit (there ARE failing tests) is normal — keep the reporter output. But ALSO keep
    // stderr: a missing-browser death writes its cause there, and dropping it is exactly what made
    // the runner report a misleading "0% green" with no reason (the onboarding bug we're fixing).
    const err = e as { stdout?: string; stderr?: string };
    stdout = err.stdout ?? "";
    stderr = err.stderr ?? "";
  }
  await scrubErrorContexts(outputDirOf(absRunDir, screencastDir));
  const { counts, times } = await takeAssertionCounts(absRunDir);
  const unread: Record<string, boolean> = {}; // #415: by test id; a test whose worker recorded nothing is not in it
  const seen = await recorder?.read();
  if (seen) {
    const origins = (opts.guardOrigins ?? []).map((o) => new URL(o).origin);
    for (const [id, t] of Object.entries(times)) if (seen.workers.has(t.worker)) unread[id] = leavesWriteUnread(seen.calls.filter((c) => c.test === id), t, origins);
  }
  const record = await guard?.read();
  if (record) opts.onWriteGuard?.(record);

  // #94: when recording, drop the step-chapter sidecar next to the .webm files. The reporter writes the
  // video paths into stdout AFTER the run, so this runs post-parse. Best-effort: a recorder/IO failure
  // logs nothing-fatal and never sinks the run (the tests still ran — only the review affordance is lost).
  if (screencastDir) {
    try {
      const entries = await withTraceTiming(screencastsFromRunnerOutput(stdout, absRunDir), absRunDir);
      await writeFile(join(screencastDir, "screencasts.json"), JSON.stringify(entries, null, 2), "utf8");
    } catch {
      // screencast is an optional review affordance — never fail the run over it
    }
  }

  const results = resultsFromRunnerOutput(stdout, stderr, counts, unread);
  // #285: fail closed. A spec that got Playwright some other way ran in a worker the guard never loaded in.
  const unguarded = record ? ranWithout(stdout, record.workers) : 0;
  if (unguarded > 0) {
    throw new Error(
      `Validation stopped: ${unguarded} test(s) ran without the write guard, so their writes were not blocked. ` +
        "Specs must take test from '@playwright/test' (or 'playwright/test').",
    );
  }
  return results;
}

/** #285: how many test attempts that ran (not skipped) did so in a worker outside `workers`. */
function ranWithout(stdout: string, workers: Set<number>): number {
  let report: { suites?: unknown[] };
  try {
    report = JSON.parse(stdout.slice(Math.max(0, stdout.indexOf("{")))) as { suites?: unknown[] };
  } catch {
    return 0; // no report: resultsFromRunnerOutput has said what went wrong, or there were no tests
  }
  type Suite = { specs?: { tests?: { results?: { status?: string; workerIndex?: number }[] }[] }[]; suites?: Suite[] };
  let n = 0;
  const walk = (s: Suite): void => {
    for (const spec of s.specs ?? [])
      for (const t of spec.tests ?? [])
        for (const r of t.results ?? []) if (r.status !== "skipped" && !workers.has(r.workerIndex ?? -1)) n += 1;
    for (const child of s.suites ?? []) walk(child);
  };
  for (const s of (report.suites ?? []) as Suite[]) walk(s);
  return n;
}

/**
 * #252: a test's error says a browser is missing only when it is the launch's own error, at the start of one of its
 * errors. Elsewhere in it the words can be the page's: an assertion quotes what it found, and a page titled
 * «playwright install | Docs» said them with every browser in place.
 */
const LAUNCH_FAILED = /(?:^|\n\n)(?:Error: )?(?:browserType\.\w+: )?(?:Executable doesn't exist at|Chromium distribution '[^']*' is not found)/;

/**
 * #406: the spec files that did not load, each as a result with Playwright's reason. A failed import has no location of
 * its own (`<anonymous>`): its message names the file. Paths are made relative to the test folder, as in `withoutFrame`.
 */
function loadErrors(report: PwJson): RawTestResult[] {
  const root = report.config?.rootDir;
  const inside = (file: string): string => (root ? relative(root, file) : basename(file)).split(sep).join("/");
  return (report.errors ?? []).flatMap((e) => {
    const message = withoutFrame(e.message);
    if (!message || /^Error: No tests found/.test(message)) return [];
    const at = e.location?.file && !e.location.file.startsWith("<") ? e.location : undefined;
    const file = at?.file ?? /imported from (.+)$/m.exec(message)?.[1];
    // the report writes the root with `/` on Windows too, the message as the system does
    const short = root ? message.split(resolve(root) + sep).join("").split(`${root}/`).join("") : message;
    return [{
      title: `${file ? inside(file) : "the suite"} did not load`,
      status: "interrupted" as const, // no result, so it is incomplete and never passed
      error: at?.line === undefined ? short : `${short} (${inside(at.file!)}:${at.line})`,
      notLoaded: true as const,
    }];
  });
}

/**
 * Turn the runner's stdout/stderr into per-test results — or, when the output shows the browser
 * binary was missing, throw ONE actionable error instead of silently reporting every test "failed".
 * Pure (no process/IO) so the failure-surfacing logic is unit-tested without spawning a runner.
 */
export function resultsFromRunnerOutput(stdout: string, stderr: string, counts: Record<string, number> = {}, unread: Record<string, boolean> = {}): RawTestResult[] {
  const start = stdout.indexOf("{");
  let report: PwJson | undefined;
  try {
    report = start < 0 ? undefined : (JSON.parse(stdout.slice(start)) as PwJson);
  } catch {
    report = undefined;
  }
  const results = report ? extract(report, counts, unread) : [];
  // A report is read for what the run said, not whole: on CI its metadata holds the pull request's title and diff,
  // and those may well say "playwright install" with every browser in place.
  const said = report ? [stdout.slice(0, start), ...(report.errors ?? []).map((e) => e.message)].join("\n") : stdout;
  if (isMissingBrowserError(stderr) || isMissingBrowserError(said) || results.some((r) => LAUNCH_FAILED.test(r.error ?? ""))) {
    throw missingBrowsersError("Playwright could not launch a browser to run the generated tests.");
  }
  // Only when nothing ran: beside results, the report's own errors are of a teardown, and the results stand.
  return report && results.length === 0 ? loadErrors(report) : results;
}

/** The Playwright CLI the user's project resolves from its config's folder; cairn's own when it has none. */
export function playwrightCliFor(configPath: string): string {
  try {
    return join(dirname(createRequire(configPath).resolve("playwright/package.json")), "cli.js");
  } catch {
    return PW_CLI;
  }
}

/**
 * H-05 (ADR-0027): the user's own suite, run with the user's own config: no generated config, no write guard, no
 * session — the config owns those. `--output` keeps Playwright's files in the run, so the project's `test-results/` is
 * not cleared. `args` are extra CLI arguments (`--list`, file filters). Returns the JSON reporter's stdout.
 */
export async function runUserPlaywright(configPath: string, args: string[], outputDir: string): Promise<{ stdout: string; stderr: string }> {
  const env: NodeJS.ProcessEnv = { ...process.env, FORCE_COLOR: "0" };
  delete env.NODE_OPTIONS; // as in runSpecs: a parent's loader must not reach the child
  try {
    return await execFileAsync(process.execPath, [playwrightCliFor(configPath), "test", `--config=${configPath}`, "--reporter=json", `--output=${outputDir}`, ...args], {
      cwd: dirname(configPath),
      maxBuffer: 64 * 1024 * 1024,
      env,
    });
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string; message?: string };
    if (!err.stdout) throw new Error(`Playwright could not run ${configPath}: ${(err.stderr || err.message || "").split("\n").find((l) => l.trim()) ?? "no output"}`);
    return { stdout: err.stdout, stderr: err.stderr ?? "" }; // a non-zero exit with a report = failing tests
  }
}

/** H-05: run the user's suite (only the files matching `files`, regexes as Playwright reads them) and read its results. */
export async function runUserSuite(configPath: string, files: string[], outputDir: string): Promise<RawTestResult[]> {
  const { stdout, stderr } = await runUserPlaywright(configPath, files, outputDir);
  await scrubErrorContexts(outputDir);
  return resultsFromRunnerOutput(stdout, stderr);
}
