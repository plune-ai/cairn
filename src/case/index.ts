/**
 * ADR-0024 — a human-authored case → a Playwright spec, through the same `automate` generator.
 *
 * Pure helpers only: read the case (front matter + body, `style: free | gherkin`), tell the generator that each case
 * step is one `test.step()`, check afterwards — in code, not by the model's word — which steps the spec has, and put
 * the Playwright test-agents headers (`// spec:` / `// seed:`) on top of each spec file.
 */
import { randomUUID } from "node:crypto";
import { copyFile, mkdir } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { parseTestCaseMd, type ParsedTestCase } from "../artifacts/testcase-md.js";
import { ARTIFACT_SCHEMA_VERSION, stableCaseId } from "../artifacts/contract.js";
import { ArtifactStore } from "../artifacts/index.js";
import { defaultRunsBaseDir, readInputFile } from "../fs/run-dir.js";
import type { GeneratedSuite } from "../codegen/schema.js";
import { isSpecFile } from "../project/index.js";
import { importPath } from "../project/reusables.js";
import { isAutomated } from "../design/schema.js";
import { resolveInside } from "../fs/inside-dir.js";
import type { LintFinding } from "../codegen/lint.js";
import { normText } from "../codegen/assess.js";

export type CaseStyle = "free" | "gherkin";

/** A parsed human case: the `automate` case shape plus what only a human case carries. */
export interface HumanCase extends ParsedTestCase {
  style: CaseStyle;
  /** `url:` from the front matter, if the author gave one. */
  url?: string;
  /** `seed:` from the front matter: the seed spec that bootstraps the environment (K5). */
  seed?: string;
}

