import { describe, expect, it, vi } from "vitest";
import { brokenEnvironment } from "../../src/agent/failure-cause.js";
import { failedTestsHint, runRepairLoop } from "../../src/agent/repair-loop.js";
import { batchedGenerator, CASES_PER_REPLY } from "../../src/codegen/batches.js";
import { findBetweenCriteria } from "../../src/design/between.js";
import { StructuredOutputError, type StructuredInvoke } from "../../src/llm/structured.js";
import { PromptRegistry } from "../../src/prompts/index.js";
import { projectBaseUrl } from "../../src/project/index.js";
import { greenShare } from "../../src/validate/receipt.js";
import type { ValidationReport } from "../../src/validate/index.js";

const APP = "http://localhost:4100/demo";
const refused = (origin: string): string => `Error: page.goto: net::ERR_CONNECTION_REFUSED at ${origin}/demo`;
const red = (...errors: string[]): ValidationReport => ({ results: errors.map((error, i) => ({ test: `t${i}`, status: "failed" as const, error })), greenRatio: 0, flakyCount: 0 });

describe("a broken environment is not repaired", () => {
  it("knows the app that does not answer and the missing Playwright from what the code got wrong", () => {
    expect(brokenEnvironment(refused("http://localhost:4100"), APP)).toBe("the app does not answer at http://localhost:4100");
    expect(brokenEnvironment(refused("http://localhost:3000"), APP)).toBeUndefined();
    expect(brokenEnvironment("Error: Cannot find module '@playwright/test'", APP)).toContain("Playwright is not installed");
    expect(brokenEnvironment("Error: Cannot find module '../pages/run'", APP)).toBeUndefined();
    expect(brokenEnvironment("expect(locator).toBeVisible() failed", APP)).toBeUndefined();
  });

  const run = async (v: ValidationReport) => {
    const generate = vi.fn(async () => ({ files: [{ path: "a.spec.ts", content: "" }] }));
    const seen: string[] = [];
    const result = await runRepairLoop({ generate, validate: async () => v, maxRepair: 2, broken: (e) => brokenEnvironment(e, APP), onProgress: (e) => seen.push(e) });
    return { result, calls: generate.mock.calls.length, seen };
  };

  it("spends no repair when every failure lies outside the code", async () => {
    const { result, calls, seen } = await run(red(refused("http://localhost:4100"), refused("http://localhost:4100")));
    expect(calls).toBe(1);
    expect(result).toMatchObject({ attempts: 0, environment: "the app does not answer at http://localhost:4100" });
    expect(seen.join("\n")).toContain("The tests were not judged");
  });

  it("repairs as before when one failure is of the code", async () => {
    const { result, calls } = await run(red(refused("http://localhost:4100"), "element(s) not found"));
    expect(calls).toBeGreaterThan(1);
    expect(result.environment).toBeUndefined();
  });
});

describe("projectBaseUrl", () => {
  it("takes the run's origin, or the config's own value on that origin", () => {
    expect(projectBaseUrl("use: { baseURL: 'http://localhost:4100/app/' }", APP)).toBe("http://localhost:4100/app/");
    expect(projectBaseUrl("use: { baseURL: process.env.BASE_URL ?? 'http://localhost:3000' }", APP)).toBe("http://localhost:4100");
    expect(projectBaseUrl("const baseURL = x;\nuse: { baseURL }", APP)).toBe("http://localhost:4100");
  });
  it("a project without one gets none: its specs would not open there either", () => {
    expect(projectBaseUrl("use: { headless: true }", APP)).toBeUndefined();
    expect(projectBaseUrl("// baseURL: 'http://localhost:4100'\nuse: {}", APP)).toBeUndefined();
  });
});

describe("greenShare", () => {
  const passed = (extra: object) => ({ test: "t", status: "passed" as const, ...extra });
  it("names the weak passes beside the green share", () => {
    const results = [passed({ assertions: 2, writeNotReadBack: false }), passed({ assertions: 0, writeNotReadBack: true }), passed({ assertions: 1, writeNotReadBack: true }), passed({ assertions: 1, writeNotReadBack: false })];
    expect(greenShare({ results, greenRatio: 1 })).toBe("100% green (1 checked nothing, 2 did not read a write back)");
    expect(greenShare({ results: [passed({ assertions: 1 })], greenRatio: 1 })).toBe("100% green");
  });
});

