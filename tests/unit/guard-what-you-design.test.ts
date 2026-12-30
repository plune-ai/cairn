import { describe, it, expect } from "vitest";
import { designTestCases, type TestCase } from "../../src/design/index.js";
import { findBetweenCriteria } from "../../src/design/between.js";
import { automateCases, batchedGenerator, CASES_PER_REPLY, generateSuite } from "../../src/codegen/index.js";
import { lintErrors } from "../../src/codegen/lint.js";
import { StructuredOutputError } from "../../src/llm/structured.js";
import { runRepairLoop } from "../../src/agent/repair-loop.js";
import { unguardedAdvice, unguardedCases } from "../../src/eval/unguarded.js";
import { PromptRegistry } from "../../src/prompts/index.js";
import type { StructuredInvoke } from "../../src/llm/structured.js";
import type { PageStudy } from "../../src/observe/index.js";

const tc = (over: Partial<TestCase>): TestCase => ({
  id: "tc-1", stableId: "s1", title: "t", technique: "exploratory", kind: "active", type: "Positive", execution: "auto",
  preconditions: [], steps: ["s"], expected: "e", priority: "medium", elementRefs: [], ...over,
});
const study = { url: "https://app.test/", elements: [], ariaYaml: "", consoleErrors: [] } as unknown as PageStudy;
/** Keeps the prompt it was sent and answers with a fixed value. */
const spy = (value: unknown) => {
  const sent: string[] = [];
  const invoke: StructuredInvoke = async (schema, messages) => {
    sent.push(String(messages[0]?.content));
    return schema.parse(value);
  };
  return { sent, invoke };
};
const ALLOWED = "DATA CHANGES ARE ALLOWED IN THIS RUN";

describe("--allow-mutations reaches the prompts", () => {
  for (const allowMutations of [undefined, true]) {
    it(`design and codegen, allowMutations=${allowMutations}`, async () => {
      const d = spy({ testCases: [] });
      await designTestCases({ study, pageSemantics: "x", allowMutations }, { invoke: d.invoke, prompts: new PromptRegistry() });
      const c = spy({ files: [{ path: "x.spec.ts", content: "" }] });
      await generateSuite({ study, pageSemantics: "x", testCases: [tc({})], allowMutations }, { invoke: c.invoke, prompts: new PromptRegistry() });
      expect(d.sent[0]?.includes(ALLOWED)).toBe(Boolean(allowMutations));
      expect(c.sent[0]?.includes(ALLOWED)).toBe(Boolean(allowMutations));
    });
  }
});

it("automate gets the same section, unless a human case already says what to do", async () => {
  const sent = async (ctx: object) => {
    const c = spy({ files: [{ path: "x.spec.ts", content: "" }] });
    await automateCases([{ title: "t", stableId: "s1", steps: ["s"], expected: ["e"], selectors: [] } as never], { baseUrl: "https://app.test", pageSemantics: "x", ...ctx }, { invoke: c.invoke, prompts: new PromptRegistry() });
    return c.sent[0]?.includes(ALLOWED);
  };
  expect([await sent({}), await sent({ allowMutations: true }), await sent({ allowMutations: true, caseSection: "steps" })]).toEqual([false, true, false]);
});

