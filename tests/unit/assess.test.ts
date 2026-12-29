import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { assessSuite } from "../../src/codegen/assess.js";
import { writeAssessment } from "../../src/codegen/assess-file.js";
import { lintErrors, scan } from "../../src/codegen/lint.js";

const suite = (content: string) => ({ files: [{ path: "a.spec.ts", content }] });
const errors = (content: string): string[] => lintErrors(suite(content)).map((f) => f.kind);
const warnings = (content: string): string[] => assessSuite(suite(content), [], scan).findings.filter((f) => f.level === "warning").map((f) => f.kind);

describe("Codegen · assess, errors that go to repair before the run (#390)", () => {
  it.each([
    ["a statement", "await page.goto('/');\nexpect(page.getByText('Hi')).toBeVisible();"],
    ["no semicolons", "await page.goto('/')\nexpect(page).toHaveURL('/')"],
    ["split over lines", "{\n  expect(page.getByRole('row'))\n    .not\n    .toHaveCount(3);\n}"],
    ["after an if", "if (ok) expect(row).toBeVisible();"],
    ["void", "void expect(row).toBeVisible();"],
    ["poll", "expect.poll(() => n()).toBe(3);"],
    ["toPass", "expect(async () => { await expect(a).toBeVisible(); }).toPass();"],
    ["resolves", "expect(load()).resolves.toBe(1);"],
  ])("an assertion nothing awaits: %s", (_name, code) => {
    expect(errors(code)).toEqual(["unawaited-assertion"]);
  });

  it.each([
    ["awaited", "await expect(row).toBeVisible();"],
    ["awaited on the next line", "await\n  expect(row).toBeVisible();"],
    ["returned", "return expect(row).toBeVisible();"],
    ["in Promise.all", "await Promise.all([expect(a).toBeVisible(), expect(b).toBeVisible()]);"],
    ["kept for later", "const shown = expect(a).toBeVisible();\nawait page.reload();\nawait shown;"],
    ["an arrow's value", "await test.step('s', () => expect(a).toBeVisible());"],
    ["a synchronous matcher", "expect(await row.count()).toBe(3);\nexpect(list).toEqual([]);"],
    ["in a string or a comment", "// expect(a).toBeVisible();\nconst s = 'expect(a).toBeVisible();';"],
  ])("not an error: %s", (_name, code) => {
    expect(errors(code)).toEqual([]);
  });

  it("a failure dropped by .catch() or by a catch that does not rethrow", () => {
    expect(errors("await expect(a).toBeVisible().catch(() => {});")).toEqual(["swallowed-assertion"]);
    expect(errors("try {\n  await expect(a).toBeVisible();\n} catch (e) {\n  console.log(e);\n}")).toEqual(["swallowed-assertion"]);
    expect(errors("try { await expect(a).toBeVisible(); } catch { }")).toEqual(["swallowed-assertion"]);
  });

  it("a catch that lets the failure out, and a try with no assertion in it, are fine", () => {
    expect(errors("try { await expect(a).toBeVisible(); } catch (e) { throw new Error('not shown', { cause: e }); }")).toEqual([]);
    expect(errors("try { await expect(a).toBeVisible(); } finally { await cleanUp(); }")).toEqual([]);
    expect(errors("try { await dismiss(); } catch { }\nawait expect(a).toBeVisible();")).toEqual([]);
    expect(errors("await banner.click().catch(() => {});")).toEqual([]);
  });

  it("test.fail(), test.skip() or testInfo.fixme() in an after hook; the same calls elsewhere are not this error", () => {
    expect(errors("test.afterEach(async () => { if (bad) test.fail(); });")).toEqual(["after-hook-modifier"]);
    expect(errors("test.afterAll(() => { test.info().skip(); });")).toEqual(["after-hook-modifier"]);
    expect(errors("base.afterEach(async ({}, testInfo) => { testInfo.fixme(); });")).toEqual(["after-hook-modifier"]);
    expect(errors("test.beforeEach(() => { test.skip(!process.env.URL); });")).toEqual([]);
    expect(errors("test.afterEach(async () => { await api.fail(); });\ntest('t', () => { test.fail(); });")).toEqual([]);
  });

  it("the finding names the line and quotes it", () => {
    expect(lintErrors(suite("const a = 1;\nexpect(row).toBeVisible();"))[0]).toMatchObject({ file: "a.spec.ts", detail: expect.stringContaining("(line 2: expect(row).toBeVisible();") });
  });
});