describe("batchedGenerator: files two replies name alike", () => {
  const cases = Array.from({ length: CASES_PER_REPLY + 1 }, (_, i) => ({ stableId: `id-${i}` }));
  const reply = (helper: (first: boolean) => string) => async (some: { stableId: string }[]) => ({
    files: [
      { path: "helpers.ts", content: helper(some.length > 1) },
      { path: "a.spec.ts", content: `import { go } from './helpers';\ntest('${some[0]!.stableId}', async () => {});` },
    ],
  });
  it("the later one is renamed together with the imports of its own reply", async () => {
    const { files } = await batchedGenerator(cases, reply((first) => `export const go = ${first};`))();
    expect(files.map((f) => f.path)).toEqual(["helpers.ts", "a.spec.ts", "helpers-2.ts", "a-2.spec.ts"]);
    expect(files[1]!.content).toContain("from './helpers'");
    expect(files[3]!.content).toContain("from './helpers-2'");
  });
  it("a helper written word for word twice stays one file", async () => {
    const { files } = await batchedGenerator(cases, reply(() => "export const go = 1;"))();
    expect(files.map((f) => f.path)).toEqual(["helpers.ts", "a.spec.ts", "a-2.spec.ts"]);
  });
  it("a reply cut off in the middle is asked for in halves", async () => {
    const sizes: number[] = [];
    const { files } = await batchedGenerator(cases.slice(0, 4), async (some) => {
      sizes.push(some.length);
      if (some.length > 2) throw new StructuredOutputError("CodegenReply", "Unterminated string in JSON", "");
      return { files: [{ path: `${some[0]!.stableId}.spec.ts`, content: "" }] };
    })();
    expect(sizes).toEqual([4, 2, 2]);
    expect(files).toHaveLength(2);
  });
});

describe("--between asks two rounds", () => {
  const c = (title: string) => ({ title, technique: "exploratory", kind: "active", type: "Positive", steps: [title], expected: title, priority: "high", elementRefs: [] });
  const ask = async (second: () => object) => {
    const sent: string[] = [];
    const invoke: StructuredInvoke = async (schema, messages) => {
      sent.push(String(messages[0]?.content));
      return schema.parse(sent.length === 1 ? { findings: [{ behaviour: "b", basis: "norm", case: c("A double click adds one row") }] } : second());
    };
    const out = await findBetweenCriteria({ testCases: [], pageSemantics: "x", elements: [] }, { invoke, prompts: new PromptRegistry() });
    return { sent, titles: out.cases.map((x) => x.title) };
  };
  it("the second is about data and time, and knows what the first one found", async () => {
    const { sent, titles } = await ask(() => ({ findings: [{ behaviour: "b", basis: "norm", case: c("Two people take the last unit at once") }] }));
    expect(sent).toHaveLength(2);
    expect(sent[0]).toContain("double click");
    expect(sent[0]).not.toContain("Another time zone");
    expect(sent[1]).toContain("Another time zone");
    expect(sent[1]).toContain("- A double click adds one row");
    expect(sent.join("")).not.toMatch(/\{\{\w+\}\}/);
    expect(titles).toEqual(["A double click adds one row", "Two people take the last unit at once"]);
  });
  it("a second reply that does not parse leaves the first round's cases", async () => {
    const { titles } = await ask(() => { throw new StructuredOutputError("BetweenResult", "Unterminated string in JSON", ""); });
    expect(titles).toEqual(["A double click adds one row"]);
  });
});

describe("a dialog nobody answered", () => {
  it("is named in the repair hint with what to register; without one the hint is as before", () => {
    const base = { test: "t", status: "failed" as const, error: "element(s) not found" };
    expect(failedTestsHint([{ ...base, dialogs: ['confirm "Leave without saving?"'] }])).toMatch(/Playwright pressed Cancel.*confirm "Leave without saving\?".*page\.once\('dialog'/s);
    expect(failedTestsHint([base])).not.toContain("dialog");
  });
});