describe("findBetweenCriteria", () => {
  it("never replaces a case that is there already", async () => {
    const old = tc({ title: "old", elementRefs: ["e1"], priority: "medium" });
    const { invoke } = spy({ findings: [{ behaviour: "b", basis: "norm", question: "", case: { title: "new", technique: "exploratory", kind: "active", type: "Positive", steps: ["s"], expected: "another result", priority: "critical", elementRefs: ["e1"] } }] });
    const out = await findBetweenCriteria({ testCases: [old], pageSemantics: "x", elements: [{ ref: "e1", role: "button", name: "Go", interactive: true, count: 1, verified: true }] }, { invoke, prompts: new PromptRegistry() });
    expect(out.cases).toEqual([old]);
  });

  it("a known answer becomes a case; an unknown one becomes a question, even with a case attached", async () => {
    const theCase = { title: "Unsaved comment is not lost on Publish", technique: "state-transition", steps: ["type", "publish"], expected: "the comment is there", priority: "high", elementRefs: ["e1", "ghost"] };
    const { invoke } = spy({
      findings: [
        { behaviour: "Publish drops an unsaved comment", basis: "norm", question: "", case: theCase },
        { behaviour: "Rounding", basis: "unknown", question: "66% or 67%?", case: { ...theCase, title: "2 of 3 reads 66%" } },
      ],
    });
    const out = await findBetweenCriteria(
      { testCases: [tc({})], pageSemantics: "x", elements: [{ ref: "e1", role: "button", name: "Publish", interactive: true, count: 1, verified: true }] },
      { invoke, prompts: new PromptRegistry() },
    );
    expect(out.cases.map((c) => c.title)).toEqual(["t", theCase.title]);
    expect(out.cases[1]?.elementRefs).toEqual(["e1"]);
    expect(out.added).toBe(1);
    expect(out.questions).toEqual([{ behaviour: "Rounding", question: "66% or 67%?" }]);
  });
});

describe("batchedGenerator", () => {
  const many = Array.from({ length: CASES_PER_REPLY + 2 }, (_, i) => tc({ id: `tc-${i}`, stableId: `sid-${i}-`, title: `case ${i}!` }));
  const fake = (calls: string[][]) => async (cases: TestCase[], hint?: string) => {
    calls.push(cases.map((c) => c.title));
    return { files: cases.map((c) => ({ path: "x.spec.ts", content: `test('${c.title}', {d:'${c.stableId}'}, ${hint ? "2" : "1"})` })) };
  };

  it("few cases: one reply, and a repair rewrites all of them", async () => {
    const calls: string[][] = [];
    const g = batchedGenerator(many.slice(0, 3), fake(calls));
    await g(); await g("- case 1!: boom");
    expect(calls.map((c) => c.length)).toEqual([3, 3]);
  });

  it("many cases: several replies, no file lost to an equal name, and a repair rewrites only what failed", async () => {
    const calls: string[][] = [];
    const g = batchedGenerator(many, fake(calls));
    const first = await g();
    expect(calls.map((c) => c.length)).toEqual([CASES_PER_REPLY, 2]);
    expect(new Set(first.files.map((f) => f.path)).size).toBe(many.length);
    const second = await g("- case 1!: boom");
    expect(calls[2]).toEqual(["case 1!"]);
    expect(second.files).toHaveLength(many.length);
    expect(second.files.filter((f) => f.content.endsWith("2)"))).toHaveLength(1);
  });

  it("a title that is part of the failed one is another test and is not written again", async () => {
    const calls: string[][] = [];
    const cases = [...many, tc({ id: "tc-x", stableId: "sid-x-", title: "Add" }), tc({ id: "tc-y", stableId: "sid-y-", title: "Add twice" })];
    const g = batchedGenerator(cases, fake(calls));
    await g(); calls.length = 0; await g("- Add twice: boom");
    expect(calls).toEqual([["Add twice"]]);
  });

  it("a failure that cannot be traced to a case rewrites the suite", async () => {
    const calls: string[][] = [];
    const g = batchedGenerator(many, fake(calls));
    await g(); await g("- something else broke");
    expect(calls.flat()).toHaveLength(many.length * 2);
  });
});