function frontMatter(md: string): { fields: Record<string, string>; body: string } {
  const m = /^---\n([\s\S]*?)\n---\n?/.exec(md);
  if (!m) return { fields: {}, body: md };
  const fields: Record<string, string> = {};
  for (const line of m[1]!.split("\n")) {
    const kv = /^([A-Za-z][\w-]*):\s*(.*?)\s*$/.exec(line);
    if (kv) fields[kv[1]!] = kv[2]!.replace(/^(["'])(.*)\1$/, "$2");
  }
  return { fields, body: md.slice(m[0].length) };
}

/** A section under `## Name` (any heading level ≥ 2) or a `**Name:**` label (the Playwright test-agents plan). */
function section(body: string, name: string): string | undefined {
  const re = new RegExp(
    `(?:^|\\n)(?:#{2,6}\\s+${name}[^\\n]*|\\*\\*${name}[^*\\n]*\\*\\*)\\s*\\n([\\s\\S]*?)(?=\\n#{1,6}\\s|\\n\\*\\*[^*\\n]+\\*\\*\\s*(?:\\n|$)|$)`,
    "i",
  );
  return re.exec(body)?.[1];
}

/**
 * Numbered (`1.` / `1)`) and bulleted (`-` / `*`) items of a section, in order. Items indented deeper than the
 * outermost ones are details of the item above, folded into it: `Fill the form (email; password)` is one step.
 */
function items(text: string | undefined): string[] {
  const found = (text ?? "")
    .split("\n")
    .map((l) => /^(\s*)(?:\d+[.)]|[-*])\s+(.+?)\s*$/.exec(l))
    .filter((m): m is RegExpExecArray => m !== null && m[2] !== "(none)")
    .map((m) => ({ indent: m[1]!.replace(/\t/g, "    ").length, text: m[2]! }));
  const top = Math.min(...found.map((x) => x.indent));
  const out: { text: string; subs: string[] }[] = [];
  for (const x of found) {
    if (x.indent > top && out.length) out[out.length - 1]!.subs.push(x.text);
    else out.push({ text: x.text, subs: [] });
  }
  return out.map((o) => (o.subs.length ? `${o.text} (${o.subs.join("; ")})` : o.text));
}

const GHERKIN_LINE = /^\s*(Given|When|Then|And|But)\s+(.+?)\s*$/;

/** Gherkin: every keyword line is a step; a `Then` line and the `And`/`But` lines after it are also the expected result. */
function gherkin(body: string): { steps: string[]; expected: string[] } {
  const steps: string[] = [];
  const expected: string[] = [];
  let inThen = false;
  for (const line of body.split("\n")) {
    const m = GHERKIN_LINE.exec(line);
    if (!m) continue;
    const [, kw, rest] = m;
    if (kw === "Then") inThen = true;
    else if (kw === "Given" || kw === "When") inThen = false;
    const step = `${kw} ${rest}`;
    steps.push(step);
    if (inThen) expected.push(step);
  }
  return { steps, expected };
}

function titleOf(fields: Record<string, string>, body: string): string {
  if (fields.title) return fields.title;
  const scenario = /^\s*Scenario(?: Outline)?:\s*(.+?)\s*$/m.exec(body)?.[1];
  if (scenario) return scenario;
  const heading = /^#{1,6}\s+(.+?)\s*$/m.exec(body)?.[1];
  if (heading) return /^[A-Za-z][\w-]*:\s*(.+)$/.exec(heading)?.[1] ?? heading;
  return "Untitled";
}

/** An expected result written as plain text, one per paragraph: dropped in silence, nothing would check it and nothing would say so. */
function paragraphs(text: string | undefined): string[] {
  return (text ?? "")
    .split(/\n\s*\n/)
    .map((p) => p.replace(/\s+/g, " ").trim())
    .filter((p) => p !== "" && p !== "(none)");
}

/** Read a human case file (ADR-0024). Throws on an unknown `style:` or a case with no steps — before any model call. */
export function parseHumanCase(raw: string): HumanCase {
  const md = raw.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const { fields, body } = frontMatter(md);
  const declared = fields.style;
  if (declared !== undefined && declared !== "free" && declared !== "gherkin") {
    throw new Error(`Unknown case style "${declared}": use "free" or "gherkin".`);
  }
  const execution = fields.execution ?? "auto";
  if (!isAutomated({ id: fields.id ?? "", execution })) {
    throw new Error("The case is manual (execution: manual or an MTC id): there is nothing to automate.");
  }
  // Gherkin lines count only in a ```gherkin block or after `Scenario:` — a "Given …" precondition of a free case is not one.
  const fenced = [...body.matchAll(/```gherkin[^\n]*\n([\s\S]*?)```/gi)].map((m) => m[1]).join("\n");
  // From the first `Background:` or `Scenario:` on, so the Background's Given steps are kept.
  const scenario = /^\s*(?:Background|Scenario(?: Outline)?):[^\n]*\n([\s\S]*)$/m.exec(body)?.[1];
  const listed = items(section(body, "Steps"));
  const gSource = fenced || scenario || (declared === "gherkin" ? body : "");
  const g = gherkin(gSource);
  const style: CaseStyle = (declared as CaseStyle | undefined) ?? (g.steps.length && !listed.length ? "gherkin" : "free");
  const steps = style === "gherkin" && g.steps.length ? g.steps : listed;
  if (steps.length === 0) throw new Error("The case has no steps: list them under `## Steps` (or as Given/When/Then lines).");
  const listedExpected = items(section(body, "Expected"));
  const expected = listedExpected.length ? listedExpected : style === "gherkin" ? g.expected : paragraphs(section(body, "Expected"));
  const title = titleOf(fields, body);
  return {
    id: fields.id ?? "",
    stableId: stableCaseId([title, ...steps]),
    execution,
    title,
    preconditions: items(section(body, "Preconditions")),
    steps,
    expected,
    selectors: parseTestCaseMd(md).selectors, // a `## Selectors` table, if the author gave one
    style,
    ...(fields.url ? { url: fields.url } : {}),
    ...(fields.seed ? { seed: fields.seed } : {}),
  };
}

const TEST_STEP = /test\.step\(\s*(['"`])((?:\\[\s\S]|(?!\1)[^\\])*)\1/g;

/** The titles of every `test.step('<title>'` in a file, unescaped, in order. */
export function testStepTitles(content: string): string[] {
  return [...content.matchAll(TEST_STEP)].map((m) => m[2]!.replace(/\\([\s\S])/g, "$1"));
}

/** One case step and the `test.step()` that carries it (absent when the spec has none). */
export interface StepMapEntry {
  /** 1-based position of the step in the case. */
  index: number;
  step: string;
  file?: string;
  testStep?: string;
}

/**
 * Step ↔ `test.step()` traceability, checked in the generated code (ADR-0024 §3). Titles are consumed in order: a
 * repeated step needs its own `test.step()`, and a step found only before the previous one counts as missing.
 */
export function mapSteps(steps: readonly string[], suite: GeneratedSuite): StepMapEntry[] {
  const titles = suite.files.flatMap((f) => testStepTitles(f.content).map((t) => ({ file: f.path, t })));
  let cursor = 0;
  return steps.map((step, i) => {
    const at = titles.findIndex((x, j) => j >= cursor && normText(x.t) === normText(step));
    if (at < 0) return { index: i + 1, step };
    cursor = at + 1;
    return { index: i + 1, step, file: titles[at]!.file, testStep: titles[at]!.t };
  });
}

/**
 * The steps the spec lost, as code errors: `runRepairLoop` repairs a suite with errors before running it, so a spec
 * that would pass while skipping a case step still goes back to the repair.
 */
export function stepMapErrors(map: readonly StepMapEntry[]): LintFinding[] {
  return map
    .filter((e) => !e.testStep)
    .map((e) => ({
      file: "the spec",
      kind: "case-step-missing" as const,
      detail: `case step ${e.index} has no test.step() titled with its text verbatim, in the case's order: ${e.step}`,
    }));
}

/** K6: the Playwright test-agents headers on each spec file (helpers and page objects are left as they are). */
export function withSpecHeaders(suite: GeneratedSuite, h: { spec: string; seed?: string }): GeneratedSuite {
  const header = `// spec: ${h.spec}\n${h.seed ? `// seed: ${h.seed}\n` : ""}`;
  return {
    files: suite.files.map((f) =>
      isSpecFile(f.path) && !f.content.startsWith(header) ? { ...f, content: header + f.content } : f,
    ),
  };
}

/** The extra codegen prompt section for a human case: the step ↔ test.step rule, what to reuse, the seed. */
export function caseCodegenSection(c: {
  steps: readonly string[];
  /** #408: each is named in the message of the assertion that checks it, so one nobody checks is found in the code. */
  expected?: readonly string[];
  /** {@link formatReusables} of the target repo; "" or absent → none. */
  reusables?: string;
  /** The seed spec, its path relative to the generated spec's folder. */
  seed?: { path: string; content: string };
}): string {
  const parts = [
    `HUMAN-AUTHORED CASE (strict): generate ONE test for it. Each case step below is exactly one await test.step('<the step text, verbatim>', async () => { ... }), in this order; do not merge, split, reword or skip steps. Assertions for the expected result go inside the step they belong to (the last one if unclear).\n${c.steps.map((s, i) => `${i + 1}. ${s}`).join("\n")}`,
  ];
  if (c.expected?.length) {
    parts.push(
      `EXPECTED RESULTS (strict): each one below is checked by at least one assertion whose message is its text, verbatim: await expect(locator, '<the expected result, verbatim>').toBeVisible(). The assertion must fail when that result does not hold; never put the text on a check of something else or of a constant. Write it in the spec itself, also when a page object method checks the same.\n${c.expected.map((e, i) => `${i + 1}. ${e}`).join("\n")}`,
    );
  }
  if (c.reusables) {
    parts.push(
      `Existing page objects / helpers / step definitions in the target repository (paths relative to the folder the spec is written to). REUSE them: import by that relative path and call their methods instead of re-writing the same locators; write a raw locator only for what none of them covers. This overrides "self-contained" and "elements of the list above" in the rules: a step a page object method covers is a call to that method (e.g. const signup = new SignupPage(page); await signup.open();), not raw page.getBy… calls. Each method is listed as "name → what it does" (its statements, this.page shown as page): a call performs ALL of them. Never repeat in the spec an action a method you called already performed (e.g. when register → … .click() on "Sign up", do not click "Sign up" again; the form may be gone after it). When one call covers several case steps, make the call in the first of those steps; the later steps keep their test.step with only their assertions, or a comment naming the call that did it.\n${c.reusables}`,
    );
  }
  if (c.seed) {
    parts.push(
      `Seed spec (${c.seed.path}) — the environment bootstrap (auth, fixtures, data). Use the same imports and fixtures as it does (its imports are relative to its own location) and do not repeat the setup it already performs:\n\`\`\`ts\n${c.seed.content}\n\`\`\``,
    );
  }
  return parts.join("\n\n");
}

const posix = (p: string): string => p.split(sep).join("/");

/**
 * Spec files are generated for their final folder (`from`, e.g. the repo's testDir) but validated in the run's own
 * `tests/` (`to`): re-point each relative import that leaves the suite so it still reaches the same repo file. Imports
 * between the suite's own files and package imports are left alone.
 */
export function rebaseImports(suite: GeneratedSuite, dirs: { from: string; to: string }): GeneratedSuite {
  const own = new Set(suite.files.map((f) => posix(f.path).replace(/\.[cm]?[jt]sx?$/, "")));
  return {
    files: suite.files.map((f) => {
      if (!isSpecFile(f.path)) return f;
      const fileDir = dirname(f.path);
      const content = f.content.replace(/(\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(['"])(\.{1,2}\/[^'"]+)\2/g, (m, pre: string, q: string, spec: string) => {
        const inSuite = posix(join(fileDir, spec)).replace(/\.[cm]?[jt]sx?$/, "");
        if (own.has(inSuite.replace(/^\.\//, ""))) return m;
        return `${pre}${q}${importPath(resolve(dirs.to, fileDir), resolve(dirs.from, fileDir, spec))}${q}`;
      });
      return { ...f, content };
    }),
  };
}

/** What `runAutomate` needs to treat a run as a human-case run (ADR-0024). */
export interface CaseRun {
  /** The target repo: page objects are looked up here, and a `playwright.config.*` inside it takes the spec. */
  repoDir?: string;
  /** The seed spec (K5), absolute. */
  seedFile?: string;
  /** K6 header paths, relative to the repo (else the cwd), with `/`. */
  specHeader: { spec: string; seed?: string };
}

/**
 * Open a run for a human case: `runs/<id>/testcases/<file>` is the case as written, `report.json` has `mode: "case"`
 * (ADR-0024 §8). The url is `opts.url` (--url / --env-file), else the case's `url:`; neither → an error before any model
 * call. A `seed:` named by the case must sit inside the repo (else the cwd): its text goes into the prompt.
 */
export async function prepareCaseRun(opts: {
  caseFile: string;
  url?: string;
  repoDir?: string;
  seedFile?: string;
  runsBaseDir?: string;
  /** #405: the case runs in a desktop app, which opens on its own window: no url is needed. */
  desktop?: boolean;
}): Promise<{ runDir: string; case: HumanCase; caseRun: CaseRun }> {
  const caseFile = resolve(opts.caseFile);
  const parsed = parseHumanCase(await readInputFile(opts.caseFile, "Case file"));
  const url = opts.desktop ? "" : (opts.url ?? parsed.url); // an explicit --url / --env-file targets another environment
  if (!url && !opts.desktop) throw new Error("The case has no url: give `url:` in its front matter, or --url / --env-file.");
  const repoDir = opts.repoDir ? resolve(opts.repoDir) : undefined;
  const base = repoDir ?? process.cwd();
  const seedFile = opts.seedFile ? resolve(opts.seedFile) : parsed.seed ? resolveInside(base, parsed.seed) : undefined;
  if (parsed.seed && !opts.seedFile && !seedFile) {
    throw new Error(`The case's seed: ${parsed.seed} is outside ${posix(base)}: name a seed inside the repo, or pass --seed.`);
  }

  const runId = randomUUID();
  const writer = await new ArtifactStore(resolve(opts.runsBaseDir ?? defaultRunsBaseDir())).openRun(runId);
  await mkdir(join(writer.dir, "testcases"), { recursive: true });
  // Kept as `.md` whatever its extension (`.feature`, `.MD`): `automate` reads the run's `testcases/*.md`.
  const written = join(writer.dir, "testcases", `${basename(caseFile).replace(/\.[^.]*$/, "")}.md`);
  await copyFile(caseFile, written); // the case as the human wrote it — never re-rendered
  await writer.writeReport({
    schemaVersion: ARTIFACT_SCHEMA_VERSION,
    runId,
    url: url ?? "",
    mode: "case",
    pageSemantics: "",
    testCases: [parsed],
    testCaseFiles: [posix(relative(writer.dir, written))],
  });
  return {
    runDir: writer.dir,
    case: parsed,
    caseRun: {
      ...(repoDir ? { repoDir } : {}),
      ...(seedFile ? { seedFile } : {}),
      specHeader: {
        spec: posix(relative(base, caseFile)),
        ...(seedFile ? { seed: posix(relative(base, seedFile)) } : {}),
      },
    },
  };
}
