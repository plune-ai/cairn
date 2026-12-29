import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../../src/config/index.js";

// No model is called: codegen, the Playwright run and the diff diagnosis are stubbed (K2 tests spend nothing).
const { validateSuite, automateCases, diagnoseFailures } = vi.hoisted(() => ({
  validateSuite: vi.fn(),
  automateCases: vi.fn(),
  diagnoseFailures: vi.fn(),
}));
vi.mock("../../src/validate/index.js", async (original) => ({ ...(await original<object>()), validateSuite }));
vi.mock("../../src/codegen/index.js", async (original) => ({ ...(await original<object>()), automateCases }));
vi.mock("../../src/agent/diff-repair.js", async (original) => ({ ...(await original<object>()), diagnoseFailures }));
vi.mock("../../src/browser/preflight.js", async (original) => ({ ...(await original<object>()), ensureBrowsersInstalled: () => undefined }));

const { runAutomate } = await import("../../src/agent/index.js");

const config = loadConfig({ LLM_PROFILE: "openrouter", OPENROUTER_API_KEY: "test-key" }); // MAX_REPAIR default 2
const SPEC = (sel: string): string => `import { test } from '@playwright/test';\ntest('Login', async ({ page }) => {\n  await page.click('${sel}');\n});\n`;
const red = (error: string) => ({ results: [{ test: "Login", status: "failed", error }], greenRatio: 0, flakyCount: 0 });
const green = { results: [{ test: "Login", status: "passed" }], greenRatio: 1, flakyCount: 0 };
const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" }).trim();

let root: string;
let runDir: string;
let app: string;
let base: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "cairn-k2-"));
  // a run that delivered its spec earlier (runs/<id>/tests, no specs.json: the fallback location)
  runDir = join(root, "runs", "d1");
  await mkdir(join(runDir, "testcases"), { recursive: true });
  await mkdir(join(runDir, "tests"), { recursive: true });
  await writeFile(join(runDir, "report.json"), JSON.stringify({ runId: "d1", url: "http://app.test", mode: "design" }), "utf8");
  await writeFile(join(runDir, "testcases", "ATC-1.md"), "---\nid: ATC-1\ntitle: Login\nexecution: auto\n---\n## Steps\n1. Click log in\n", "utf8");
  await writeFile(join(runDir, "tests", "login.spec.ts"), SPEC("#login"), "utf8");
  // the app under test, where the button was renamed between base and HEAD
  app = join(root, "app");
  await mkdir(app);
  git(app, "init", "-q");
  await writeFile(join(app, "login.html"), '<button id="login">Log in</button>\n', "utf8");
  git(app, "add", ".");
  git(app, "commit", "-qm", "base");
  base = git(app, "rev-parse", "HEAD");
  await writeFile(join(app, "login.html"), '<button id="sign-in">Log in</button>\n', "utf8");
  git(app, "commit", "-qam", "rename");
  for (const m of [validateSuite, automateCases, diagnoseFailures]) m.mockReset();
});
afterEach(async () => rm(root, { recursive: true, force: true }));

const run = (extra: { diffRange?: string; appRepo?: string; applyRepair?: boolean } = {}, progress: string[] = []) =>
  runAutomate({ runDir, config, validate: true, diffRange: base, appRepo: app, ...extra, onProgress: (e) => progress.push(e) });