describe("a cut-off reply", () => {
  const many = Array.from({ length: CASES_PER_REPLY + 1 }, (_, i) => tc({ id: `tc-${i}`, stableId: `sid-${i}-`, title: `case ${i}!` }));
  const cutOff = () => new StructuredOutputError("GeneratedSuite", "Unterminated string in JSON", "{");

  it("is asked for again in halves, and a case that cannot be written does not take the others with it", async () => {
    const g = batchedGenerator(many, async (cases) => {
      if (cases.some((c) => c.title === "case 2!")) throw cutOff();
      return { files: cases.map((c) => ({ path: `${c.id}.spec.ts`, content: c.stableId })) };
    });
    expect((await g()).files.map((f) => f.path)).toEqual(many.filter((c) => c.title !== "case 2!").map((c) => `${c.id}.spec.ts`));
  });

  it("also with few cases; equal names without a spec ending do not hang", async () => {
    const g = batchedGenerator(many.slice(0, 6), async (cases) => {
      if (cases.length > 3) throw cutOff();
      return { files: cases.map((c) => ({ path: "same.json", content: c.stableId })) };
    });
    expect((await g()).files.map((f) => f.path)).toEqual(["same.json", "same-2.json", "same-3.json", "same-4.json", "same-5.json", "same-6.json"]);
  });

  it("another error (a spent budget) is not swallowed", async () => {
    await expect(batchedGenerator(many, async () => { throw new Error("budget exhausted"); })()).rejects.toThrow("budget exhausted");
    await expect(batchedGenerator(many, async () => { throw cutOff(); })()).rejects.toThrow("Unterminated string");
  });
});

describe("locators in a test that makes its own data", () => {
  const known = [{ role: "button", name: "Start run", count: 1 }];
  const file = (content: string, dataChanges = true) => lintErrors({ files: [{ path: "a.spec.ts", content }] }, known, { dataChanges }).map((e) => e.kind);
  const kinds = (body: string, dataChanges = true) => file(`test('t', async ({ page }) => {\n${body}\n});`, dataChanges);
  const start = "await page.getByRole('button', { name: 'Start run', exact: true }).click();";
  const made = "await page.getByRole('combobox', { name: 'Status of mine', exact: true }).selectOption('failed');";

  it("an element that appears after a click is left to the run; a made-up one before it is still an error", () => {
    expect(kinds(`${start}\n${made}`)).toEqual([]);
    expect(kinds(`${start}\n${made}`, false)).toEqual(["ambiguous-locator"]);
    expect(kinds(`${made}\n${start}`)).toEqual(["ambiguous-locator"]);
  });

  it("a helper, a hook, a kept locator and a name put together at run time are not taken for made-up ones", () => {
    for (const body of [
      `await addCase(page, 'x');\n${made}`,
      `const box = page.getByRole('checkbox', { name: 'Select mine', exact: true });\n${start}\nawait box.check();`,
      `await expect(page.getByRole('checkbox', { name: 'Select ' + title, exact: true })).toBeVisible();`,
    ]) expect(kinds(body), body).toEqual([]);
    const inTest = `test('t', async ({ page }) => { ${made} });`;
    expect(file(`test.beforeEach(async ({ page }) => { ${start} });\n${inTest}`)).toEqual([]);
    expect(file(`test.beforeEach(async ({ page }) => { await page.goto('/'); });\n${inTest}`)).toHaveLength(1);
  });

  it("the absence of an element nobody ever saw proves nothing", () => {
    const box = "page.getByRole('checkbox', { name: 'Selct Login', exact: true })";
    expect(kinds(`${start}\nawait expect(${box}).toHaveCount(0);`)).toEqual(["ambiguous-locator"]);
    expect(kinds(`${start}\nawait expect(${box}).not.toBeVisible();`)).toEqual(["ambiguous-locator"]);
    expect(kinds(`${start}\nawait expect(${box}).toBeVisible();\n${start}\nawait expect(${box}).toHaveCount(0);`)).toEqual([]);
  });
});

