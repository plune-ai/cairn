import { describe, it, expect } from "vitest";
import { parseHumanCase, testStepTitles, mapSteps, stepMapErrors, withSpecHeaders, caseCodegenSection, rebaseImports, prepareCaseRun } from "../../src/case/index.js";

const FREE = `---
id: LOGIN-1
title: "Sign in with valid credentials"
style: free
url: https://app.test/login
seed: tests/seed.spec.ts
---
# LOGIN-1: Sign in with valid credentials

## Preconditions

- A user exists

## Steps

1. Open the login page
2. Fill in the e-mail and password
- Press "Sign in"

## Expected Result

- The dashboard is shown
`;

const GHERKIN = `---
id: CART-2
style: gherkin
---
Feature: Cart

\`\`\`gherkin
Scenario: Add an item to the cart
  Given I am on the catalogue
  When I add "Socks" to the cart
  Then the cart shows 1 item
  And the total is 5 EUR
\`\`\`
`;

describe("parseHumanCase (ADR-0024)", () => {
  it("free style: numbered and bulleted steps, expected, preconditions, url, seed", () => {
    const c = parseHumanCase(FREE);
    expect(c).toMatchObject({
      id: "LOGIN-1",
      title: "Sign in with valid credentials",
      style: "free",
      url: "https://app.test/login",
      seed: "tests/seed.spec.ts",
      execution: "auto",
      preconditions: ["A user exists"],
      steps: ["Open the login page", "Fill in the e-mail and password", 'Press "Sign in"'],
      expected: ["The dashboard is shown"],
    });
    expect(c.stableId).toMatch(/^[0-9a-f]{12}$/);
  });

  it("gherkin style: every keyword line is a step; Then and its And/But are also expected; title from Scenario", () => {
    const c = parseHumanCase(GHERKIN);
    expect(c.style).toBe("gherkin");
    expect(c.title).toBe("Add an item to the cart");
    expect(c.steps).toEqual([
      "Given I am on the catalogue",
      'When I add "Socks" to the cart',
      "Then the cart shows 1 item",
      "And the total is 5 EUR",
    ]);
    expect(c.expected).toEqual(["Then the cart shows 1 item", "And the total is 5 EUR"]);
  });

  it("an expected result written as plain text counts, one per paragraph; a list still wins and `(none)` is none", () => {
    const of = (text: string) => parseHumanCase(`# Order\n\n## Steps\n1. Press "Pay"\n\n## Expected result\n${text}\n`).expected;
    expect(of('The status says\n"Order placed"\n\nA letter arrives')).toEqual(['The status says "Order placed"', "A letter arrives"]);
    expect(of("After it:\n- The status changes")).toEqual(["The status changes"]);
    expect(of("(none)")).toEqual([]);
  });

  it("Playwright test-agents plan labels (**Steps:** / **Expected Results:**)", () => {
    const c = parseHumanCase(`#### 1.1 Add Valid Todo\n\n**Steps:**\n1. Click the input\n2. Type "Buy milk"\n\n**Expected Results:**\n- The todo is listed\n`);
    expect(c.title).toBe("1.1 Add Valid Todo");
    expect(c.steps).toEqual(["Click the input", 'Type "Buy milk"']);
    expect(c.expected).toEqual(["The todo is listed"]);
    expect(c.style).toBe("free");
  });

  it("Background steps come first and are kept", () => {
    const c = parseHumanCase("Feature: f\n\nBackground:\n  Given I am signed in\n\nScenario: Click\n  When I click\n  Then ok\n");
    expect(c.steps).toEqual(["Given I am signed in", "When I click", "Then ok"]);
    expect(c.title).toBe("Click");
  });

  it("a gherkin body without style: is read as gherkin", () => {
    expect(parseHumanCase("Scenario: x\n  Given a\n  Then b\n").style).toBe("gherkin");
  });

  it("a case with no steps is refused before any model call", () => {
    expect(() => parseHumanCase("---\ntitle: empty\n---\n# empty\n")).toThrow(/no steps/i);
  });

  it("an unknown style is refused", () => {
    expect(() => parseHumanCase("---\nstyle: yaml\n---\n## Steps\n1. a\n")).toThrow(/style/i);
  });

  it("CRLF files parse the same", () => {
    expect(parseHumanCase(FREE.replace(/\n/g, "\r\n")).steps).toHaveLength(3);
  });

  it("a UTF-8 BOM does not hide the front matter", () => {
    expect(parseHumanCase(`﻿${FREE}`)).toMatchObject({ id: "LOGIN-1", url: "https://app.test/login" });
  });

  it("a free case whose precondition starts with Given keeps its listed steps", () => {
    const c = parseHumanCase("## Preconditions\n- Given the db is seeded\n\n## Steps\n1. Open it\n2. Click Go\n");
    expect(c.style).toBe("free");
    expect(c.steps).toEqual(["Open it", "Click Go"]);
  });

  it("indented sub-items are details of the step above, not steps", () => {
    const c = parseHumanCase("## Steps\n1. Fill the form\n   - email\n   - password\n2. Submit\n");
    expect(c.steps).toEqual(["Fill the form (email; password)", "Submit"]);
  });

  it("a manual case is refused: there is nothing to automate", () => {
    expect(() => parseHumanCase("---\nexecution: manual\n---\n## Steps\n1. a\n")).toThrow(/manual/i);
    expect(() => parseHumanCase("---\nid: MTC-3\n---\n## Steps\n1. a\n")).toThrow(/manual/i);
  });
});

