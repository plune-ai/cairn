import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../../src/config/index.js";
import { prepareCaseRun } from "../../src/case/index.js";

// No model is called: codegen and the Playwright run are stubbed (ADR-0024 tests spend nothing).
const { validateSuite, automateCases } = vi.hoisted(() => ({ validateSuite: vi.fn(), automateCases: vi.fn() }));
vi.mock("../../src/validate/index.js", async (original) => ({ ...(await original<object>()), validateSuite }));
vi.mock("../../src/codegen/index.js", async (original) => ({ ...(await original<object>()), automateCases }));
vi.mock("../../src/browser/preflight.js", async (original) => ({ ...(await original<object>()), ensureBrowsersInstalled: () => undefined }));

const { runAutomate } = await import("../../src/agent/index.js");

const config = loadConfig({ LLM_PROFILE: "openrouter", OPENROUTER_API_KEY: "test-key" });
const CASE = `---
id: LOGIN-1
title: Sign in
url: http://app.test/login
---
## Steps
1. Open the login page
2. Sign in as the demo user
`;
const spec = (steps: string[], imp = ""): string =>
  `${imp}import { test } from '@playwright/test';\ntest('Sign in', async ({ page }) => {\n${steps.map((s) => `  await test.step('${s}', async () => {});`).join("\n")}\n});\n`;

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "cairn-automate-case-"));
  await writeFile(join(root, "login.md"), CASE, "utf8");
  automateCases.mockReset();
  validateSuite.mockReset();
});
afterEach(async () => rm(root, { recursive: true, force: true }));

describe("runAutomate with a browser recording (Plune recording context)", () => {
  const recording = JSON.stringify({
    schemaVersion: 1,
    steps: [
      { action: "Open the login page", page: { route: "/login" } },
      { action: "Sign in as the demo user", page: { route: "/login" }, locator: { role: "button", name: "Sign in" } },
    ],
  });
  const one = async () => {
    automateCases.mockResolvedValue({ files: [{ path: "sign-in.spec.ts", content: spec(["Open the login page", "Sign in as the demo user"]) }] });
    return prepareCaseRun({ caseFile: join(root, "login.md"), runsBaseDir: join(root, "runs") });
  };

  it("reads recording.json from the run folder into the codegen context", async () => {
    const { runDir, caseRun } = await one();
    await writeFile(join(runDir, "recording.json"), recording, "utf8");
    const seen: string[] = [];
    await runAutomate({ runDir, caseRun, config, onProgress: (e) => seen.push(e) });
    const ctx = automateCases.mock.calls[0]![1] as { caseSection: string };
    expect(ctx.caseSection).toContain("1. Open the login page\n2. Sign in as the demo user");
    expect(ctx.caseSection).toContain('2. Sign in as the demo user — page /login · element: role button named "Sign in"');
    expect(seen).toContain("automate — recording: 2 recorded step(s)");
  });

  it("without a recording the codegen context is what it was", async () => {
    const { runDir, caseRun } = await one();
    await runAutomate({ runDir, caseRun, config, onProgress: () => undefined });
    expect((automateCases.mock.calls[0]![1] as { caseSection: string }).caseSection).not.toContain("RECORDED CONTEXT");
  });

  it("a recording that does not read is left out with a warning, and the case is still automated", async () => {
    const { runDir, caseRun } = await one();
    await writeFile(join(runDir, "recording.json"), JSON.stringify({ schemaVersion: 1, steps: [{ action: "x", rect: {} }] }), "utf8");
    const seen: string[] = [];
    await runAutomate({ runDir, caseRun, config, onProgress: (e) => seen.push(e) });
    expect((automateCases.mock.calls[0]![1] as { caseSection: string }).caseSection).not.toContain("RECORDED CONTEXT");
    expect(seen.some((s) => s.startsWith("⚠ recording left out"))).toBe(true);
  });
});