describe("automate --diff (K2): a red delivered spec is diagnosed against the app's git diff", () => {
  it("drift: the repair keeps the intent, its diff lands in the run, the user's spec is untouched, the replay is green", async () => {
    validateSuite.mockResolvedValueOnce(red("locator('#login') not found")).mockResolvedValue(green);
    diagnoseFailures.mockResolvedValue([{ test: "Login", verdict: "drift", hunk: "login.html @@ -1 +1 @@", diagnosis: "#login renamed to #sign-in" }]);
    automateCases.mockResolvedValue({ files: [{ path: "login.spec.ts", content: SPEC("#sign-in") }] });

    const r = await run();

    expect(validateSuite.mock.calls.length).toBe(2); // the delivered spec, then the replay of the repair
    expect(diagnoseFailures).toHaveBeenCalledTimes(1);
    expect((diagnoseFailures.mock.calls[0]![1] as { diff: { hunks: { text: string }[] } }).diff.hunks[0]!.text).toContain('id="sign-in"');
    const hint = automateCases.mock.calls[0]![3] as string;
    expect(hint).toContain("#login renamed to #sign-in");
    expect(hint).toContain("login.html @@ -1 +1 @@");
    const diff = await readFile(join(runDir, "repair.diff"), "utf8");
    expect(diff).toContain("-  await page.click('#login');");
    expect(diff).toContain("+  await page.click('#sign-in');");
    expect(await readFile(join(runDir, "tests", "login.spec.ts"), "utf8")).toBe(SPEC("#login")); // not applied
    expect(r.diffRepair).toMatchObject({ applied: false, verdicts: [{ test: "Login", verdict: "drift" }] });
    expect(r.validation?.results).toEqual([{ test: "Login", status: "passed" }]);
    expect(JSON.parse(await readFile(join(runDir, "repair.json"), "utf8"))).toMatchObject({ range: `${base}..HEAD`, verdicts: r.diffRepair!.verdicts });
    expect(r.repairBudget).toEqual({ used: 2, max: 3 }); // 1 diagnosis + 1 repair attempt, of 1 + MAX_REPAIR 2
    // K3 (ADR-0028): "not found" alone is no Playwright signal and the stubbed diagnosis gave no cause
    expect(r.diffRepair?.causes).toEqual([
      {
        test: "Login",
        cause: "unknown",
        by: "none",
        evidence: { error: "locator('#login') not found", tried: ["diagnosis against the app diff: drift — #login renamed to #sign-in", "repair attempt 1: passed"] },
      },
    ]);
  });

  it("drift with --apply-repair writes the repaired spec where it was delivered", async () => {
    validateSuite.mockResolvedValueOnce(red("not found")).mockResolvedValue(green);
    diagnoseFailures.mockResolvedValue([{ test: "Login", verdict: "drift", diagnosis: "renamed" }]);
    automateCases.mockResolvedValue({ files: [{ path: "login.spec.ts", content: SPEC("#sign-in") }] });
    const r = await run({ applyRepair: true });
    expect(r.diffRepair?.applied).toBe(true);
    expect(await readFile(join(runDir, "tests", "login.spec.ts"), "utf8")).toBe(SPEC("#sign-in"));
  });

  it("intent change: test.fixme with a diagnosis naming the hunk, no repair call, nothing forced green", async () => {
    validateSuite.mockResolvedValue(red("expected 'Welcome', got 'Hello'"));
    diagnoseFailures.mockResolvedValue([
      { test: "Login", verdict: "intent-change", hunk: "login.html @@ -1 +1 @@", diagnosis: "the greeting the case expects was changed" },
    ]);
    const progress: string[] = [];
    const r = await run({}, progress);

    expect(automateCases).not.toHaveBeenCalled();
    expect(validateSuite).toHaveBeenCalledTimes(1);
    const diff = await readFile(join(runDir, "repair.diff"), "utf8");
    expect(diff).toContain("+// cairn: fixme (intent-change) — the greeting the case expects was changed [diff: login.html @@ -1 +1 @@]");
    expect(diff).toContain("+test.fixme('Login'");
    expect(await readFile(join(runDir, "tests", "login.spec.ts"), "utf8")).toBe(SPEC("#login"));
    expect(r.diffRepair?.verdicts).toEqual([expect.objectContaining({ verdict: "intent-change" })]);
    expect(r.validation?.results).toEqual([]); // the fixme test is not counted as a failure nor as a pass
    expect(r.repairBudget).toEqual({ used: 1, max: 3 });
    expect(progress.join("\n")).toContain("test.fixme");
  });

  it("no git repo: says so and falls back to today's repair, no crash, no diagnosis", async () => {
    const plain = join(root, "plain");
    await mkdir(plain);
    validateSuite.mockResolvedValueOnce(red("not found")).mockResolvedValueOnce(red("Error: token=abc123 refused\nmore")).mockResolvedValue(green);
    automateCases.mockResolvedValue({ files: [{ path: "login.spec.ts", content: SPEC("#sign-in") }] });
    const progress: string[] = [];
    const r = await run({ appRepo: plain }, progress);
    // #386: each attempt's outcome for the test, masked, in the file
    expect(JSON.parse(await readFile(join(runDir, "repair.json"), "utf8")).causes[0].evidence.tried).toEqual([
      expect.stringMatching(/^not diagnosed: .*git/i),
      "repair attempt 1: failed: Error: token=[REDACTED] refused more",
    ]);
    expect(progress.join("\n")).toMatch(/no app diff: .*git.*repairing as before/i);
    expect(diagnoseFailures).not.toHaveBeenCalled();
    expect(automateCases).toHaveBeenCalledTimes(1); // today's repair still runs
    expect(r.diffRepair).toMatchObject({ verdicts: [], applied: false });
    expect(r.diffRepair?.noDiff).toMatch(/git/i);
    expect(r.repairBudget).toEqual({ used: 1, max: 2 }); // no diagnosis call in the budget
    expect(await readFile(join(runDir, "tests", "login.spec.ts"), "utf8")).toBe(SPEC("#login"));
  });

  it("an unknown base ref: says so and falls back the same way", async () => {
    validateSuite.mockResolvedValue(green);
    const progress: string[] = [];
    const r = await run({ diffRange: "no-such-ref" }, progress);
    expect(progress.join("\n")).toMatch(/no app diff: .*no-such-ref/);
    expect(r.diffRepair?.noDiff).toContain("no-such-ref");
    expect(automateCases).not.toHaveBeenCalled(); // already green: nothing to repair
  });

  it("--diff without --validate is refused before any call", async () => {
    await expect(runAutomate({ runDir, config, diffRange: base, onProgress: () => undefined })).rejects.toThrow(/--validate/);
    expect(automateCases).not.toHaveBeenCalled();
  });
});

