import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExploreDeps } from "../../src/agent/graph.js";
import type { StructuredInvoke } from "../../src/llm/structured.js";
import type { PageStudy } from "../../src/observe/index.js";
import { loadConfig } from "../../src/config/index.js";
import { designTestCases } from "../../src/design/index.js";
import { PromptRegistry } from "../../src/prompts/index.js";

// #387: how a permit reaches the guard and the prompts of explore, design and automate. No browser and no model.

const { validateSuite, automateCases, graph } = vi.hoisted(() => ({ validateSuite: vi.fn(), automateCases: vi.fn(), graph: vi.fn() }));
vi.mock("../../src/validate/index.js", async (original) => ({ ...(await original<object>()), validateSuite }));
vi.mock("../../src/codegen/index.js", async (original) => ({ ...(await original<object>()), automateCases }));
vi.mock("../../src/agent/graph.js", async (original) => ({ ...(await original<object>()), runExploreGraph: graph }));
vi.mock("../../src/browser/preflight.js", async (original) => ({ ...(await original<object>()), ensureBrowsersInstalled: () => undefined }));

const { runAutomate, runDesign, runExploration } = await import("../../src/agent/index.js");
const { generateSuite, automateCases: realAutomateCases } = await vi.importActual<typeof import("../../src/codegen/index.js")>("../../src/codegen/index.js");

const config = loadConfig({ LLM_PROFILE: "openrouter", OPENROUTER_API_KEY: "test-key" });
const PERMIT = { id: "pay", action: "pay for the order", host: "http://app.test", requests: ["POST /orders"], data: "card 4242", uses: 1, expiresAt: "2999-01-01T00:00:00Z" };
const passing = { results: [{ test: "t", status: "passed" }], greenRatio: 1, flakyCount: 0 };
let dir: string;
let permitsFile: string;
let log: string[];
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "cairn-permits-wiring-"));
  permitsFile = join(dir, "mine.json");
  await writeFile(permitsFile, JSON.stringify({ permits: [PERMIT] }), "utf8");
  await writeFile(join(dir, "report.json"), JSON.stringify({ runId: "r", url: "http://app.test/cart" }), "utf8");
  await mkdir(join(dir, "testcases"));
  log = [];
  automateCases.mockReset().mockResolvedValue({ files: [{ path: "t.spec.ts", content: "// a test" }] });
  validateSuite.mockReset().mockResolvedValue(passing);
  graph.mockReset().mockRejectedValue(new Error("stop here"));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

describe("runAutomate with permits", () => {
  const run = (more: object = {}) => runAutomate({ runDir: dir, config, validate: true, onProgress: (l) => log.push(l), ...more });

  it("--permits: the guard gets the permit, the code generation is told about the action", async () => {
    await run({ permitsFile });
    expect(validateSuite.mock.calls[0]![1].permits).toEqual([PERMIT]);
    expect(automateCases.mock.calls[0]![1].permits).toContain("pay for the order");
  });
  it("no --permits: plune/permits.json of the case's repo", async () => {
    await mkdir(join(dir, "plune"));
    await writeFile(join(dir, "plune", "permits.json"), JSON.stringify({ permits: [{ ...PERMIT, id: "repo" }] }), "utf8");
    await run({ caseRun: { repoDir: dir, specHeader: { spec: "x" } } });
    expect(validateSuite.mock.calls[0]![1].permits).toEqual([{ ...PERMIT, id: "repo" }]);
  });
  it("no file: neither, and not a word in the log", async () => {
    await run({ caseRun: { repoDir: dir, specHeader: { spec: "x" } } });
    expect(validateSuite.mock.calls[0]![1].permits).toEqual([]);
    expect(automateCases.mock.calls[0]![1].permits).toBeUndefined();
    expect(log.filter((l) => l.startsWith("permits"))).toEqual([]);
  });
  it("a permit for another origin than the run's is not given to the guard", async () => {
    await writeFile(permitsFile, JSON.stringify({ permits: [{ ...PERMIT, host: "https://app.test" }] }), "utf8");
    await run({ permitsFile });
    expect(validateSuite.mock.calls[0]![1].permits).toEqual([]);
    expect(log).toContainEqual(expect.stringMatching(/not used: permit pay is for https:\/\/app\.test, not http:\/\/app\.test/));
  });
  it("an invalid file stops the run before the model is called", async () => {
    await writeFile(permitsFile, JSON.stringify({ permits: [{ ...PERMIT, requests: undefined }] }), "utf8");
    await expect(run({ permitsFile })).rejects.toThrow(/permits\[0\]\.requests/);
    expect(automateCases).not.toHaveBeenCalled();
  });
  it("--allow-mutations lets every write out, so the permits are not used, and the log says so", async () => {
    await run({ permitsFile, allowMutations: true });
    expect(validateSuite.mock.calls[0]![1].permits).toEqual([]);
    expect(log).toContainEqual(expect.stringMatching(/--allow-mutations allows every write.*not used/));
  });
  it("--app refuses the flag", async () => {
    await expect(run({ permitsFile, appFile: "app.json" })).rejects.toThrow(/--app does not work with --permits/);
  });
});

