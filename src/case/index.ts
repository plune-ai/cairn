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

/** Numbered (`1.` / `1)`) and bulleted (`-` / `*`) items of a section, in order. */
function items(text: string | undefined): string[] {
  return (text ?? "")
    .split("\n")
    .map((l) => /^\s*(?:\d+[.)]|[-*])\s+(.+?)\s*$/.exec(l)?.[1])
    .filter((s): s is string => s !== undefined && s !== "(none)");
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

/** Read a human case file (ADR-0024). Throws on an unknown `style:` or a case with no steps — before any model call. */
export function parseHumanCase(raw: string): HumanCase {
  const md = raw.replace(/\r\n?/g, "\n");
  const { fields, body } = frontMatter(md);
  const declared = fields.style;
  if (declared !== undefined && declared !== "free" && declared !== "gherkin") {
    throw new Error(`Unknown case style "${declared}": use "free" or "gherkin".`);
  }
  const style: CaseStyle = (declared as CaseStyle | undefined) ?? (/^\s*(Given|When|Then)\s/m.test(body) ? "gherkin" : "free");
  const g = style === "gherkin" ? gherkin(body) : undefined;
  const steps = g?.steps.length ? g.steps : items(section(body, "Steps"));
  if (steps.length === 0) throw new Error("The case has no steps: list them under `## Steps` (or as Given/When/Then lines).");
  const listedExpected = items(section(body, "Expected"));
  const expected = listedExpected.length ? listedExpected : (g?.expected ?? []);
  const title = titleOf(fields, body);
  return {
    id: fields.id ?? "",
    stableId: stableCaseId([title, ...steps]),
    execution: fields.execution ?? "auto",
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

const norm = (s: string): string => s.toLowerCase().replace(/\s+/g, " ").trim().replace(/[.:;!]+$/, "");

/** One case step and the `test.step()` that carries it (absent when the spec has none). */
export interface StepMapEntry {
  /** 1-based position of the step in the case. */
  index: number;
  step: string;
  file?: string;
  testStep?: string;
}

/** Step ↔ `test.step()` traceability, checked in the generated code (ADR-0024 §3). */
export function mapSteps(steps: readonly string[], suite: GeneratedSuite): StepMapEntry[] {
  const titles = suite.files.flatMap((f) => testStepTitles(f.content).map((t) => ({ file: f.path, t })));
  return steps.map((step, i) => {
    const hit = titles.find((x) => norm(x.t) === norm(step));
    return hit ? { index: i + 1, step, file: hit.file, testStep: hit.t } : { index: i + 1, step };
  });
}

/** Repair guidance for the steps the spec lost ("" when every step is there). */
export function stepMapHint(map: readonly StepMapEntry[]): string {
  const missing = map.filter((e) => !e.testStep);
  if (missing.length === 0) return "";
  return `Case steps with no matching test.step() — add one per step, its title the step text verbatim:\n${missing.map((e) => `${e.index}. ${e.step}`).join("\n")}`;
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
  /** {@link formatReusables} of the target repo; "" or absent → none. */
  reusables?: string;
  /** The seed spec, its path relative to the generated spec's folder. */
  seed?: { path: string; content: string };
}): string {
  const parts = [
    `HUMAN-AUTHORED CASE (strict): generate ONE test for it. Each case step below is exactly one await test.step('<the step text, verbatim>', async () => { ... }), in this order; do not merge, split, reword or skip steps. Assertions for the expected result go inside the step they belong to (the last one if unclear).\n${c.steps.map((s, i) => `${i + 1}. ${s}`).join("\n")}`,
  ];
  if (c.reusables) {
    parts.push(
      `Existing page objects / helpers / step definitions in the target repository (paths relative to the folder the spec is written to). REUSE them: import by that relative path and call their methods instead of re-writing the same locators; write a raw locator only for what none of them covers.\n${c.reusables}`,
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
        let moved = posix(relative(resolve(dirs.to, fileDir), resolve(dirs.from, fileDir, spec)));
        if (!moved.startsWith(".")) moved = `./${moved}`;
        return `${pre}${q}${moved}${q}`;
      });
      return { ...f, content };
    }),
  };
}

/** What `runAutomate` needs to treat a run as a human-case run (ADR-0024). */
export interface CaseRun {
  /** The target repo: page objects are looked up here, and a `playwright.config.*` in or above it takes the spec. */
  repoDir?: string;
  /** The seed spec (K5), absolute. */
  seedFile?: string;
  /** K6 header paths, relative to the repo (else the cwd), with `/`. */
  specHeader: { spec: string; seed?: string };
}

/**
 * Open a run for a human case: `runs/<id>/testcases/<file>` is the case as written, `report.json` has `mode: "case"`
 * (ADR-0024 §8). The url is the case's `url:`, else `opts.url`; neither → an error before any model call.
 */
export async function prepareCaseRun(opts: {
  caseFile: string;
  url?: string;
  repoDir?: string;
  seedFile?: string;
  runsBaseDir?: string;
}): Promise<{ runDir: string; case: HumanCase; caseRun: CaseRun }> {
  const caseFile = resolve(opts.caseFile);
  const parsed = parseHumanCase(await readInputFile(opts.caseFile, "Case file"));
  const url = opts.url ?? parsed.url; // an explicit --url / --env-file targets another environment
  if (!url) throw new Error("The case has no url: give `url:` in its front matter, or --url / --env-file.");
  const repoDir = opts.repoDir ? resolve(opts.repoDir) : undefined;
  const base = repoDir ?? process.cwd();
  const seedRaw = opts.seedFile ?? parsed.seed;
  const seedFile = seedRaw ? resolve(opts.seedFile ? process.cwd() : base, seedRaw) : undefined;

  const runId = randomUUID();
  const writer = await new ArtifactStore(resolve(opts.runsBaseDir ?? defaultRunsBaseDir())).openRun(runId);
  await mkdir(join(writer.dir, "testcases"), { recursive: true });
  const written = join(writer.dir, "testcases", basename(caseFile));
  await copyFile(caseFile, written); // the case as the human wrote it — never re-rendered
  await writer.writeReport({
    schemaVersion: ARTIFACT_SCHEMA_VERSION,
    runId,
    url,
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