describe("specs.json (K2): a later --diff finds the specs where automate delivered them", () => {
  it("automate records the delivery; --diff re-runs those files and, without the flag, leaves them as they were", async () => {
    await rm(join(runDir, "tests"), { recursive: true, force: true });
    automateCases.mockResolvedValue({ files: [{ path: "login.spec.ts", content: SPEC("#login") }] });
    await runAutomate({ runDir, config, onProgress: () => undefined });
    const specs = JSON.parse(await readFile(join(runDir, "specs.json"), "utf8")) as { dir: string; files: string[] };
    expect(specs).toEqual({ dir: "tests", files: ["login.spec.ts"] }); // relative: the run folder may move

    // the user moved the spec into their project and pointed the record there
    const project = join(root, "project", "e2e");
    await mkdir(project, { recursive: true });
    await writeFile(join(project, "login.spec.ts"), SPEC("#login"), "utf8");
    await writeFile(join(runDir, "specs.json"), JSON.stringify({ dir: project, files: ["login.spec.ts"] }), "utf8");
    automateCases.mockReset();
    validateSuite.mockResolvedValueOnce(red("not found")).mockResolvedValue(green);
    diagnoseFailures.mockResolvedValue([{ test: "Login", verdict: "drift", diagnosis: "renamed" }]);
    automateCases.mockResolvedValue({ files: [{ path: "login.spec.ts", content: SPEC("#sign-in") }] });
    const r = await run();
    expect(r.specFiles).toEqual([join(project, "login.spec.ts")]);
    expect(await readFile(join(project, "login.spec.ts"), "utf8")).toBe(SPEC("#login"));
    expect(await readFile(join(runDir, "repair.diff"), "utf8")).toContain("+  await page.click('#sign-in');");
  });
});

const TWO = (loginSel: string, total: string): string =>
  `import { test } from '@playwright/test';\ntest('Login', async ({ page }) => {\n  await page.click('${loginSel}');\n});\ntest('Total', async ({ page }) => {\n  expect(${total}).toBe(100);\n});\n`;
const two = (login: "passed" | "failed", total: "passed" | "failed") => ({
  results: [
    { test: "Login", status: login, ...(login === "failed" ? { error: "not found" } : {}) },
    { test: "Total", status: total, ...(total === "failed" ? { error: "expected 100, got 90" } : {}) },
  ],
  greenRatio: [login, total].filter((x) => x === "passed").length / 2,
  flakyCount: 0,
});

