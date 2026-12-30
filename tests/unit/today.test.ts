import { describe, it, expect } from "vitest";
import { redactValidation } from "../../src/agent/index.js";
import { markAnswers, settleToday, unprovenStep } from "../../src/agent/today.js";
import { failedTestsHint, pageAtFailure, runRepairLoop } from "../../src/agent/repair-loop.js";
import { findBetweenCriteria, type AnswerCase } from "../../src/design/between.js";
import { PromptRegistry } from "../../src/prompts/index.js";
import type { ValidationReport } from "../../src/validate/index.js";
import type { StructuredInvoke } from "../../src/llm/structured.js";

const Q = "Does a finished run keep the old title?";
const answer = (id: string, question = Q): AnswerCase => ({
  id, stableId: id, title: `title ${id}`, technique: "exploratory", kind: "active", type: "Positive", execution: "auto",
  preconditions: [], steps: ["rename"], expected: id, priority: "high", elementRefs: [], question, answer: `answer ${id}.`,
});
const test = (id: string): string => `test('title ${id}', { annotation: { type: "stableId", description: "${id}" } }, async () => {});`;
const file = (...ids: string[]) => ({ path: `${ids.join("-")}.spec.ts`, content: ids.map(test).join("\n") });
type Outcome = "passed" | "failed" | "flaky" | "timeout";
const report = (o: Record<string, Outcome>): ValidationReport => {
  const results = Object.entries(o).map(([id, s]) => ({
    test: `title ${id}`,
    status: s === "timeout" ? ("failed" as const) : s,
    ...(s === "passed" ? { assertions: 2 } : { error: `Error: ${s}`, failureClass: s === "timeout" ? ("action-timeout" as const) : ("assertion" as const) }),
  }));
  return { results, greenRatio: results.filter((r) => r.status === "passed").length / results.length, flakyCount: 0 };
};
const questions = [{ behaviour: "Renaming rewrites history", question: Q }];
const cases = [answer("old"), answer("new")];
const paths = (s: { files: { path: string }[] }) => s.files.map((f) => f.path);
const names = (v: ValidationReport) => v.results.map((r) => r.test);