const SPEC = `import { test, expect } from '@playwright/test';
test('Sign in', async ({ page }) => {
  await test.step('Open the login page', async () => {});
  await test.step("Fill in the e-mail and password", async () => {});
  await test.step(\`Press "Sign in"\`, async () => {});
  await test.step('Press \\'Sign out\\'', async () => {});
});
`;

describe("step mapping", () => {
  it("reads every test.step title, any quote, with escapes", () => {
    expect(testStepTitles(SPEC)).toEqual(["Open the login page", "Fill in the e-mail and password", 'Press "Sign in"', "Press 'Sign out'"]);
  });

  it("maps each case step to its test.step (case, spaces and a final dot do not matter); a missing one has no testStep", () => {
    const map = mapSteps(["open the  login page.", 'Press "Sign in"', "Check the dashboard"], { files: [{ path: "login.spec.ts", content: SPEC }] });
    expect(map).toEqual([
      { index: 1, step: "open the  login page.", file: "login.spec.ts", testStep: "Open the login page" },
      { index: 2, step: 'Press "Sign in"', file: "login.spec.ts", testStep: 'Press "Sign in"' },
      { index: 3, step: "Check the dashboard" },
    ]);
  });

  it("a repeated step needs its own test.step(), and a step found only before the previous one is missing", () => {
    const content = "await test.step('Click Next', a);\nawait test.step('Fill the name', a);\n";
    const map = mapSteps(["Click Next", "Fill the name", "Click Next"], { files: [{ path: "w.spec.ts", content }] });
    expect(map.map((e) => Boolean(e.testStep))).toEqual([true, true, false]);
    expect(mapSteps(["Fill the name", "Click Next"], { files: [{ path: "w.spec.ts", content }] })[1]!.testStep).toBeUndefined();
  });

  it("the missing steps are code errors (so the repair runs even when the spec passes)", () => {
    const errs = stepMapErrors([{ index: 1, step: "a", file: "f", testStep: "a" }, { index: 3, step: "Check the dashboard" }]);
    expect(errs).toEqual([{ file: "the spec", kind: "case-step-missing", detail: expect.stringContaining("case step 3") }]);
    expect(errs[0]!.detail).toContain("Check the dashboard");
    expect(stepMapErrors([{ index: 1, step: "a", file: "f", testStep: "a" }])).toEqual([]);
  });
});

describe("withSpecHeaders (K6)", () => {
  it("prepends // spec: and // seed: to spec files only, once", () => {
    const suite = { files: [{ path: "a.spec.ts", content: "import x;\n" }, { path: "pages/login.page.ts", content: "export class L {}\n" }] };
    const out = withSpecHeaders(suite, { spec: "cases/login.md", seed: "tests/seed.spec.ts" });
    expect(out.files[0]!.content).toBe("// spec: cases/login.md\n// seed: tests/seed.spec.ts\nimport x;\n");
    expect(out.files[1]!.content).toBe("export class L {}\n");
    expect(withSpecHeaders(out, { spec: "cases/login.md", seed: "tests/seed.spec.ts" }).files[0]!.content).toBe(out.files[0]!.content);
  });

  it("no seed → no seed line", () => {
    expect(withSpecHeaders({ files: [{ path: "a.spec.ts", content: "x" }] }, { spec: "c.md" }).files[0]!.content).toBe("// spec: c.md\nx");
  });
});