describe("runAutomate on a human case (ADR-0024)", () => {
  it("project memory: the repo's plune/memory/rules.md reaches the codegen context, and one line says how many rules", async () => {
    const repo = join(root, "repo");
    await mkdir(join(repo, "plune", "memory"), { recursive: true });
    await writeFile(join(repo, "plune", "memory", "rules.md"), "# Project memory\n\n## r1\n\n> Use the seeded demo user.\n\nSource: answer `q`. Accepted by `u` on 2026-12-01.\n", "utf8");
    automateCases.mockResolvedValue({ files: [{ path: "sign-in.spec.ts", content: spec(["Open the login page", "Sign in as the demo user"]) }] });
    const { runDir, caseRun } = await prepareCaseRun({ caseFile: join(root, "login.md"), repoDir: repo, runsBaseDir: join(root, "runs") });
    const seen: string[] = [];
    await runAutomate({ runDir, caseRun, config, onProgress: (e) => seen.push(e) });
    expect((automateCases.mock.calls[0]![1] as { memory?: string }).memory).toContain("- Use the seeded demo user.");
    expect(seen).toContain("automate — project memory: 1 rule(s) from plune/memory/rules.md");
  });

  it("project memory: no rules.md in the repo → nothing added to the context, the line says so", async () => {
    const repo = join(root, "empty-repo");
    await mkdir(repo, { recursive: true });
    automateCases.mockResolvedValue({ files: [{ path: "sign-in.spec.ts", content: spec(["Open the login page", "Sign in as the demo user"]) }] });
    const { runDir, caseRun } = await prepareCaseRun({ caseFile: join(root, "login.md"), repoDir: repo, runsBaseDir: join(root, "runs") });
    const seen: string[] = [];
    await runAutomate({ runDir, caseRun, config, onProgress: (e) => seen.push(e) });
    expect((automateCases.mock.calls[0]![1] as { memory?: string }).memory).toBeUndefined();
    expect(seen).toContain("automate — project memory: no plune/memory/rules.md");
  });

  it("one generation: case section in the prompt, K6 header, step map in the result and step-map.json, budget reported", async () => {
    automateCases.mockResolvedValue({ files: [{ path: "sign-in.spec.ts", content: spec(["Open the login page"]) }] });
    const { runDir, caseRun } = await prepareCaseRun({ caseFile: join(root, "login.md"), runsBaseDir: join(root, "runs") });
    const r = await runAutomate({ runDir, caseRun, config, onProgress: () => undefined });

    const ctx = automateCases.mock.calls[0]![1] as { caseSection: string; baseUrl: string };
    expect(ctx.baseUrl).toBe("http://app.test/login");
    expect(ctx.caseSection).toContain("1. Open the login page\n2. Sign in as the demo user");
    expect(r.stepMap).toEqual([
      { index: 1, step: "Open the login page", file: "sign-in.spec.ts", testStep: "Open the login page" },
      { index: 2, step: "Sign in as the demo user" },
    ]);
    expect(JSON.parse(await readFile(join(runDir, "step-map.json"), "utf8"))).toEqual(r.stepMap);
    expect(await readFile(r.specFiles[0]!, "utf8")).toMatch(/^\/\/ spec: \S*login\.md\n/); // relative to the cwd without --repo
    expect(r.budget).toEqual({ used: 0, max: 80 }); // the stub spends no call; the guardrail is still reported
  });

  it("--validate: a spec that would pass without a case step is repaired before it runs", async () => {
    automateCases
      .mockResolvedValueOnce({ files: [{ path: "sign-in.spec.ts", content: spec(["Open the login page"]) }] })
      .mockResolvedValueOnce({ files: [{ path: "sign-in.spec.ts", content: spec(["Open the login page", "Sign in as the demo user"]) }] });
    validateSuite.mockResolvedValue({ results: [{ test: "Sign in", status: "passed" }], greenRatio: 1, flakyCount: 0 });
    const { runDir, caseRun } = await prepareCaseRun({ caseFile: join(root, "login.md"), runsBaseDir: join(root, "runs") });
    const r = await runAutomate({ runDir, caseRun, config, validate: true, onProgress: () => undefined });
    expect(automateCases).toHaveBeenCalledTimes(2);
    expect(automateCases.mock.calls[1]![3]).toContain("case-step-missing");
    expect(automateCases.mock.calls[1]![3]).toContain("Sign in as the demo user");
    expect(validateSuite).toHaveBeenCalledTimes(1); // the first suite never ran
    expect(r.stepMap?.every((e) => e.testStep)).toBe(true);
  });

  it("--validate: green after a repair that answered the other way and dropped the check: both are said (#408)", async () => {
    await writeFile(join(root, "login.md"), `${CASE}## Expected\n1. The dashboard opens\n2. The menu shows Sign out\n`, "utf8");
    const suiteWith = (...body: string[]) => ({
      files: [{ path: "sign-in.spec.ts", content: `import { test, expect } from '@playwright/test';\ntest('Sign in', async ({ page }) => {\n  await test.step('Open the login page', async () => {});\n  await test.step('Sign in as the demo user', async () => {\n${body.join("\n")}\n  });\n});\n` }],
    });
    const url = "await expect(page, 'The dashboard opens').toHaveURL('/home');";
    const menu = "await expect(page.getByRole('menuitem'), 'The menu shows Sign out').toHaveText('Sign out');";
    automateCases.mockResolvedValueOnce(suiteWith(url, menu)).mockResolvedValueOnce(suiteWith("await page.getByText('Cancel').click();", menu));
    validateSuite
      .mockResolvedValueOnce({ results: [{ test: "Sign in", status: "failed", error: "boom" }], greenRatio: 0, flakyCount: 0 })
      .mockResolvedValue({ results: [{ test: "Sign in", status: "passed" }], greenRatio: 1, flakyCount: 0 });
    const { runDir, caseRun } = await prepareCaseRun({ caseFile: join(root, "login.md"), runsBaseDir: join(root, "runs") });
    const r = await runAutomate({ runDir, caseRun, config, validate: true, onProgress: () => undefined });
    expect((automateCases.mock.calls[0]![1] as { caseSection: string }).caseSection).toContain("1. The dashboard opens\n2. The menu shows Sign out");
    expect(r.validation?.greenRatio).toBe(1);
    expect(r.unmatchedExpected).toEqual(["The dashboard opens"]);
    expect(r.droppedByRepair).toEqual([{ attempt: 1, matcher: "toHaveURL", before: 1, after: 0, gone: [url] }]);
    const assess = JSON.parse(await readFile(join(runDir, "assess.json"), "utf8")) as { criteria: { unmatched: string[] }[]; droppedByRepair: unknown };
    expect(assess.criteria[0]!.unmatched).toEqual(["The dashboard opens"]);
    expect(assess.droppedByRepair).toEqual(r.droppedByRepair);
  });

  it("--validate: receipt.json keeps the healed locator with its re-run and the run's cost, as returned", async () => {
    const body = (label: string) => ({
      files: [{ path: "sign-in.spec.ts", content: spec(["Open the login page", "Sign in as the demo user"]).replace("async () => {});\n});", `async () => {});\n  await page.getByLabel('${label}', { exact: true }).fill('x');\n});`) }],
    });
    automateCases.mockResolvedValueOnce(body("Email")).mockResolvedValueOnce(body("E-mail"));
    validateSuite
      .mockResolvedValueOnce({
        results: [{ test: "Sign in", status: "failed", error: "Error: locator.fill: Timeout\n  - waiting for getByLabel('Email', { exact: true })", pageSnapshot: '- textbox "E-mail" [ref=e1]' }],
        greenRatio: 0,
        flakyCount: 0,
      })
      .mockResolvedValue({ results: [{ test: "Sign in", status: "passed" }], greenRatio: 1, flakyCount: 0 });
    const { runDir, caseRun } = await prepareCaseRun({ caseFile: join(root, "login.md"), runsBaseDir: join(root, "runs") });
    const r = await runAutomate({ runDir, caseRun, config, validate: true, onProgress: () => undefined });
    const receipt = JSON.parse(await readFile(join(runDir, "receipt.json"), "utf8")) as Record<string, unknown>;
    expect(receipt.healed).toEqual([
      { test: "Sign in", from: "getByLabel('Email', { exact: true })", to: "getByLabel('E-mail', { exact: true })", confidence: 1, rerunPassed: true },
    ]);
    expect(receipt.healed).toEqual(r.healed);
    expect(receipt.cost).toEqual(r.cost);
    expect(receipt).toMatchObject({ schemaVersion: 1, verdict: "passed" });
  });

  it("--validate: repo page objects are listed, imported from testDir, validated from the run", async () => {
    const repo = join(root, "repo");
    await mkdir(join(repo, "e2e", "pages"), { recursive: true });
    await writeFile(join(repo, "playwright.config.ts"), "export default { testDir: './e2e/tests' };\n", "utf8");
    await writeFile(join(repo, "e2e", "pages", "login.page.ts"), "export class LoginPage {\n  async signIn() {}\n}\n", "utf8");
    const imp = "import { LoginPage } from '../pages/login.page';\n";
    automateCases
      .mockResolvedValueOnce({ files: [{ path: "sign-in.spec.ts", content: spec(["Open the login page", "Sign in as the demo user"], imp) }] })
      .mockResolvedValueOnce({ files: [{ path: "sign-in.spec.ts", content: spec(["Open the login page", "Sign in as the demo user"], imp) }] });
    const { runDir, caseRun } = await prepareCaseRun({ caseFile: join(root, "login.md"), repoDir: repo, runsBaseDir: join(root, "runs") });
    const seen: string[] = [];
    validateSuite
      .mockImplementationOnce(async (dir: string) => {
        seen.push(await readFile(join(dir, "tests", "sign-in.spec.ts"), "utf8"));
        return { results: [{ test: "Sign in", status: "failed", error: "boom" }], greenRatio: 0, flakyCount: 0 };
      })
      .mockResolvedValue({ results: [{ test: "Sign in", status: "passed" }], greenRatio: 1, flakyCount: 0 });

    const r = await runAutomate({ runDir, caseRun, config, validate: true, onProgress: () => undefined });

    const firstCtx = automateCases.mock.calls[0]![1] as { caseSection: string };
    expect(firstCtx.caseSection).toContain("../pages/login.page.ts — class LoginPage { signIn() }");
    expect(automateCases.mock.calls[1]![3]).toContain("boom");
    // validated in the run's tests/, so the repo import is re-pointed there …
    expect(seen[0]).toMatch(/from '(\.\.\/)+repo\/e2e\/pages\/login\.page'/);
    // … while the kept spec lands in the repo's testDir with the import as generated
    expect(r.projectTestDir).toBe(join(repo, "e2e", "tests"));
    expect(await readdir(join(repo, "e2e", "tests"))).toEqual(["sign-in.spec.ts"]);
    expect(await readFile(join(repo, "e2e", "tests", "sign-in.spec.ts"), "utf8")).toContain("from '../pages/login.page'");
    expect(r.stepMap?.every((e) => e.testStep)).toBe(true);
  });

  it("--repo . (the cwd): the page object in pages/ reaches the prompt, and the run says how many reusables it found (#360)", async () => {
    // The live run's shape: cwd = the repo, no playwright.config, runs/ inside it, a page object in pages/.
    await mkdir(join(root, "pages"), { recursive: true });
    await writeFile(
      join(root, "pages", "signup.page.ts"),
      'import type { Page } from "@playwright/test";\n\nexport class SignupPage {\n  constructor(private readonly page: Page) {}\n\n  async open() {\n    await this.page.goto("http://127.0.0.1:4173/");\n  }\n\n  async register(name: string, email: string) {\n    await this.page.getByLabel("Full name").fill(name);\n  }\n}\n',
      "utf8",
    );
    const imp = "import { SignupPage } from '../../../pages/signup.page';\n";
    automateCases.mockResolvedValue({ files: [{ path: "sign-in.spec.ts", content: spec(["Open the login page", "Sign in as the demo user"], imp) }] });
    const cwd = process.cwd();
    process.chdir(root);
    const progress: string[] = [];
    try {
      const { runDir, caseRun } = await prepareCaseRun({ caseFile: "login.md", repoDir: "." });
      const r = await runAutomate({ runDir, caseRun, config, onProgress: (s) => void progress.push(s) });
      const ctx = automateCases.mock.calls[0]![1] as { caseSection: string };
      expect(ctx.caseSection).toContain('../../../pages/signup.page.ts — class SignupPage (new SignupPage(page: Page)) { open() → page.goto("http://127.0.0.1:4173/") | register(name: string, email: string) → page.getByLabel("Full name").fill(name) }');
      expect(ctx.caseSection).toContain("This overrides \"self-contained\"");
      expect(progress.some((p) => p.includes("1 reusable file(s) in"))).toBe(true);
      expect(r.reusables).toEqual([{ file: "pages/signup.page.ts", used: true }]);
      // a spec that ignores the page object says so
      automateCases.mockResolvedValue({ files: [{ path: "sign-in.spec.ts", content: spec(["Open the login page", "Sign in as the demo user"]) }] });
      const again = await prepareCaseRun({ caseFile: "login.md", repoDir: "." });
      expect((await runAutomate({ runDir: again.runDir, caseRun: again.caseRun, config, onProgress: () => undefined })).reusables).toEqual([{ file: "pages/signup.page.ts", used: false }]);
    } finally {
      process.chdir(cwd);
    }
  });

  it("--repo: a page-object method that fills and submits reaches the prompt with what it does, and the rule says not to repeat it (#370)", async () => {
    await mkdir(join(root, "pages"), { recursive: true });
    await writeFile(
      join(root, "pages", "signup.page.ts"),
      `import type { Page } from "@playwright/test";

export class SignupPage {
  constructor(private readonly page: Page) {}

  async register(name: string, email: string) {
    await this.page.getByLabel("Full name").fill(name);
    await this.page.getByLabel("E-mail").fill(email);
    await this.page.getByRole("button", { name: "Sign up" }).click();
  }
}
`,
      "utf8",
    );
    automateCases.mockResolvedValue({ files: [{ path: "sign-in.spec.ts", content: spec(["Open the login page", "Sign in as the demo user"]) }] });
    const cwd = process.cwd();
    process.chdir(root);
    try {
      const { runDir, caseRun } = await prepareCaseRun({ caseFile: "login.md", repoDir: "." });
      await runAutomate({ runDir, caseRun, config, onProgress: () => undefined });
      const ctx = automateCases.mock.calls[0]![1] as { caseSection: string };
      expect(ctx.caseSection).toContain(
        'class SignupPage (new SignupPage(page: Page)) { register(name: string, email: string) → page.getByLabel("Full name").fill(name); page.getByLabel("E-mail").fill(email); page.getByRole("button", { name: "Sign up" }).click() }',
      );
      expect(ctx.caseSection).toContain("Never repeat in the spec an action a method you called already performed");
    } finally {
      process.chdir(cwd);
    }
  });

  it("a design run is unchanged: no case section, no step map", async () => {
    const runDir = join(root, "runs", "d1");
    await mkdir(join(runDir, "testcases"), { recursive: true });
    await writeFile(join(runDir, "report.json"), JSON.stringify({ runId: "d1", url: "http://app.test", mode: "design" }), "utf8");
    await writeFile(join(runDir, "testcases", "ATC-1.md"), "---\nid: ATC-1\ntitle: x\nexecution: auto\n---\n## Steps\n1. a\n", "utf8");
    automateCases.mockResolvedValue({ files: [{ path: "x.spec.ts", content: spec(["a"]) }] });
    const r = await runAutomate({ runDir, config, onProgress: () => undefined });
    expect((automateCases.mock.calls[0]![1] as { caseSection?: string }).caseSection).toBeUndefined();
    expect(r.stepMap).toBeUndefined();
    expect(await readFile(r.specFiles[0]!, "utf8")).not.toContain("// spec:");
  });
});