describe("automate --diff (K2): what the review asked to pin", () => {
  const verdictsBoth = [
    { test: "Login", verdict: "drift", diagnosis: "#login renamed" },
    { test: "Total", verdict: "intent-change", hunk: "cart.ts @@ -1 +1 @@", diagnosis: "a 10% discount" },
  ];

  it("drift and intent change in one file: the regenerated file is not kept, so the intent test is never rewritten green", async () => {
    await writeFile(join(runDir, "tests", "login.spec.ts"), TWO("#login", "total"), "utf8");
    validateSuite.mockResolvedValueOnce(two("failed", "failed")).mockResolvedValue(two("passed", "passed"));
    diagnoseFailures.mockResolvedValue(verdictsBoth);
    // the regenerator "fixes" both — Total now asserts the new behaviour
    automateCases.mockResolvedValue({ files: [{ path: "login.spec.ts", content: TWO("#sign-in", "total / 0.9") }] });
    const r = await run();
    const diff = await readFile(join(runDir, "repair.diff"), "utf8");
    expect(diff).not.toContain("total / 0.9");
    expect(diff).not.toContain("#sign-in");
    expect(diff).toContain("+test.fixme('Total'");
    expect(r.diffRepair?.notKept).toEqual(["Login"]);
  });

  it("a healed test whose repaired file was not kept says nothing about its re-run", async () => {
    const LABEL = (l: string, total: string): string => TWO("#x", total).replace("page.click('#x')", `page.getByLabel('${l}', { exact: true }).click()`);
    await writeFile(join(runDir, "tests", "login.spec.ts"), LABEL("Email", "total"), "utf8");
    const first = two("failed", "failed");
    Object.assign(first.results[0]!, { error: "  - waiting for getByLabel('Email', { exact: true })", pageSnapshot: '- textbox "E-mail" [ref=e1]' });
    validateSuite.mockResolvedValueOnce(first).mockResolvedValue(two("passed", "passed"));
    diagnoseFailures.mockResolvedValue(verdictsBoth);
    automateCases.mockResolvedValue({ files: [{ path: "login.spec.ts", content: LABEL("E-mail", "total") }] });
    const r = await run();
    expect(r.diffRepair?.notKept).toEqual(["Login"]);
    const { healed } = JSON.parse(await readFile(join(runDir, "receipt.json"), "utf8")) as { healed: object[] };
    expect(healed).toHaveLength(1);
    expect(healed[0]).not.toHaveProperty("rerunPassed");
  });

  it("a diagnosis call that failed leaves the cost unknown in receipt.json, not 0", async () => {
    validateSuite.mockResolvedValue(red("not found"));
    // the call is charged by the run's own invoke, then refused; nothing leaves the machine
    const fetchStub = vi.fn(async () => new Response("{}", { status: 401 }));
    vi.stubGlobal("fetch", fetchStub);
    diagnoseFailures.mockImplementation(async (_f: unknown, _c: unknown, invoke: (s: unknown, m: unknown[]) => Promise<unknown>) => invoke({}, []));
    automateCases.mockResolvedValue({ files: [{ path: "login.spec.ts", content: SPEC("#login") }] });
    const r = await run().finally(() => vi.unstubAllGlobals());
    expect(r.budget.used).toBe(1);
    expect(JSON.parse(await readFile(join(runDir, "receipt.json"), "utf8")).cost).toEqual({ perRole: [], totalTokens: 0, totalCostUsd: null });
  });

  it("drift and intent change in different files: the drift repair is kept, the intent file keeps its delivered text", async () => {
    await writeFile(join(runDir, "tests", "login.spec.ts"), SPEC("#login"), "utf8");
    const total = "import { test } from '@playwright/test';\ntest('Total', async () => {\n  expect(total).toBe(100);\n});\n";
    await writeFile(join(runDir, "tests", "total.spec.ts"), total, "utf8");
    validateSuite.mockResolvedValueOnce(two("failed", "failed")).mockResolvedValue(two("passed", "passed"));
    diagnoseFailures.mockResolvedValue(verdictsBoth);
    automateCases.mockResolvedValue({
      files: [
        { path: "login.spec.ts", content: SPEC("#sign-in") },
        { path: "total.spec.ts", content: total.replace("toBe(100)", "toBe(90)") },
      ],
    });
    const r = await run({ applyRepair: true });
    expect(r.diffRepair?.notKept).toEqual([]);
    expect(await readFile(join(runDir, "tests", "login.spec.ts"), "utf8")).toBe(SPEC("#sign-in"));
    const t = await readFile(join(runDir, "tests", "total.spec.ts"), "utf8");
    expect(t).toContain("toBe(100)");
    expect(t).toContain("test.fixme('Total'");
  });

  it("a repair that throws midway leaves the delivered spec in runs/<id>/tests as it was", async () => {
    validateSuite.mockResolvedValue(red("not found"));
    diagnoseFailures.mockResolvedValue([{ test: "Login", verdict: "drift", diagnosis: "renamed" }]);
    automateCases.mockImplementation(async () => {
      throw new Error("provider down");
    });
    await expect(run()).rejects.toThrow("provider down");
    expect(await readFile(join(runDir, "tests", "login.spec.ts"), "utf8")).toBe(SPEC("#login"));
  });

  it("a test the delivered code already holds as test.fixme is neither diagnosed nor repaired", async () => {
    await writeFile(join(runDir, "tests", "login.spec.ts"), SPEC("#login").replace("test('Login'", "test.fixme('Login'"), "utf8");
    validateSuite.mockResolvedValue(red("skipped"));
    const r = await run();
    expect(diagnoseFailures).not.toHaveBeenCalled();
    expect(automateCases).not.toHaveBeenCalled();
    expect(r.validation?.results).toEqual([]);
  });

  it("a diagnosis call that fails: said in the progress, the red test goes to today's repair", async () => {
    validateSuite.mockResolvedValueOnce(red("not found")).mockResolvedValue(green);
    diagnoseFailures.mockRejectedValue(new Error("rate limited"));
    automateCases.mockResolvedValue({ files: [{ path: "login.spec.ts", content: SPEC("#sign-in") }] });
    const progress: string[] = [];
    const r = await run({}, progress);
    expect(progress.join("\n")).toContain("the diff diagnosis failed (rate limited); repairing as before");
    expect(automateCases).toHaveBeenCalledTimes(1);
    expect(r.repairBudget).toEqual({ used: 2, max: 3 });
  });

  it("--diff on an API run is refused", async () => {
    await writeFile(join(runDir, "report.json"), JSON.stringify({ runId: "d1", url: "http://app.test", mode: "api" }), "utf8");
    await expect(run()).rejects.toThrow(/API run/);
  });

  it("--apply-repair writes into a project folder named by specs.json; the run keeps no validation copy", async () => {
    const project = join(root, "project");
    await mkdir(project);
    await writeFile(join(project, "login.spec.ts"), SPEC("#login"), "utf8");
    await writeFile(join(runDir, "specs.json"), JSON.stringify({ dir: project, files: ["login.spec.ts"] }), "utf8");
    validateSuite.mockResolvedValueOnce(red("not found")).mockResolvedValue(green);
    diagnoseFailures.mockResolvedValue([{ test: "Login", verdict: "drift", diagnosis: "renamed" }]);
    automateCases.mockResolvedValue({ files: [{ path: "login.spec.ts", content: SPEC("#sign-in") }] });
    const r = await run({ applyRepair: true });
    expect(await readFile(join(project, "login.spec.ts"), "utf8")).toBe(SPEC("#sign-in"));
    expect(r.projectTestDir).toBe(project);
    await expect(readFile(join(runDir, "tests", "login.spec.ts"), "utf8")).rejects.toThrow();
  });
});