describe("caseCodegenSection", () => {
  it("lists the steps verbatim in order, the reusables and the seed", () => {
    const s = caseCodegenSection({ steps: ["Open it", "Click 'Go'"], reusables: "pages/login.page.ts — class LoginPage { open, signIn }", seed: { path: "../seed.spec.ts", content: "test('seed', ...)" } });
    expect(s).toContain("1. Open it");
    expect(s).toContain("2. Click 'Go'");
    expect(s).toContain("class LoginPage");
    expect(s).toContain("../seed.spec.ts");
    expect(s).toContain("test('seed', ...)");
  });

  it("without reusables or seed those parts are left out", () => {
    const named = caseCodegenSection({ steps: ["a"], expected: ["The panel opens"] });
    expect(named).toContain("EXPECTED RESULTS (strict)"); // #408
    expect(named).toContain("1. The panel opens");
    const s = caseCodegenSection({ steps: ["a"] });
    expect(s).not.toContain("EXPECTED RESULTS");
    expect(s).not.toMatch(/page objects/i);
    expect(s).not.toMatch(/seed/i);
  });
});

describe("rebaseImports", () => {
  it("re-points imports of repo files from the final spec folder to the validation folder; suite-internal imports stay", () => {
    const suite = {
      files: [
        { path: "login.spec.ts", content: "import { LoginPage } from '../pages/login.page';\nimport { Own } from './own.page';\nimport { test } from '@playwright/test';\n" },
        { path: "own.page.ts", content: "export class Own {}\n" },
      ],
    };
    const out = rebaseImports(suite, { from: "/repo/e2e/tests", to: "/runs/r1/tests" });
    expect(out.files[0]!.content).toContain("from '../../../repo/e2e/pages/login.page'");
    expect(out.files[0]!.content).toContain("from './own.page'");
    expect(out.files[0]!.content).toContain("from '@playwright/test'");
    expect(out.files[1]).toEqual(suite.files[1]);
  });
});

describe("prepareCaseRun", () => {
  it("opens a run with the case copied in, report.json mode case, and the K6 header paths", async () => {
    const { mkdtemp, writeFile, readFile, readdir, rm, mkdir } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const root = await mkdtemp(join(tmpdir(), "cairn-case-run-"));
    await mkdir(join(root, "cases"));
    const caseFile = join(root, "cases", "login.md");
    await writeFile(caseFile, FREE, "utf8");
    const r = await prepareCaseRun({ caseFile, repoDir: root, runsBaseDir: join(root, "runs") });
    const report = JSON.parse(await readFile(join(r.runDir, "report.json"), "utf8"));
    expect(report).toMatchObject({ schemaVersion: 1, mode: "case", url: "https://app.test/login", testCaseFiles: ["testcases/login.md"] });
    expect(report.testCases[0]).toMatchObject({ title: "Sign in with valid credentials", steps: ["Open the login page", "Fill in the e-mail and password", 'Press "Sign in"'] });
    expect(await readdir(join(r.runDir, "testcases"))).toEqual(["login.md"]);
    expect(r.caseRun).toMatchObject({ repoDir: root, seedFile: join(root, "tests", "seed.spec.ts"), specHeader: { spec: "cases/login.md", seed: "tests/seed.spec.ts" } });
    await expect(prepareCaseRun({ caseFile: join(root, "nope.md"), runsBaseDir: join(root, "runs") })).rejects.toThrow(/not found/i);
    await writeFile(caseFile, "## Steps\n1. a\n", "utf8");
    await expect(prepareCaseRun({ caseFile, runsBaseDir: join(root, "runs") })).rejects.toThrow(/url/i);
    expect((await prepareCaseRun({ caseFile, url: "http://x.test", runsBaseDir: join(root, "runs") })).caseRun.seedFile).toBeUndefined();

    // a seed: the case names outside the repo is refused (its text would go into the prompt); --seed is the user's own choice
    await writeFile(caseFile, "---\nurl: http://x.test\nseed: ../../.env\n---\n## Steps\n1. a\n", "utf8");
    await expect(prepareCaseRun({ caseFile, repoDir: join(root, "cases"), runsBaseDir: join(root, "runs") })).rejects.toThrow(/outside/i);
    const outside = join(root, "seed.spec.ts");
    expect((await prepareCaseRun({ caseFile, repoDir: join(root, "cases"), seedFile: outside, runsBaseDir: join(root, "runs") })).caseRun.seedFile).toBe(outside);

    // a .feature case is kept as .md, the name automate reads
    const feature = join(root, "cart.feature");
    await writeFile(feature, "Scenario: x\n  Given a\n", "utf8");
    const f = await prepareCaseRun({ caseFile: feature, url: "http://x.test", runsBaseDir: join(root, "runs") });
    expect(await readdir(join(f.runDir, "testcases"))).toEqual(["cart.md"]);
    await rm(root, { recursive: true, force: true });
  });
});