describe("what the app does today", () => {
  const suite = { files: [file("base"), file("old"), file("new")] };

  it("the passed answer stays as an unconfirmed guard; the other one, failed on its check, goes and is named", () => {
    const s = settleToday(cases, questions, suite, report({ base: "passed", old: "passed", new: "failed" }));
    expect(paths(s.suite)).toEqual(["base.spec.ts", "old.spec.ts"]);
    expect(s.validation.greenRatio).toBe(1);
    expect(names(s.validation)).toEqual(["title base", "title old"]);
    expect(s.kept).toHaveLength(1);
    expect(s.kept[0]).not.toHaveProperty("question");
    expect(s.kept[0]?.preconditions.join()).toContain("Not confirmed by the owner");
    expect(s.questions).toEqual([{ ...questions[0], today: "answer old.", guardedBy: "title old", ruledOut: [{ answer: "answer new.", failedOn: "Error: failed" }] }]);
  });

  const unclear = "not every answer got a clear result";
  for (const [name, files, r, notSettled] of [
    ["no answer passed", suite.files, report({ base: "passed", old: "failed", new: "failed" }), "no answer passed"],
    ["all passed", suite.files, report({ base: "passed", old: "passed", new: "passed" }), "the tests did not tell the answers apart"],
    ["the other one is flaky", suite.files, report({ base: "passed", old: "passed", new: "flaky" }), unclear],
    ["the other one broke on the way", suite.files, report({ base: "passed", old: "passed", new: "timeout" }), unclear],
    ["the other one was never written", [file("base"), file("old")], report({ base: "passed", old: "passed" }), unclear],
    ["the other one did not run", suite.files, report({ base: "passed", old: "passed" }), unclear],
  ] as const)
    it(`the question stays open when ${name}`, () => {
      const s = settleToday(cases, questions, { files: [...files] }, r);
      expect(paths(s.suite)).toEqual(["base.spec.ts"]);
      expect(names(s.validation)).toEqual(["title base"]);
      expect([s.kept, s.questions]).toEqual([[], [{ ...questions[0], notSettled }]]);
    });

  it("a pass without a single check is no answer", () => {
    const r = report({ base: "passed", old: "passed", new: "failed" });
    r.results[1]!.assertions = 0;
    expect(settleToday(cases, questions, suite, r).questions[0]?.notSettled).toBe(unclear);
  });

  it("an answer whose test acts and does not check that it worked settles nothing and goes to repair with the reason", () => {
    const blind = (id: string) => ({ path: `${id}.spec.ts`, content: test(id).replace("{}", `{\n  await test.step('finish the run', async () => {\n    await page.getByRole('button').click();\n  });\n  await test.step('look', async () => {\n    await expect(x).toBeVisible();\n  });\n}`) });
    const files = { files: [file("base"), blind("old"), blind("new")] };
    const r = report({ base: "passed", old: "passed", new: "failed" });
    const marked = markAnswers(cases, files, r);
    expect(marked.results.map((x) => x.status)).toEqual(["passed", "failed", "failed"]);
    expect(failedTestsHint(marked.results)).toContain('The step "finish the run" acts and nothing checks that it worked');
    expect(failedTestsHint(marked.results)).toContain("never the check of the answer");
    expect(settleToday(cases, questions, files, r)).toMatchObject({ kept: [], questions: [{ notSettled: unclear }], validation: { greenRatio: 1 } });
  });

  it("reads a test without steps from click to click", () => {
    expect(unprovenStep("  await a.click();\n  await expect(b).toBeVisible();\n  await c.fill('x');\n  await d.click();\n  await expect.poll(f).toBe(1);")).toBeUndefined();
    expect(unprovenStep("  await a.click();\n  await d.click();\n  await expect(b).toBeVisible();")).toBe("await a.click();");
  });

  it("an error in the code of an answer's file leaves with the file", () => {
    const r = report({ base: "passed", old: "passed" });
    r.results.push({ test: "ambiguous-locator in new.spec.ts", status: "failed", error: "d" });
    const s = settleToday(cases, questions, suite, r);
    expect([names(s.validation), s.kept]).toEqual([["title base"], []]);
  });

  it("a test that shares its file with another case is not removed, and its red result is not hidden", () => {
    const mixed = { files: [file("base", "new"), file("old")] };
    const r = report({ base: "passed", old: "passed", new: "failed" });
    expect(names(markAnswers(cases, mixed, r))).toEqual(names(r));
    const s = settleToday(cases, questions, mixed, r);
    expect(paths(s.suite)).toEqual(["base-new.spec.ts"]);
    expect(names(s.validation)).toEqual(["title base", "title new"]);
    expect(s.kept).toEqual([]);
  });

  it("the red result of another test with the same title is not hidden", () => {
    const twin = { path: "twin.spec.ts", content: "test('title new', async () => {});" };
    const r = report({ old: "passed", new: "failed" });
    const both = { files: [twin, file("old"), file("new")] };
    expect(names(markAnswers(cases, both, r))).toEqual(["title old", "title new"]);
    const s = settleToday(cases, questions, both, r);
    expect([paths(s.suite), names(s.validation), s.kept]).toEqual([["twin.spec.ts"], ["title new"], []]);
  });

  it("two questions are settled apart", () => {
    const all = [...cases, answer("a", "other?"), answer("b", "other?")];
    const s = settleToday(all, [...questions, { behaviour: "x", question: "other?" }], { files: [...suite.files, file("a"), file("b")] }, report({ base: "passed", old: "passed", new: "failed", a: "failed", b: "failed" }));
    expect(s.kept.map((c) => c.stableId)).toEqual(["old"]);
    expect(s.questions[1]).toEqual({ behaviour: "x", question: "other?", notSettled: "no answer passed" });
  });
});

describe("the tests of answers in the repair loop", () => {
  const run = async (reports: ValidationReport[], maxRepair = 3) => {
    const hints: (string | undefined)[] = [];
    let n = 0;
    const r = await runRepairLoop({
      generate: async (hint) => (hints.push(hint), { files: [{ path: `attempt-${hints.length - 1}`, content: "" }] }),
      validate: async () => markAnswers(cases, { files: [file("base"), file("old"), file("new")] }, reports[Math.min(n++, reports.length - 1)]!),
      maxRepair,
    });
    return { kept: r.bestSuite.files[0]?.path, attempts: r.attempts, hints };
  };

  it("an answer that turns green does not make up for an ordinary test that turns red", async () => {
    const r = await run([report({ base: "passed", x: "passed", y: "failed", old: "failed", new: "failed" }), report({ base: "passed", x: "failed", y: "failed", old: "passed", new: "failed" })], 1);
    expect(r.kept).toBe("attempt-0");
  });

  it("with everything else green one attempt is made for the answers, and it counts when it settles them", async () => {
    const open = report({ base: "passed", old: "timeout", new: "failed" });
    expect(await run([open])).toMatchObject({ attempts: 1, kept: "attempt-0" });
    expect(await run([open, report({ base: "passed", old: "passed", new: "failed" })])).toMatchObject({ attempts: 1, kept: "attempt-1" });
  });

  it("a settled question leaves nothing to repair, a test that broke on the way does", async () => {
    expect((await run([report({ base: "passed", old: "passed", new: "failed" })])).attempts).toBe(0);
    expect((await run([report({ base: "passed", old: "passed", new: "timeout" })])).hints[1]).toContain("title new");
  });
});