describe("automate --diff (K2): after an interrupted run", () => {
  it("the backup a killed run left is put back before the delivered specs are read", async () => {
    await writeFile(join(runDir, "tests", "login.spec.ts"), SPEC("#half-repaired"), "utf8");
    await mkdir(join(runDir, "repair-delivered.tmp"));
    await writeFile(join(runDir, "repair-delivered.tmp", "login.spec.ts"), SPEC("#login"), "utf8");
    validateSuite.mockResolvedValue(green);
    const progress: string[] = [];
    await run({}, progress);
    expect(progress.join("\n")).toContain("interrupted --diff run");
    expect(await readFile(join(runDir, "tests", "login.spec.ts"), "utf8")).toBe(SPEC("#login"));
    await expect(readFile(join(runDir, "repair-delivered.tmp", "login.spec.ts"), "utf8")).rejects.toThrow();
  });

  it("a drift repair that was not kept counts as failed in the report", async () => {
    await writeFile(join(runDir, "tests", "login.spec.ts"), TWO("#login", "total"), "utf8");
    validateSuite.mockResolvedValueOnce(two("failed", "failed")).mockResolvedValue(two("passed", "passed"));
    diagnoseFailures.mockResolvedValue([
      { test: "Login", verdict: "drift", diagnosis: "#login renamed" },
      { test: "Total", verdict: "intent-change", hunk: "cart.ts @@ -1 +1 @@", diagnosis: "a 10% discount" },
    ]);
    automateCases.mockResolvedValue({ files: [{ path: "login.spec.ts", content: TWO("#sign-in", "total / 0.9") }] });
    const r = await run();
    expect(r.validation?.results).toEqual([expect.objectContaining({ test: "Login", status: "failed" })]);
    expect(r.validation?.greenRatio).toBe(0);
  });
});
