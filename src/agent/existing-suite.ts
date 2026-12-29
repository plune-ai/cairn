import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { ArtifactStore } from "../artifacts/index.js";
import { ARTIFACT_SCHEMA_VERSION } from "../artifacts/contract.js";
import type { GeneratedSuite } from "../codegen/index.js";
import { defaultRunsBaseDir } from "../fs/run-dir.js";
import { resolveInside } from "../fs/inside-dir.js";
import type { StructuredInvoke } from "../llm/structured.js";
import { findPlaywrightConfig } from "../project/index.js";
import { classifyRuns, type ValidationReport } from "../validate/index.js";
import { runUserPlaywright, runUserSuite, type RawTestResult } from "../validate/runner.js";
import { redact } from "../environment/redact.js";
import { clearQuarantine, DEFAULT_QUARANTINE_AFTER, diagnosisNote, labelFailures, nextQuarantine, readQuarantine, suiteFailure, writeQuarantine, type CauseLabel, type SuiteFailure } from "./failure-cause.js";
import { codeTitle, diagnoseFailures, markFixme, plannedSteps, readAppDiff, repairDiff, withoutTests, type DiffVerdict, type Hunk } from "./diff-repair.js";

/**
 * H-05 (ADR-0027): the user's own Playwright suite as Cairn's model — which tests there are (Playwright's own
 * `--list`, so the config's testDir, testMatch and projects decide), and in each test its `test.step()` titles and
 * its locator calls (read from the source). K2 (ADR-0025) then re-runs that suite against the app's diff.
 */

export interface IngestedLocator {
  /** 1-based line in the file. */
  line: number;
  /** The call as written: `getByRole('button', { name: 'Sign in' })`. */
  call: string;
}

export interface IngestedTest {
  title: string;
  /** Enclosing `test.describe` titles, outermost first. */
  describe: string[];
  /** 1-based: the `test(` line and the last line before the next test of the file (or the file's end). */
  line: number;
  endLine: number;
  /** Playwright project names, when the config names any. */
  projects?: string[];
  steps: string[];
  locators: IngestedLocator[];
}

export interface IngestedSuite {
  schemaVersion: 1;
  /** The Playwright config the suite runs with (absolute). */
  config: string;
  /** The folder that was ingested (absolute); file paths are relative to it, with `/`. */
  dir: string;
  files: { path: string; tests: IngestedTest[] }[];
}

interface ListSpec {
  title: string;
  file: string;
  line: number;
  tests?: { projectName?: string }[];
}
interface ListSuite {
  title: string;
  specs?: ListSpec[];
  suites?: ListSuite[];
}
interface ListJson {
  config?: { rootDir?: string };
  suites?: ListSuite[];
  errors?: { message?: string }[];
}

