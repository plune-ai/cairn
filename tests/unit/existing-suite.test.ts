import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ingestSuite, locatorCalls, renamesIn, repairExistingSuite } from "../../src/agent/existing-suite.js";
import { executionReceipt, strictExitCode } from "../../src/validate/receipt.js";
import type { RawTestResult } from "../../src/validate/runner.js";

// H-05 (ADR-0027). The fixture is a user's own two-spec suite; the app renamed «Sign in» to «Log in» (drift) and
// changed the total (an intended change). No model and no browser: the diagnosis and the Playwright run are stubbed,
// only `playwright test --list` really runs (it lists, it opens no browser).

const FIXTURE = resolve("tests/fixtures/existing-suite");
const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" }).trim();
const APP = (button: string, total: string): string =>
  `<label>Email <input name="email"></label>\n<button>${button}</button>\n<p id="total">${total}</p>\n`;

let tmp: string;
let suiteDir: string;
let runDir: string;
let app: string;
let base: string;
beforeAll(async () => {
  tmp = await mkdtemp(join(tmpdir(), "cairn-h05-"));
  // the suite is copied inside the repo, so its imports of @playwright/test resolve as in a user's project
  await mkdir(resolve("runs"), { recursive: true });
  suiteDir = await mkdtemp(join(resolve("runs"), "h05-suite-"));
  await cp(FIXTURE, suiteDir, { recursive: true });
  runDir = join(tmp, "run");
  await mkdir(runDir);
  app = join(tmp, "app");
  await mkdir(app);
  git(app, "init", "-q");
  await writeFile(join(app, "index.html"), APP("Sign in", "Total: 10"), "utf8");
  git(app, "add", ".");
  git(app, "commit", "-qm", "base");
  base = git(app, "rev-parse", "HEAD");
  await writeFile(join(app, "index.html"), APP("Log in", "Total: 12"), "utf8");
  git(app, "commit", "-qam", "rename the button, change the total");
}, 60_000);
afterAll(async () => {
  await rm(tmp, { recursive: true, force: true });
  await rm(suiteDir, { recursive: true, force: true });
});

describe("ingestSuite (H-05)", () => {
  it("lists the user's tests through their config and reads each test's steps and locators", async () => {
    const s = await ingestSuite({ dir: join(FIXTURE, "tests"), outputDir: join(tmp, "out") });
    expect(s.config).toBe(join(FIXTURE, "playwright.config.ts"));
    expect({ ...s, config: "<config>", dir: "<dir>" }).toMatchInlineSnapshot(`
      {
        "config": "<config>",
        "dir": "<dir>",
        "files": [
          {
            "path": "cart.spec.ts",
            "tests": [
              {
                "describe": [],
                "endLine": 6,
                "line": 3,
                "locators": [
                  {
                    "call": "locator("#total")",
                    "line": 5,
                  },
                ],
                "steps": [],
                "title": "shows the total",
              },
            ],
          },
          {
            "path": "login.spec.ts",
            "tests": [
              {
                "describe": [
                  "login",
                ],
                "endLine": 14,
                "line": 4,
                "locators": [
                  {
                    "call": "getByLabel("Email")",
                    "line": 9,
                  },
                  {
                    "call": "getByRole("button", { name: "Sign in" })",
                    "line": 10,
                  },
                  {
                    "call": "getByText("Welcome")",
                    "line": 12,
                  },
                ],
                "steps": [
                  "open the page",
                  "submit the form",
                ],
                "title": "signs in",
              },
            ],
          },
        ],
        "schemaVersion": 1,
      }
    `);
  }, 60_000);

  it("names the missing config instead of guessing", async () => {
    await expect(ingestSuite({ dir: tmpdir(), outputDir: join(tmp, "out") })).rejects.toThrow(/No playwright\.config/);
  });
});