describe("runExploration and runDesign with permits", () => {
  const input = () => ({ url: "http://app.test/cart", config, runsBaseDir: join(dir, "runs"), knowledgeDir: dir, permitsFile, onProgress: (l: string) => void log.push(l) });

  it("explore: the prompts get the section and the validation gets the permit", async () => {
    await expect(runExploration(input())).rejects.toThrow();
    const deps = graph.mock.calls[0]![0] as ExploreDeps;
    expect(deps.permitsText).toContain("pay for the order");
    await deps.validate(dir);
    expect(validateSuite.mock.calls[0]![1].permits).toEqual([PERMIT]);
  });
  it("design: the prompt gets the section", async () => {
    await expect(runDesign(input())).rejects.toThrow();
    expect((graph.mock.calls[0]![0] as ExploreDeps).permitsText).toContain("pay for the order");
  });
  it.each([["explore", runExploration], ["design", runDesign]])("%s: an invalid file stops the run before the page is opened", async (_name, start) => {
    await writeFile(permitsFile, "{", "utf8");
    await expect(start(input())).rejects.toThrow(/not valid JSON/);
    expect(graph).not.toHaveBeenCalled();
  });
});

describe("the prompts", () => {
  const study = { url: "http://app.test/cart", elements: [], ariaYaml: "", toolSchemas: [], hydration: undefined } as unknown as PageStudy;
  const capture = (value: unknown): { invoke: StructuredInvoke; text: () => string } => {
    let text = "";
    const invoke = (async (_: unknown, messages: { content: unknown }[]) => ((text = String(messages[0]!.content)), value)) as unknown as StructuredInvoke;
    return { invoke, text: () => text };
  };
  const prompts = new PromptRegistry();

  it("case design, explore's code and automate's code carry the section; without permits each prompt is as before", async () => {
    const ask = async (permits?: string): Promise<string[]> => {
      const d = capture({ testCases: [] });
      await designTestCases({ study, pageSemantics: "p", permits }, { invoke: d.invoke, prompts });
      const g = capture({ files: [] });
      await generateSuite({ study, pageSemantics: "p", testCases: [], permits }, { invoke: g.invoke, prompts });
      const a = capture({ files: [] });
      await realAutomateCases([], { baseUrl: "http://app.test", pageSemantics: "p", permits }, { invoke: a.invoke, prompts });
      return [d.text(), g.text(), a.text()];
    };
    const [without, withIt] = [await ask(), await ask("PERMITTED ACTIONS")];
    expect(withIt).toEqual(without.map((t) => `${t}\n\nPERMITTED ACTIONS`));
  });
});

describe("--permits", () => {
  it.each(["explore", "design", "automate"])("%s has the option", async (command) => {
    const { buildProgram } = await import("../../src/cli/index.js");
    expect(buildProgram().commands.find((c) => c.name() === command)?.options.some((o) => o.long === "--permits")).toBe(true);
  });
});