const STEP = /test\.step\(\s*(['"`])((?:\\.|(?!\1)[^\\])*)\1/g;
const LOCATOR = /\b(?:getBy(?:Role|Text|Label|Placeholder|TestId|AltText|Title)|locator|frameLocator)\(/g;

/** Locator calls on one line, each up to its closing parenthesis (quotes respected). */
export function locatorCalls(line: string): string[] {
  const out: string[] = [];
  for (const m of line.matchAll(LOCATOR)) {
    let depth = 0;
    let quote = "";
    let end = line.length - 1; // ponytail: a call that spans lines is kept up to its first line's end
    for (let i = m.index + m[0].length - 1; i < line.length; i += 1) {
      const c = line[i]!;
      if (quote) {
        if (c === "\\") i += 1;
        else if (c === quote) quote = "";
      } else if (c === "'" || c === '"' || c === "`") quote = c;
      else if (c === "(") depth += 1;
      else if (c === ")" && --depth === 0) {
        end = i;
        break;
      }
    }
    out.push(line.slice(m.index, end + 1));
  }
  return out;
}

/** Steps and locators of the lines `[from, to]` (1-based) of a file. */
export function scanTest(lines: readonly string[], from: number, to: number): Pick<IngestedTest, "steps" | "locators"> {
  const steps: string[] = [];
  const locators: IngestedLocator[] = [];
  for (let n = from; n <= to; n += 1) {
    const text = lines[n - 1] ?? "";
    for (const m of text.matchAll(STEP)) steps.push(m[2]!);
    for (const call of locatorCalls(text)) locators.push({ line: n, call });
  }
  return { steps, locators };
}

/** The tests Playwright lists, with the file (absolute) and the describe titles around each. */
export function listedTests(json: ListJson): { file: string; title: string; line: number; describe: string[]; projects: string[] }[] {
  const root = json.config?.rootDir ?? ".";
  const out: ReturnType<typeof listedTests> = [];
  const walk = (s: ListSuite, describe: string[]): void => {
    for (const spec of s.specs ?? []) {
      const projects = [...new Set((spec.tests ?? []).map((t) => t.projectName ?? "").filter(Boolean))];
      out.push({ file: resolve(root, spec.file), title: spec.title, line: spec.line, describe, projects });
    }
    for (const child of s.suites ?? []) walk(child, [...describe, child.title]);
  };
  for (const file of json.suites ?? []) walk(file, []); // the top level is the file itself, not a describe
  return out;
}

const posix = (p: string): string => p.split(sep).join("/");

/**
 * Point Cairn at a folder of the user's specs: their config lists the tests (`playwright test --list`, nothing runs),
 * the source gives each test's steps and locators. `config` defaults to the nearest `playwright.config.*` upward.
 */
export async function ingestSuite(opts: { dir: string; config?: string; outputDir: string }): Promise<IngestedSuite> {
  const dir = resolve(opts.dir);
  const config = opts.config ? resolve(opts.config) : await findPlaywrightConfig(dir);
  if (!config) throw new Error(`No playwright.config.* found in ${dir} or above it: give --config <file>.`);
  const { stdout } = await runUserPlaywright(config, ["--list"], opts.outputDir);
  let json: ListJson;
  try {
    json = JSON.parse(stdout.slice(Math.max(0, stdout.indexOf("{")))) as ListJson;
  } catch {
    throw new Error(`Playwright did not list the tests of ${config}.`);
  }
  if (!json.suites?.length && json.errors?.length) throw new Error(`Playwright could not list the tests of ${config}: ${json.errors[0]?.message?.split("\n")[0] ?? ""}`);
  const byFile = new Map<string, ReturnType<typeof listedTests>>();
  for (const t of listedTests(json)) {
    if (!resolveInside(dir, relative(dir, t.file))) continue; // a test of the config outside the ingested folder
    byFile.set(t.file, [...(byFile.get(t.file) ?? []), t]);
  }
  const files: IngestedSuite["files"] = [];
  for (const [file, tests] of [...byFile].sort(([a], [b]) => a.localeCompare(b))) {
    const lines = (await readFile(file, "utf8")).split(/\r?\n/);
    const sorted = [...tests].sort((a, b) => a.line - b.line);
    files.push({
      path: posix(relative(dir, file)),
      tests: sorted.map((t, i) => {
        const endLine = (sorted[i + 1]?.line ?? lines.length + (lines.at(-1) === "" ? 0 : 1)) - 1; // the final newline adds no line
        return { title: t.title, describe: t.describe, line: t.line, endLine, ...(t.projects.length ? { projects: t.projects } : {}), ...scanTest(lines, t.line, endLine) };
      }),
    });
  }
  if (!files.length) throw new Error(`Playwright lists no test in ${dir} (config ${config}).`);
  return { schemaVersion: 1, config, dir, files };
}

/** `cairn ingest`: a run folder holding the ingested suite (`suite.json`); `automate --run <id> --validate --diff` re-runs it. */
export async function createIngestRun(opts: { dir: string; config?: string; url?: string; runsBaseDir?: string }): Promise<{ runDir: string; suite: IngestedSuite }> {
  const runId = randomUUID();
  const writer = await new ArtifactStore(resolve(opts.runsBaseDir ?? defaultRunsBaseDir())).openRun(runId);
  const suite = await ingestSuite({ dir: opts.dir, config: opts.config, outputDir: join(writer.dir, "test-results") });
  await writeFile(join(writer.dir, "suite.json"), JSON.stringify(suite, null, 2), "utf8");
  await writer.writeReport({ schemaVersion: ARTIFACT_SCHEMA_VERSION, runId, url: opts.url ?? "", mode: "ingest", pageSemantics: "", testCases: [], testCaseFiles: [] });
  return { runDir: writer.dir, suite };
}

const LITERAL_OR_TEXT = /(['"`])((?:\\.|(?!\1)[^\\])*)\1|>([^<>{}]*)</g;

/** The string literals and tag texts of a line, in order. */
function tokens(line: string): string[] {
  return [...line.matchAll(LITERAL_OR_TEXT)].map((m) => (m[2] ?? m[3] ?? "").trim());
}

export interface Rename {
  from: string;
  to: string;
}

/**
 * Texts a hunk renamed: its removed and added lines are paired in order, and where a pair has the same number of
 * literals / tag texts, each one that differs is a rename (`<button>Sign in</button>` → `<button>Log in</button>`).
 */
export function renamesIn(hunk: string): Rename[] {
  const body = hunk.split("\n").slice(1); // the @@ line
  const removed = body.filter((l) => l.startsWith("-")).map((l) => l.slice(1));
  const added = body.filter((l) => l.startsWith("+")).map((l) => l.slice(1));
  const out: Rename[] = [];
  for (let i = 0; i < Math.min(removed.length, added.length); i += 1) {
    const [a, b] = [tokens(removed[i]!), tokens(added[i]!)];
    if (a.length !== b.length) continue;
    a.forEach((from, j) => {
      const to = b[j]!;
      if (from && to && from !== to && !out.some((r) => r.from === from)) out.push({ from, to });
    });
  }
  return out;
}

export interface ProposedRename extends Rename {
  test: string;
  file: string;
  line: number;
  /** After `--apply-repair` wrote the rename: how the test ended when it ran again. Absent when it was not run again, or not to a result. */
  rerunPassed?: boolean;
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Drift repair of a user's test: a text the app's diff renamed is renamed in the test's locator calls only — never in
 * an assertion, so what the test expects stays as the user wrote it. A drifted test no rename matches is left alone.
 */
export function proposeRenames(suite: GeneratedSuite, ingested: IngestedSuite, verdicts: readonly DiffVerdict[], hunks: readonly Hunk[]): { suite: GeneratedSuite; renames: ProposedRename[] } {
  const renames: ProposedRename[] = [];
  const files = suite.files.map((f) => ({ ...f }));
  for (const v of verdicts.filter((x) => x.verdict === "drift")) {
    const named = hunks.filter((h) => `${h.file} ${h.header}` === v.hunk);
    const pairs = (named.length ? named : hunks).flatMap((h) => renamesIn(h.text));
    for (const file of ingested.files) {
      const test = file.tests.find((t) => t.title === v.test || t.title === codeTitle(v.test));
      const f = test && files.find((x) => x.path === file.path);
      if (!test || !f) continue;
      const eol = f.content.includes("\r\n") ? "\r\n" : "\n";
      const lines = f.content.split(/\r?\n/);
      let touched = false;
      for (const loc of test.locators) {
        let call = loc.call;
        for (const p of pairs) {
          // the literal is the text itself, or an id / class selector of it (`'#login'`)
          call = call.replace(new RegExp(`(['"\`])([#.]?)${escapeRe(p.from)}\\1`, "g"), (m, q: string, sigil: string) => {
            if (p.to.includes(q)) return m;
            renames.push({ test: v.test, file: file.path, line: loc.line, ...p });
            return `${q}${sigil}${p.to}${q}`;
          });
        }
        if (call !== loc.call) {
          lines[loc.line - 1] = (lines[loc.line - 1] ?? "").replace(loc.call, call);
          touched = true;
        }
      }
      if (touched) f.content = lines.join(eol); // untouched, a file keeps its bytes (mixed line ends too)
    }
  }
  return { suite: { files }, renames };
}

export interface ExistingRepairReport {
  range: string;
  noDiff?: string;
  verdicts: DiffVerdict[];
  diffFile: string;
  applied: boolean;
  unmarked: string[];
  notKept: string[];
  /** H-05: the drift repairs proposed for the user's tests (renamed locator texts). */
  renames: ProposedRename[];
  /** H-05: the renamed tests were re-run after `--apply-repair` wrote them. */
  replayed: boolean;
  /** K3 (ADR-0028): each red test's cause label. */
  causes: CauseLabel[];
  /** K3: ≥ 50 % of the suite was red — one suite-level cause, nothing diagnosed or repaired. */
  suiteFailure?: SuiteFailure;
  /** K4: red tests held in quarantine (`quarantine.json`): their stored fixme stands, no model call. */
  quarantined: string[];
  /** K8: the repair's LLM calls, used / max. */
  budget: { used: number; max: number };
}

/**
 * K2 on the user's own suite (ADR-0027): re-ingest, run it with the user's config, read red tests against the app diff,
 * propose renames for drift and `test.fixme` for an intended change or a doubt, write `repair.diff` / `repair.json`.
 * The user's files change only with `applyRepair`; then the renamed tests run again.
 */
export async function repairExistingSuite(input: {
  runDir: string;
  diffRange: string;
  appRepo?: string;
  applyRepair?: boolean;
  /** K4: runs in a row with the same fixme diagnosis before a test is quarantined (default 3; 0 = never). */
  quarantineAfter?: number;
  /** K4: forget every quarantined test of this run before it starts. */
  clearQuarantine?: boolean;
  invoke: StructuredInvoke;
  /** Runs the given files (paths relative to the ingested folder); default: the user's Playwright with their config. */
  run?: (files: string[], suite: IngestedSuite) => Promise<RawTestResult[]>;
  onProgress?: (line: string) => void;
}): Promise<{ report: ExistingRepairReport; validation: ValidationReport; ingested: IngestedSuite; repairBudget: { used: number; max: number; quarantined?: number } }> {
  const say = input.onProgress ?? ((): void => undefined);
  const saved = JSON.parse(await readFile(join(input.runDir, "suite.json"), "utf8")) as IngestedSuite;
  const outputDir = join(input.runDir, "test-results");
  // the user's specs may have changed since `cairn ingest`: list them again, so lines and locators are current
  const ingested = await ingestSuite({ dir: saved.dir, config: saved.config, outputDir });
  await writeFile(join(input.runDir, "suite.json"), JSON.stringify(ingested, null, 2), "utf8");
  const run =
    input.run ??
    ((files: string[], s: IngestedSuite): Promise<RawTestResult[]> =>
      runUserSuite(s.config, ["--update-snapshots=none", ...files.map((f) => escapeRe(posix(join(s.dir, f))))], outputDir));
  const delivered: GeneratedSuite = { files: await Promise.all(ingested.files.map(async (f) => ({ path: f.path, content: await readFile(join(ingested.dir, f.path), "utf8") }))) };

  const diff = await readAppDiff(resolve(input.appRepo ?? "."), input.diffRange);
  say("reason" in diff ? `repair — no app diff: ${diff.reason}; red tests are reported, not repaired` : `repair — app diff ${diff.range}: ${diff.hunks.length} hunk(s)`);
  // a test the user skips (test.skip / test.fixme) is neither red nor green; the receipt says it did not run
  const first = await run(ingested.files.map((f) => f.path), ingested);
  const ran = first.filter((r) => r.status !== "skipped");
  const ranTitles = new Set(ran.map((r) => r.title)); // skipped in one project and run in another is a result
  let validation = withoutTests(classifyRuns([ran]), new Set(first.map((r) => r.title).filter((t) => !ranTitles.has(t))));
  const failed = validation.results.filter((r) => r.status !== "passed");
  let verdicts: DiffVerdict[] = [];
  // K3: ≥ 50 % red is one suite-level cause (the app down, a broken setup): no per-test diagnosis, no repair
  // cairn knows no secret of the user's own setup by value, so what it masks here is the shapes that carry one
  const sources = { planned: (t: string): string[] => plannedSteps(delivered, t), mask: (text: string): string => redact(text) };
  const suiteDown = suiteFailure(validation.results.length, labelFailures(failed, [], { ...sources, tried: () => [] }));
  if (suiteDown) say(`repair — short-circuit: ${suiteDown.reason} (cause: ${suiteDown.cause})`);
  // K4: a quarantined test keeps its stored fixme and costs no call
  if (input.clearQuarantine) {
    await clearQuarantine(input.runDir);
    say("repair — quarantine cleared");
  }
  const quarantine = await readQuarantine(input.runDir);
  const quarantined = failed.filter((r) => quarantine.tests[r.test]?.quarantined).map((r) => r.test);
  const toDiagnose = failed.filter((r) => !quarantined.includes(r.test));
  const diagnosable = !("reason" in diff) && !suiteDown;
  const used = diagnosable && toDiagnose.length ? 1 : 0;
  if (diagnosable) {
    if (quarantined.length) say(`repair — quarantined, not diagnosed: ${quarantined.join(", ")}`);
    let diagnosed = !toDiagnose.length;
    if (toDiagnose.length) {
      try {
        verdicts = await diagnoseFailures(toDiagnose, { diff, suite: delivered }, input.invoke);
        diagnosed = true;
      } catch (e) {
        say(`repair — the diff diagnosis failed (${e instanceof Error ? e.message : String(e)}); red tests are reported, not repaired`);
      }
    }
    for (const v of verdicts) say(`repair — ${v.test}: ${v.verdict}${v.hunk ? ` [diff: ${v.hunk}]` : ""} — ${v.diagnosis}`);
    verdicts = [...verdicts, ...quarantined.map((t) => quarantine.tests[t]!.verdict)];
    // a failed diagnosis is no evidence either way: the streaks stay as they were
    if (diagnosed) await writeQuarantine(input.runDir, nextQuarantine(quarantine, failed, verdicts, input.quarantineAfter ?? DEFAULT_QUARANTINE_AFTER, diff));
  }
  const renamed = proposeRenames(delivered, ingested, verdicts, "reason" in diff ? [] : diff.hunks);
  const held = verdicts.filter((v) => v.verdict !== "drift");
  const marked = markFixme(renamed.suite, held);
  const proposed = marked.suite;
  const diffFile = join(input.runDir, "repair.diff");
  await writeFile(diffFile, await repairDiff(delivered, proposed), "utf8");
  const changedFiles = proposed.files.filter((f, i) => f.content !== delivered.files[i]?.content);
  const applied = Boolean(input.applyRepair && changedFiles.length);
  if (applied) {
    for (const f of changedFiles) {
      const at = resolveInside(ingested.dir, f.path);
      if (at) await writeFile(at, f.content, "utf8");
    }
  }
  let replayed = false;
  let renames = renamed.renames;
  if (applied && renamed.renames.length) {
    // the user asked for the change: the renamed tests run again, so the report says whether the rename made them green
    const again = classifyRuns([(await run([...new Set(renamed.renames.map((r) => r.file))], ingested)).filter((r) => r.status !== "skipped")]);
    const results = validation.results.map((r) => again.results.find((x) => x.test === r.test) ?? r);
    validation = { ...validation, results, greenRatio: results.filter((r) => r.status === "passed").length / (results.length || 1) };
    replayed = true;
    renames = renames.map((r) => {
      const result = again.results.find((x) => x.test === r.test);
      return result && !result.incomplete ? { ...r, rerunPassed: result.status === "passed" } : r;
    });
  }
  /** #386: what this run did about one red test. */
  const tried = (test: string): string[] => {
    const notRun = suiteDown ? suiteDown.reason : "reason" in diff ? diff.reason : quarantined.includes(test) ? "in quarantine, its stored test.fixme proposal stands" : undefined;
    const v = verdicts.find((x) => x.test === test);
    const notes = [diagnosisNote(v, notRun)];
    if (!v) return notes;
    if (v.verdict !== "drift") return [...notes, marked.unmarked.includes(test) ? "test.fixme not proposed: no test() with this title found" : `test.fixme ${applied ? "written" : "proposed"}`];
    const mine = renamed.renames.filter((r) => r.test === test);
    if (!mine.length) return [...notes, "no repair proposed: the diff renamed no locator text of this test"];
    notes.push(...mine.map((r) => `rename ${applied ? "written" : "proposed"}, ${r.file}:${r.line}: "${r.from}" → "${r.to}"`));
    if (replayed) notes.push(`ran again after the rename: ${validation.results.find((r) => r.test === test)?.status ?? "no result"}`);
    return notes;
  };
  const causes = labelFailures(failed, verdicts, { ...sources, tried });
  for (const c of causes) say(`repair — cause ${c.test}: ${c.cause}${c.signal ? ` (${c.signal})` : c.by === "model" ? " (diagnosis)" : ""}`);
  validation = withoutTests(validation, new Set(held.map((v) => v.test)));
  for (const r of validation.results) delete r.steps; // #386: they were for the evidence only
  const report: ExistingRepairReport = {
    range: "reason" in diff ? input.diffRange : diff.range,
    ...("reason" in diff ? { noDiff: diff.reason } : {}),
    verdicts,
    diffFile,
    applied,
    unmarked: marked.unmarked,
    notKept: [],
    renames,
    replayed,
    causes,
    ...(suiteDown ? { suiteFailure: suiteDown } : {}),
    quarantined,
    budget: { used, max: "reason" in diff ? 0 : 1 },
  };
  await writeFile(join(input.runDir, "repair.json"), JSON.stringify(report, null, 2), "utf8");
  say(changedFiles.length ? `repair — proposal → repair.diff${applied ? ` · applied to ${ingested.dir}` : " · not applied (--apply-repair writes it to your specs)"}` : "repair — nothing to change in your specs");
  return { report, validation, ingested, repairBudget: { ...report.budget, ...(quarantined.length ? { quarantined: quarantined.length } : {}) } };
}