describe("Codegen · assess, warnings and criteria for the reviewer (#390)", () => {
  it("a fixed wait and then «nothing appeared»; a positive check after it is not this warning", () => {
    expect(warnings("await page.waitForTimeout(500);\nawait expect(toast).not.toBeVisible();")).toEqual(["nothing-after-sleep"]);
    expect(warnings("await page.waitForTimeout(500);\nawait expect(rows).toHaveCount(0);")).toEqual(["nothing-after-sleep"]);
    expect(warnings("await page.waitForTimeout(500);\nawait expect(rows).toHaveCount(2);")).toEqual([]);
  });

  it("a conditional skip; a test declared as skipped is not conditional", () => {
    expect(warnings("test('t', async () => { test.skip(!process.env.URL, 'no url'); expect(n).toBe(1); });")).toEqual(["conditional-skip"]);
    expect(warnings("test.skip('t', async () => { expect(n).toBe(1); });")).toEqual([]);
  });

  it("a test that checks nothing; a helper named as a check counts", () => {
    expect(warnings("test('t', async ({ page }) => { await page.goto('/'); });")).toEqual(["no-assertion"]);
    expect(warnings("test('t', async ({ page }) => { await cart.expectTotal(3); });")).toEqual([]);
    expect(warnings("const shown = async () => { await expect(a).toBeVisible(); };\nasync function walk(n: number) { await shown(); }\ntest('t', async () => { await walk(2); });")).toEqual([]);
    expect(warnings("async function open() { await page.goto('/'); }\ntest('t', async () => { await open(); });")).toEqual(["no-assertion"]);
    expect(warnings("test.describe('d', () => { test.beforeEach(async () => { await open(); }); });")).toEqual([]);
  });

  it.each(["expect(true).toBe(true);", "expect.soft(1, 'loaded').toEqual(1);", "expect(null).toStrictEqual(null);", "expect(true)\n  .toBeTruthy();"])("a constant checked against itself: %s", (code) => {
    expect(warnings(code)).toEqual(["constant-assertion"]);
    expect(errors(code)).toEqual([]);
  });

  it.each([
    ["a value of the page", "expect(await row.count()).toBe(1);\nexpect(ok).toBe(true);"],
    ["always red, so nobody misses it", "expect(1).toBe(2);\nexpect(true).toBe(false);\nexpect(0).toBeTruthy();"],
    ["negated", "expect(true).not.toBe(true);"],
    ["two texts, which the review does not compare", "expect('Total: 12').toBe('Total: 10');"],
    ["in a string or a comment", "// expect(true).toBe(true);\nconst s = 'expect(true).toBe(true);';"],
  ])("not a constant checked against itself: %s", (_name, code) => {
    expect(warnings(code)).toEqual([]);
  });

  it("each case is matched to its test by the annotation, with the assertions found there", () => {
    const content = `test('one', { annotation: { type: "stableId", description: "aaa111" } }, async () => {
  await expect(a).toBeVisible();
  expect(n).toBe(2);
});
test('two', { annotation: { type: "stableId", description: "bbb222" } }, async () => { await page.goto('/'); });`;
    const cases = [["aaa111", "One"], ["bbb222", "Two"], ["ccc333", "Three"]].map(([stableId, title]) => ({ stableId: stableId!, title: title!, expected: `${title} works` }));
    expect(assessSuite(suite(content), cases, scan).criteria).toEqual([
      { caseId: "aaa111", title: "One", expected: ["One works"], file: "a.spec.ts", line: 1, assertions: 2 },
      { caseId: "bbb222", title: "Two", expected: ["Two works"], file: "a.spec.ts", line: 5, assertions: 0 },
      { caseId: "ccc333", title: "Three", expected: ["Three works"], assertions: 0 },
    ]);
  });

  it("a case checked through a helper is marked so, not reported as unchecked", () => {
    const content = `const shown = async () => { await expect(a).toBeVisible(); };
test('one', { annotation: { type: "stableId", description: "aaa111" } }, async () => { await shown(); });`;
    expect(assessSuite(suite(content), [{ stableId: "aaa111", title: "One", expected: ["x", "y"] }], scan).criteria).toEqual([
      { caseId: "aaa111", title: "One", expected: ["x", "y"], file: "a.spec.ts", line: 2, assertions: 0, viaHelper: true },
    ]);
  });

  describe("a case's expected results and the assertions that name them (#408)", () => {
    const expected = ["The License panel opens", "The list still holds 12 items."];
    const theCase = { stableId: "aaa111", title: "Offer", expected, named: true as const };
    const spec = (body: string): string => `test('Offer', { annotation: { type: "stableId", description: "aaa111" } }, async ({ page }) => {\n${body}\n});`;
    const unmatched = (body: string) => assessSuite(suite(spec(body)), [theCase], scan).criteria[0]!.unmatched;
    const panel = "await expect(page.getByRole('dialog', { name: 'License' }), 'The License panel opens').toBeVisible();";
    const list = "await expect(\n  page.getByRole('listitem'),\n  `the list still holds 12 items`,\n).toHaveCount(12);";

    it("every expected result is named: nothing is unmatched", () => {
      expect(unmatched(`${panel}\n${list}`)).toEqual([]);
    });

    it("a spec that answers the dialog the opposite way and drops the check after it", () => {
      const body = `await test.step('Answer OK to the offer', async () => {
    await page.getByRole('button', { name: 'Cancel' }).click();
    await expect(page.getByRole('dialog')).toBeHidden();
  });
  ${list}`;
      expect(unmatched(body)).toEqual(["The License panel opens"]);
    });

    it("the text in a comment, in a step's title or on a constant is not a check", () => {
      const body = `// The License panel opens
  await test.step('The License panel opens', async () => {
    await page.reload();
  });
  expect(true, 'The list still holds 12 items').toBe(true);`;
      expect(unmatched(body)).toEqual(expected);
    });

    it("a case with no test in the spec has every expected result unmatched; an unnamed case has no such key", () => {
      expect(assessSuite(suite("const a = 1;"), [theCase], scan).criteria[0]!.unmatched).toEqual(expected);
      expect(assessSuite(suite(spec(panel)), [{ stableId: "aaa111", title: "Offer", expected }], scan).criteria[0]).not.toHaveProperty("unmatched");
    });
  });

  it("assess.json is written for a clean suite too, and the progress line only when there is something to say", async () => {
    const dir = await mkdtemp(join(tmpdir(), "assess-"));
    const said: string[] = [];
    try {
      await writeAssessment(dir, suite("test('t', async () => { await expect(a).toBeVisible(); });"), [], (l) => said.push(l));
      expect(JSON.parse(await readFile(join(dir, "assess.json"), "utf8"))).toEqual({ schemaVersion: 1, findings: [], criteria: [] });
      expect(said).toEqual([]);
      await writeAssessment(dir, suite("test('t', async () => { expect(a).toBeVisible(); });"), [{ stableId: "x", title: "X", expected: "y" }], (l) => said.push(l));
      expect(said).toEqual(["assess — 1 error(s), 0 warning(s) in the spec; 1 of 1 case(s) with no assertion found → assess.json"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