describe("renamesIn / locatorCalls", () => {
  it("pairs removed and added lines and keeps the texts that differ", () => {
    expect(renamesIn('@@ -1,2 +1,2 @@\n-<button id="login">Sign in</button>\n+<button id="sign-in">Log in</button>\n')).toEqual([
      { from: "login", to: "sign-in" },
      { from: "Sign in", to: "Log in" },
    ]);
    expect(renamesIn("@@ -1 +1 @@\n-  return sum;\n+  return sum * 0.9;\n")).toEqual([]);
  });
  it("reads each call to its closing parenthesis, quotes included", () => {
    expect(locatorCalls(`await page.getByRole('button', { name: 'a (b)' }).locator("x").click();`)).toEqual([
      "getByRole('button', { name: 'a (b)' })",
      'locator("x")',
    ]);
  });
});

describe("repairExistingSuite (H-05 + K2)", () => {
  const ERR = {
    "signs in": `Error: locator.click: Timeout\nCall log:\n  - waiting for getByRole('button', { name: 'Sign in' })`,
    "shows the total": `Error: expect(locator).toHaveText(expected) failed\nExpected: "Total: 10"\nReceived: "Total: 12"`,
  };
  const red = async (): Promise<RawTestResult[]> => Object.entries(ERR).map(([title, error]) => ({ title, status: "failed" as const, error }));
  const verdicts = {
    verdicts: [
      { test: "signs in", verdict: "drift", hunk: 1, diagnosis: "the button was renamed from Sign in to Log in" },
      { test: "shows the total", verdict: "intent-change", hunk: 1, diagnosis: "the total the test expects changed from 10 to 12" },
    ],
  };
  const setup = async (): Promise<void> => {
    await rm(runDir, { recursive: true, force: true });
    await mkdir(runDir);
    await rm(join(suiteDir, "tests"), { recursive: true, force: true });
    await cp(join(FIXTURE, "tests"), join(suiteDir, "tests"), { recursive: true });
    const s = await ingestSuite({ dir: join(suiteDir, "tests"), outputDir: join(runDir, "test-results") });
    await writeFile(join(runDir, "suite.json"), JSON.stringify(s), "utf8");
  };
  const files = async (): Promise<string[]> => Promise.all(["login.spec.ts", "cart.spec.ts"].map((f) => readFile(join(suiteDir, "tests", f), "utf8")));

  it("drift → a locator rename, intended change → test.fixme; the user's files stay as they were", async () => {
    await setup();
    const before = await files();
    const prompts: string[] = [];
    const invoke = (async (_s: unknown, m: { content: string }[]) => {
      prompts.push(m[0]!.content);
      return verdicts;
    }) as never;

    const r = await repairExistingSuite({ runDir, diffRange: base, appRepo: app, invoke, run: red });

    expect(prompts[0]).toContain("+<button>Log in</button>");
    expect(r.report.verdicts.map((v) => [v.test, v.verdict])).toEqual([["signs in", "drift"], ["shows the total", "intent-change"]]);
    expect(r.report.renames).toEqual([{ test: "signs in", file: "login.spec.ts", line: 10, from: "Sign in", to: "Log in" }]);
    expect(r.report.applied).toBe(false);
    const diff = await readFile(join(runDir, "repair.diff"), "utf8");
    expect(diff).toContain(`+      await page.getByRole("button", { name: "Log in" }).click();`);
    expect(diff).toContain(`+// cairn: fixme (intent-change) — the total the test expects changed from 10 to 12 [diff: index.html @@`);
    expect(diff).toContain(`+test.fixme("shows the total"`);
    expect(diff).not.toContain(`+  await expect(page.locator("#total")).toHaveText("Total: 12")`); // the assertion is the user's
    expect(await files()).toEqual(before);
    expect(r.validation.results.map((x) => x.test)).toEqual(["signs in"]); // the fixme'd test is neither red nor green
    expect(r.repairBudget).toEqual({ used: 1, max: 1 });
  }, 60_000);

  it("--apply-repair writes the proposal and re-runs the renamed file only", async () => {
    await setup();
    const runs: string[][] = [];
    const run = async (f: string[]): Promise<RawTestResult[]> => {
      runs.push(f);
      return runs.length === 1 ? red() : [{ title: "signs in", status: "passed" }];
    };
    const r = await repairExistingSuite({ runDir, diffRange: base, appRepo: app, applyRepair: true, invoke: (async () => verdicts) as never, run });

    expect(runs).toEqual([["cart.spec.ts", "login.spec.ts"], ["login.spec.ts"]]);
    expect(r.report).toMatchObject({ applied: true, replayed: true });
    expect(JSON.parse(await readFile(join(runDir, "repair.json"), "utf8")).renames).toEqual([
      { test: "signs in", file: "login.spec.ts", line: 10, from: "Sign in", to: "Log in", rerunPassed: true },
    ]);
    const [login, cart] = await files();
    expect(login).toContain(`getByRole("button", { name: "Log in" })`);
    expect(cart).toContain(`test.fixme("shows the total"`);
    expect(cart).toContain(`toHaveText("Total: 10")`);
    expect(r.validation.results).toEqual([{ test: "signs in", status: "passed" }]);
  }, 60_000);

  it("--apply-repair: a renamed test red again says false; one the re-run has no result for says nothing", async () => {
    for (const [again, expected] of [
      [[{ title: "signs in", status: "failed", error: "Error: still red" }], { rerunPassed: false }],
      [[{ title: "signs in", status: "skipped" }], {}],
      [[{ title: "signs in", status: "interrupted" }], {}],
      [[], {}],
    ] as [RawTestResult[], object][]) {
      await setup();
      let n = 0;
      const run = async (): Promise<RawTestResult[]> => (n++ === 0 ? red() : again);
      const r = await repairExistingSuite({ runDir, diffRange: base, appRepo: app, applyRepair: true, invoke: (async () => verdicts) as never, run });
      expect(r.report.replayed).toBe(true);
      expect(r.report.renames).toEqual([{ test: "signs in", file: "login.spec.ts", line: 10, from: "Sign in", to: "Log in", ...expected }]);
    }
  }, 120_000);

  it("K3: each red test carries its cause — the error's signal, else the diagnosis — in repair.json", async () => {
    await setup();
    const withCause = { verdicts: verdicts.verdicts.map((v) => ({ ...v, cause: "app-bug" })) };
    const r = await repairExistingSuite({ runDir, diffRange: base, appRepo: app, invoke: (async () => withCause) as never, run: red });
    expect(r.report.causes).toEqual([
      {
        test: "signs in",
        cause: "selector",
        by: "signal",
        signal: "locator matched nothing",
        evidence: {
          error: "Error: locator.click: Timeout",
          tried: ["diagnosis against the app diff: drift — the button was renamed from Sign in to Log in", 'rename proposed, login.spec.ts:10: "Sign in" → "Log in"'],
        },
      },
      {
        test: "shows the total",
        cause: "app-bug",
        by: "model",
        evidence: {
          error: "Error: expect(locator).toHaveText(expected) failed",
          tried: ["diagnosis against the app diff: intent-change — the total the test expects changed from 10 to 12", "test.fixme proposed"],
        },
      },
    ]);
    expect(JSON.parse(await readFile(join(runDir, "repair.json"), "utf8"))).toMatchObject({ causes: r.report.causes, budget: { used: 1, max: 1 }, quarantined: [] });
  }, 60_000);

  it("K3: ≥ 50 % of the suite red → one suite-level cause, no diagnosis and no repair", async () => {
    await setup();
    const before = await files();
    let calls = 0;
    const down = async (): Promise<RawTestResult[]> =>
      ["signs in", "shows the total", "c", "d"].map((title, i) => (i < 3 ? { title, status: "failed" as const, error: "page.goto: net::ERR_CONNECTION_REFUSED at http://localhost:3000/" } : { title, status: "passed" as const }));
    const progress: string[] = [];
    const r = await repairExistingSuite({ runDir, diffRange: base, appRepo: app, invoke: (async () => (calls++, verdicts)) as never, run: down, onProgress: (l) => progress.push(l) });
    expect(calls).toBe(0);
    expect(r.report.suiteFailure).toEqual({ failed: 3, total: 4, cause: "environment", reason: "3 of 4 tests failed (≥ 50 %): likely the app is down or the environment is broken — no per-test repair" });
    expect(r.report.verdicts).toEqual([]);
    expect(r.repairBudget).toEqual({ used: 0, max: 1 });
    expect(await readFile(join(runDir, "repair.diff"), "utf8")).toBe("");
    expect(await files()).toEqual(before);
    expect(progress).toContain("repair — short-circuit: 3 of 4 tests failed (≥ 50 %): likely the app is down or the environment is broken — no per-test repair (cause: environment)");
  }, 60_000);

  it("K4: the same fixme diagnosis N runs in a row → quarantined: no call, still fixme'd, listed; --clear-quarantine retries", async () => {
    await setup();
    const asked: string[][] = [];
    const invoke = (async (_s: unknown, m: { content: string }[]) => {
      asked.push(["signs in", "shows the total"].filter((t) => m[0]!.content.includes(`### ${t}\n`)));
      return verdicts;
    }) as never;
    const go = (clear = false) => repairExistingSuite({ runDir, diffRange: base, appRepo: app, invoke, run: red, quarantineAfter: 2, clearQuarantine: clear });
    await go();
    const second = await go();
    expect(second.report.quarantined).toEqual([]); // quarantined after this run, so the run itself was diagnosed
    expect(JSON.parse(await readFile(join(runDir, "quarantine.json"), "utf8")).tests["shows the total"]).toMatchObject({ streak: 2, quarantined: true });
    const third = await go();
    expect(asked).toEqual([["signs in", "shows the total"], ["signs in", "shows the total"], ["signs in"]]);
    expect(third.report.quarantined).toEqual(["shows the total"]);
    expect(third.repairBudget).toEqual({ used: 1, max: 1, quarantined: 1 });
    expect(await readFile(join(runDir, "repair.diff"), "utf8")).toContain(`+test.fixme("shows the total"`);
    await go(true);
    expect(asked.at(-1)).toEqual(["signs in", "shows the total"]);
  }, 90_000);

  it("a test the user skips is not green for the receipt; one that ran in another project is", async () => {
    await setup();
    const r = await repairExistingSuite({
      runDir,
      diffRange: base,
      appRepo: tmp,
      invoke: (async () => verdicts) as never,
      run: async () => [
        { title: "signs in", status: "passed" },
        { title: "shows the total", status: "skipped" },
        { title: "signs in", status: "skipped" },
      ],
    });
    expect(r.validation.results.map((t) => [t.test, t.status])).toEqual([["signs in", "passed"]]);
    expect(executionReceipt(r.validation)).toMatchObject({ verdict: "incomplete", planned: 2, passed: 1, failed: 0, incomplete: 1 });
    expect(strictExitCode(r.validation)).toBe(5);
  }, 60_000);

  it("without an app diff the red tests are reported and nothing is proposed", async () => {
    await setup();
    const before = await files();
    const run = async (): Promise<RawTestResult[]> => [
      { title: "signs in", status: "failed", error: "Error: no welcome for password=Qwerty123!", steps: { lastPassed: "open the page", failed: ["submit the form"] } },
      { title: "shows the total", status: "failed", error: ERR["shows the total"] },
    ];
    const r = await repairExistingSuite({ runDir, diffRange: base, appRepo: tmp, invoke: (async () => verdicts) as never, run });
    expect(r.report.noDiff).toBeTruthy();
    // #386: an unknown cause says how far the test got and why nothing was tried, with secrets masked
    expect(JSON.parse(await readFile(join(runDir, "repair.json"), "utf8")).causes[0]).toEqual({
      test: "signs in",
      cause: "unknown",
      by: "none",
      evidence: { lastPassedStep: "open the page", failedStep: "submit the form", error: "Error: no welcome for password=[REDACTED]", tried: [expect.stringMatching(/^not diagnosed: git diff /)] },
    });
    expect(r.validation.results.every((t) => t.steps === undefined)).toBe(true); // the steps are for repair.json alone
    expect(r.report.verdicts).toEqual([]);
    expect(await readFile(join(runDir, "repair.diff"), "utf8")).toBe("");
    expect(await files()).toEqual(before);
  }, 60_000);
});
