import type { GeneratedSuite } from "../codegen/index.js";
import { CASE_ANNOTATION } from "../codegen/schema.js";
import type { TestCase } from "../design/schema.js";
import type { AnswerCase, OwnerQuestion } from "../design/between.js";
import type { ValidationReport } from "../validate/index.js";
import { testBody } from "./diff-repair.js";

/**
 * A question only the owner can answer still has an answer the app gives today. Nobody has to guess it: the test of each
 * possible answer is run. When one passes and every other one fails on its own check, the passed one stays as a guard,
 * marked as not confirmed, and the others go. Anything less (a test that is missing, did not run, or broke on the way)
 * settles nothing.
 */

type Result = ValidationReport["results"][number];

/** `test('<title>', { annotation: { type: "stableId", description: "<id>" } }`, as the generator writes it. */
const ANNOTATED = new RegExp(String.raw`(?<![\w$.])test\s*\(\s*(['"\x60])((?:\\[\s\S]|(?!\1)[^\\])*)\1\s*,\s*\{\s*annotation:\s*\{\s*type:\s*"${CASE_ANNOTATION}",\s*description:\s*"([^"]*)"`, "g");
const testsIn = (content: string): { title: string; stableId: string }[] =>
  [...content.matchAll(ANNOTATED)].map((m) => ({ title: (m[2] ?? "").replace(/\\([\s\S])/g, "$1"), stableId: m[3]! }));