describe("one file with an error in its code", () => {
  const file = (name: string) => ({ path: `${name}.spec.ts`, content: `test('${name}', f)` });
  const errors = (s: { files: { path: string }[] }) => s.files.filter((f) => f.path.startsWith("bad")).map((f) => ({ file: f.path, kind: "mouse-click" as const, detail: "d" }));
  const run = async (suites: string[][]) => {
    let onDisk: string[] = [];
    let n = 0;
    const r = await runRepairLoop({
      generate: async () => ({ files: suites[Math.min(n++, suites.length - 1)]!.map(file) }),
      write: async (s) => { onDisk = s.files.map((f) => f.path); },
      validate: async () => ({ greenRatio: 1, flakyCount: 0, results: onDisk.map((p) => ({ test: p.replace(".spec.ts", ""), status: "passed" as const })) }),
      errors,
      maxRepair: 1,
    });
    return { r, onDisk };
  };

  it("does not keep the others from running, is not run itself and is reported as failed", async () => {
    const { r, onDisk } = await run([["good", "bad"]]);
    expect(onDisk).toEqual(["good.spec.ts"]);
    expect(r.bestValidation.results.map((x) => [x.test, x.status])).toEqual([["good", "passed"], ["mouse-click in bad.spec.ts", "failed"]]);
    expect(r.bestValidation.greenRatio).toBe(0.5);
    expect(r.bestSuite.files).toHaveLength(2);
  });

  it("costs no attempt: the good files of each one run, and what is red among them goes to repair with the errors", async () => {
    const hints: string[] = [];
    let disk: string[] = [];
    const r = await runRepairLoop({
      generate: async (hint) => { hints.push(hint ?? ""); return { files: ["good", "red", hint ? "mended" : "bad"].map(file) }; },
      write: async (s) => { disk = s.files.map((f) => f.path); },
      validate: async () => { const ran = disk.length ? disk : ["good.spec.ts", "red.spec.ts", "mended.spec.ts"]; disk = []; return { greenRatio: 0.5, flakyCount: 0, results: ran.map((p) => ({ test: p.replace(".spec.ts", ""), status: hints.length === 1 && p.startsWith("red") ? "failed" as const : "passed" as const, error: "why" })) }; },
      errors,
      maxRepair: 1,
    });
    expect(hints[1]).toContain("- red: why");
    expect(hints[1]).toContain("mouse-click in bad.spec.ts");
    expect(r.attempts).toBe(1);
  });

  it("the attempt with the most green tests is the one that stays", async () => {
    expect((await run([["good", "fine", "bad"], ["bad-1", "bad-2", "good"]])).onDisk).toEqual(["good.spec.ts", "fine.spec.ts"]);
  });
});

describe("unguardedCases", () => {
  const spec = (title: string, id: string) => ({ path: `${id}.spec.ts`, content: `test('${title}', { annotation: { type: "stableId", description: "${id}" } }, f)` });

  it("lists what no green test stands behind, with the next step", () => {
    const cases = [tc({ title: "green one" }), tc({ title: "red one" }), tc({ title: "by hand", execution: "manual" }), tc({ title: "forgotten" })];
    const list = unguardedCases(cases, { greenRatio: 0.5, flakyCount: 0, results: [{ test: "Green one", status: "passed" }, { test: "group > red one", status: "failed" }] });
    expect(list).toEqual([{ title: "red one", why: "test not green" }, { title: "by hand", why: "manual" }, { title: "forgotten", why: "no test" }]);
    expect(unguardedAdvice(list, { runDir: "runs/1" }).join("\n")).toContain("--allow-mutations");
    const allowed = unguardedAdvice(list, { runDir: "runs/1", allowMutations: true }).join("\n");
    expect(allowed).toContain("cairn promote --run runs/1");
    expect(allowed).toContain("cairn automate --run runs/1 --validate --allow-mutations");
  });

  it("goes by the id in the test: a reworded title counts, a partly equal one does not, a test nobody ran is named", () => {
    const cases = [tc({ title: "Search", stableId: "a" }), tc({ title: "Rename", stableId: "b" }), tc({ title: "Archive", stableId: "c" })];
    const suite = { files: [spec("Search ignores case", "z"), spec("A case gets a new name", "b"), spec("Archive", "c")] };
    const results = [{ test: "Search ignores case", status: "passed" as const }, { test: "A case gets a new name", status: "passed" as const }];
    expect(unguardedCases(cases, { greenRatio: 1, flakyCount: 0, results }, suite)).toEqual([{ title: "Search", why: "no test" }, { title: "Archive", why: "not run" }]);
  });
});