describe("the possible answers of an open question", () => {
  const c = (expected: string, execution = "auto") => ({ title: `run shows ${expected}`, technique: "exploratory", execution, steps: ["rename"], expected, priority: "high", elementRefs: ["e1", "ghost"] });
  const ask = (answers: unknown[]) =>
    findBetweenCriteria(
      { testCases: [], pageSemantics: "x", elements: [{ ref: "e1", role: "button", name: "Rename", interactive: true, count: 1, verified: true }] },
      { invoke: (async (schema: { parse: (v: unknown) => unknown }) => schema.parse({ findings: [{ behaviour: "b", basis: "unknown", question: Q, answers }] })) as unknown as StructuredInvoke, prompts: new PromptRegistry() },
    );

  it("come back apart from the cases", async () => {
    const out = await ask([{ answer: "old", case: c("old") }, { answer: "new", case: c("new") }]);
    expect([out.cases, out.questions]).toEqual([[], [{ behaviour: "b", question: Q }]]);
    expect(out.answers.map((a) => [a.id, a.question, a.answer, a.elementRefs])).toEqual([["answer-1", Q, "old", ["e1"]], ["answer-2", Q, "new", ["e1"]]]);
  });

  it("one answer alone, two equal ones or one only a person can check leave the question as it is", async () => {
    for (const answers of [[{ answer: "old", case: c("old") }], [{ answer: "a", case: c("old") }, { answer: "b", case: c("old") }], [{ answer: "old", case: c("old") }, { answer: "new", case: c("new", "manual") }]])
      expect((await ask(answers)).answers).toEqual([]);
  });
});

it("the number of questions and answers is held in the code, not only in the prompt", async () => {
  const c = (q: number, a: number) => ({ answer: `${a}`, case: { title: `q${q} a${a}`, technique: "exploratory", steps: ["s"], expected: `${a}`, priority: "high" } });
  const finding = (q: number, n: number) => ({ behaviour: "b", basis: "unknown", question: `q${q}?`, answers: Array.from({ length: n }, (_, a) => c(q, a)) });
  const out = await findBetweenCriteria(
    { testCases: [], pageSemantics: "x", elements: [] },
    { invoke: (async (schema: { parse: (v: unknown) => unknown }) => schema.parse({ findings: [finding(0, 5), ...[1, 2, 3, 4, 5, 6].map((q) => finding(q, 2))] })) as unknown as StructuredInvoke, prompts: new PromptRegistry() },
  );
  expect(out.questions).toHaveLength(7);
  expect([...new Set(out.answers.map((a) => a.question))]).toEqual(["q1?", "q2?", "q3?", "q4?"]);
});

describe("the page a test failed on goes into the repair hint", () => {
  const snapshot = `- main:\n  - paragraph: Add a note to a failed case\n  - heading "Release 1.4" [level=2]\n${Array.from({ length: 30 }, (_, i) => `  - checkbox "Select case ${i}"`).join("\n")}\n  - link "Export CSV":\n    - /url: /api/x\n  - button "Finish run"`;

  it("with the controls and short texts, and only a few of those that look alike", () => {
    const page = pageAtFailure(snapshot);
    expect(page).toContain('link "Export CSV"');
    expect(page).toContain('text "Add a note to a failed case"');
    expect(page).toContain('the screen is "Release 1.4"');
    expect(page).toContain('checkbox "Select case 2" · and 27 more checkbox "Select…');
    expect(page).not.toContain("Select case 3");
    expect(failedTestsHint([{ test: "t", status: "failed", error: "no button", pageSnapshot: snapshot }])).toBe(`- t: no button${page}`);
  });

  it("with the message of a plain div, and without an address or a key of a person", () => {
    const page = pageAtFailure('- generic: Title is required\n- generic: Signed in as ivan@example.com\n- text: Your key sk-live-1234567890\n- textbox "Name"');
    expect(page).toContain('text "Title is required"');
    expect(page).toContain('text "Signed in as [masked]"');
    expect(page).toContain('text "Your key [masked]"');
  });

  it("an address nothing answers at is named as taken from a text", () => {
    const hint = (error: string) => failedTestsHint([{ test: "t", status: "failed", error }]);
    expect(hint("Error: page.goto: net::ERR_CONNECTION_REFUSED at http://localhost:4100/team-a")).toContain("nothing answers at http://localhost:4100. ");
    expect(hint("Error: page.goto: net::ERR_ABORTED at http://localhost:4100/x")).not.toContain("nothing answers");
  });

  it("without a snapshot the hint is unchanged", () => {
    expect(failedTestsHint([{ test: "t", status: "failed", error: "boom" }])).toBe("- t: boom");
  });
});

it("a secret from the environment or the knowledge files does not reach the repair", () => {
  const v: ValidationReport = { greenRatio: 0, flakyCount: 0, results: [{ test: "t", status: "failed", error: "typed Adm1n!2024", pageSnapshot: '- text: Adm1n!2024 and env-secret' }] };
  expect(JSON.stringify(redactValidation(v, ["env-secret"], ["Adm1n!2024"]))).not.toMatch(/Adm1n|env-secret/);
});