const CALLS = /(?<![\w$.])test(?:\.(?:only|fixme|skip))?\s*\(\s*(['"`])((?:\\[\s\S]|(?!\1)[^\\])*)\1/g;
const titlesIn = (content: string): string[] => [...content.matchAll(CALLS)].map((m) => (m[2] ?? "").replace(/\\([\s\S])/g, "$1"));
const titleOf = (r: Result): string => r.test.split(" > ").at(-1) ?? r.test;

const byQuestion = (cases: AnswerCase[]): AnswerCase[][] => [...new Set(cases.map((c) => c.question))].map((q) => cases.filter((c) => c.question === q));

/** The results of a case's own tests; none when a title of theirs is also the title of another test, as a result knows only its title. */
function resultsOf(c: AnswerCase, suite: GeneratedSuite, v: ValidationReport): Result[] {
  const titles = new Set(suite.files.flatMap((f) => testsIn(f.content)).filter((t) => t.stableId === c.stableId).map((t) => t.title));
  const all = suite.files.flatMap((f) => titlesIn(f.content));
  if ([...titles].some((t) => all.filter((x) => x === t).length !== 1)) return [];
  return v.results.filter((r) => titles.has(titleOf(r)));
}

const STEP = /\btest\.step\s*\(\s*(['"`])((?:\\[\s\S]|(?!\1)[^\\])*)\1/g;
// fill, check and selectOption are left out: Playwright itself fails when they do not take.
const ACTION = /\.(?:click|dblclick|press|dragTo|tap)\s*\(/g;
const lastAt = (s: string, re: RegExp): number => [...s.matchAll(re)].at(-1)?.index ?? -1;

/**
 * The first step of a test that acts and then checks nothing. In a live run "finish the run" was a click whose question the
 * browser dismissed: the run stayed open, no step noticed, and both answers were clear and wrong. A test without steps is
 * read as one from click to click.
 * ponytail: an action inside a helper is not seen.
 */
export function unprovenStep(body: string): string | undefined {
  const starts = [...body.matchAll(STEP)];
  const parts = starts.length
    ? starts.map((m, i) => ({ name: m[2] ?? "", code: body.slice(m.index + m[0].length, starts[i + 1]?.index) }))
    : body.split(/(?=^.*\.(?:click|dblclick|press|dragTo|tap)\s*\()/m).map((code) => ({ name: code.split("\n")[0]!.trim(), code }));
  return parts.find((p) => lastAt(p.code, ACTION) > lastAt(p.code, /\bexpect\s*(?:\.\s*(?:poll|soft)\s*)?\(/g))?.name;
}

/** The validation with each test of an answer that has an unproven step as a failure of its own, for the repair to mend. */
function proven(cases: AnswerCase[], suite: GeneratedSuite, v: ValidationReport): ValidationReport {
  const own = new Set(cases.flatMap((c) => resultsOf(c, suite, v)));
  return {
    ...v,
    results: v.results.map((r) => {
      const step = own.has(r) ? unprovenStep(testBody(suite, r.test)) : undefined;
      return step === undefined ? r : { ...r, status: "failed" as const, failureClass: "other" as const, error: `The step "${step}" acts and nothing checks that it worked, so the test proves nothing about what follows. End it with an expect of what the page shows then.${r.error ? `\n${r.error}` : ""}` };
    }),
  };
}

/** `yes`: passed, with at least one check. `no`: failed on a check in every run. `unknown`: no result, flaky, a timeout, a dead address. */
function answerOf(rs: Result[]): "yes" | "no" | "unknown" {
  if (rs.length === 0) return "unknown";
  if (rs.every((r) => r.status === "passed" && r.assertions !== 0)) return "yes";
  return rs.every((r) => r.status === "failed" && r.failureClass === "assertion") ? "no" : "unknown";
}

/** Every test of the file belongs to one of these cases. Only such a file can be taken out without losing another test. */
const only = (content: string, ids: ReadonlySet<string>): boolean => {
  const tests = testsIn(content);
  return tests.length > 0 && tests.every((t) => ids.has(t.stableId)) && titlesIn(content).length === tests.length;
};
const removable = (c: AnswerCase, suite: GeneratedSuite): boolean =>
  suite.files.every((f) => !testsIn(f.content).some((t) => t.stableId === c.stableId) || only(f.content, new Set([c.stableId])));

const withResults = (v: ValidationReport, results: Result[]): ValidationReport => ({
  ...v,
  results,
  greenRatio: results.length ? results.filter((r) => r.status === "passed").length / results.length : 0,
  flakyCount: results.filter((r) => r.status === "flaky").length,
});

/** What the tests of one question say: today's answer, or why there is none. */
function verdict(answers: AnswerCase[], suite: GeneratedSuite, v: ValidationReport): { rows: { c: AnswerCase; rs: Result[] }[]; today?: AnswerCase; why?: OwnerQuestion["notSettled"] } {
  const rows = answers.map((c) => ({ c, rs: resultsOf(c, suite, v) }));
  const said = rows.map((r) => answerOf(r.rs));
  const yes = said.filter((s) => s === "yes").length;
  if (yes > 1) return { rows, why: "the tests did not tell the answers apart" };
  if (said.includes("unknown")) return { rows, why: "not every answer got a clear result" };
  if (yes === 0) return { rows, why: "no answer passed" };
  if (!answers.every((c) => removable(c, suite))) return { rows, why: "the tests of the answers share a file with other tests" };
  return { rows, today: answers[said.indexOf("yes")] };
}

/**
 * Before the repair loop reads a validation: the results of answers are marked, as they do not decide which attempt is the
 * best, and a question that is settled has no failures left to repair.
 */
export function markAnswers(cases: AnswerCase[], suite: GeneratedSuite, whole: ValidationReport): ValidationReport {
  const v = proven(cases, suite, whole);
  const drop = new Set<Result>();
  const own = new Set<Result>();
  for (const answers of byQuestion(cases)) {
    const { rows, today } = verdict(answers, suite, v);
    for (const { c, rs } of rows) for (const r of rs) (today && c !== today ? drop : own).add(r);
  }
  if (drop.size + own.size === 0) return whole;
  return withResults(v, v.results.filter((r) => !drop.has(r)).map((r) => (own.has(r) ? { ...r, ofAnswer: true as const } : r)));
}

export interface Settled {
  suite: GeneratedSuite;
  validation: ValidationReport;
  /** The cases that guard today's answer. */
  kept: TestCase[];
  questions: OwnerQuestion[];
}

const COLOUR = /\u001b\[[0-9;]*m/g;
const firstLine = (e: string | undefined): string => {
  const line = (e ?? "").replace(COLOUR, "").split("\n").map((l) => l.trim()).filter(Boolean);
  const [head = "", ...rest] = line;
  const detail = rest.filter((l) => /^(Locator|Expected|Received)\b/.test(l)).join("; ");
  const text = detail ? `${head} (${detail})` : head;
  return text.length > 260 ? `${text.slice(0, 260)}…` : text;
};

/** After repair, on the suite as the last validation of it saw it (`v` unfiltered): keep today's answer, take the rest out. */
export function settleToday(cases: AnswerCase[], questions: OwnerQuestion[], suite: GeneratedSuite, v: ValidationReport): Settled {
  const kept: TestCase[] = [];
  const settled = new Map<string, OwnerQuestion>();
  const gone = new Set<string>();
  const read = proven(cases, suite, v);
  for (const answers of byQuestion(cases)) {
    const { rows, today, why } = verdict(answers, suite, read);
    for (const c of answers) if (c !== today) gone.add(c.stableId);
    const q = questions.find((x) => x.question === answers[0]!.question);
    if (!q) continue;
    if (!today) {
      settled.set(q.question, { ...q, ...(why ? { notSettled: why } : {}) });
      continue;
    }
    const testCase: TestCase & Partial<AnswerCase> = { ...today };
    delete testCase.question;
    delete testCase.answer;
    kept.push({ ...testCase, preconditions: [...testCase.preconditions, `Not confirmed by the owner. It checks what the app does today: ${today.answer}`] });
    settled.set(q.question, {
      ...q,
      today: today.answer,
      guardedBy: rows.find((r) => r.c === today)!.rs[0]!.test,
      ruledOut: rows.filter((r) => r.c !== today).map((r) => ({ answer: r.c.answer, failedOn: firstLine(r.rs[0]!.error) })),
    });
  }
  const files = suite.files.filter((f) => !only(f.content, gone));
  // Only what left the suite leaves the results: a red test that is still on disk stays red in the report.
  const taken = suite.files.filter((f) => !files.includes(f));
  const left = new Set(files.flatMap((f) => titlesIn(f.content)));
  const takenTitles = new Set(taken.flatMap((f) => titlesIn(f.content)).filter((t) => !left.has(t)));
  const takenFiles = taken.map((f) => f.path);
  const results = v.results.flatMap((r) => {
    // an error in the code of a file is reported as "<kind> in <file>" (`runRepairLoop`)
    if (takenTitles.has(titleOf(r)) || takenFiles.some((p) => r.test.endsWith(` in ${p}`))) return [];
    const clean = { ...r };
    delete clean.ofAnswer;
    return [clean];
  });
  return { suite: { ...suite, files }, validation: withResults(v, results), kept, questions: questions.map((q) => settled.get(q.question) ?? q) };
}
