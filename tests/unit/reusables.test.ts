import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findReusables, formatReusables, importPath, scanSource } from "../../src/project/reusables.js";

let repo: string;
const put = async (rel: string, text: string): Promise<void> => {
  await mkdir(join(repo, rel, ".."), { recursive: true });
  await writeFile(join(repo, rel), text, "utf8");
};

beforeAll(async () => {
  repo = await mkdtemp(join(tmpdir(), "cairn-reuse-"));
  await put(
    "e2e/pages/login.page.ts",
    `import { Page } from '@playwright/test';
export class LoginPage {
  constructor(private page: Page) {}
  async open() { await this.page.goto('/login'); }
  async signIn(email: string, password: string) {
    if (email) { await this.page.fill('#e', email); }
  }
  private secret() {}
}
`,
  );
  await put("e2e/steps/cart.steps.ts", `Given('I am on the catalogue', async () => {});\nWhen(/^I add "(.*)" to the cart$/, async () => {});\n`);
  await put("e2e/fixtures.ts", `export const test = base.extend({});\nexport async function seedUser() {}\n`);
  await put("e2e/login.spec.ts", `export class NotThis {}\n`); // a spec is not a reusable
  await put("node_modules/lib/pages/x.page.ts", `export class Vendor {}\n`);
  await put("src/app.ts", `export class App {}\n`); // not in a reusable place
});
afterAll(async () => rm(repo, { recursive: true, force: true }));

describe("findReusables (ADR-0024 §4)", () => {
  it("finds page objects with public methods, step definitions and fixtures — not specs, vendored or app code", async () => {
    const found = await findReusables(repo);
    expect(found.map((r) => r.file).sort()).toEqual(["e2e/fixtures.ts", "e2e/pages/login.page.ts", "e2e/steps/cart.steps.ts"]);
    const login = found.find((r) => r.file.endsWith("login.page.ts"))!;
    expect(login.classes).toEqual([{ name: "LoginPage", methods: ["open", "signIn"], does: ["page.goto('/login')", "if (email) { page.fill('#e', email)"], signs: ["open()", "signIn(email: string, password: string)"], takes: "page: Page" }]);
    expect(found.find((r) => r.file.endsWith("cart.steps.ts"))!.steps).toEqual(["Given 'I am on the catalogue'", 'When /^I add "(.*)" to the cart$/']);
    expect(found.find((r) => r.file.endsWith("fixtures.ts"))!.exports).toEqual(["test", "seedUser"]);
  });

  it("formats paths relative to the spec folder, with /", async () => {
    const text = formatReusables(await findReusables(repo), { repoDir: repo, specDir: join(repo, "e2e", "tests") });
    expect(text).toContain("../pages/login.page.ts — class LoginPage (new LoginPage(page: Page)) { open() → page.goto('/login') | signIn(email: string, password: string) → if (email) { page.fill('#e', email) }");
    expect(text).toContain("../fixtures.ts — exports test, seedUser()");
    expect(text).toContain("../steps/cart.steps.ts — steps Given 'I am on the catalogue'");
  });

  it("an empty repo gives an empty list", async () => {
    const empty = await mkdtemp(join(tmpdir(), "cairn-reuse-empty-"));
    expect(formatReusables(await findReusables(empty), { repoDir: empty, specDir: empty })).toBe("");
    await rm(empty, { recursive: true, force: true });
  });
});

describe("scanSource / importPath", () => {
  it("call statements are not methods; arrow properties are", () => {
    const { classes } = scanSource(
      "export class P {\n  constructor(private page: Page) {}\n  async open() {\n    expect(this.page).toBeTruthy();\n    helper(1);\n  }\n  login = async (u: string) => {\n  };\n  async fill(\n    a: string,\n  ) {}\n}\n",
    );
    expect(classes).toEqual([{ name: "P", methods: ["open", "login", "fill"], does: ["expect(this.page).toBeTruthy(); helper(1)", "", ""], signs: ["open()", "login(u: string)", "fill(a: string)"], takes: "page: Page" }]);
  });

  it("shows how to call what a class has: the order of the parameters, static, getters, locators", () => {
    const text = `import type { Locator, Page } from '@playwright/test';
export class RunPage {
  readonly save: Locator;
  private readonly hidden: Locator;
  constructor(private readonly page: Page, readonly base = url()) {
    this.save = page.getByRole('button', { name: 'Save' });
  }
  static async startRun(page: Page, runName: string, cases: string[] = []): Promise<RunPage> {
    return new RunPage(page);
  }
  get total() { return this.page.getByTestId('total'); }
}
export function seed(count: number) {}
`;
    const found = scanSource(text);
    expect(found.classes[0]).toMatchObject({ methods: ["startRun", "total"], fields: ["save"], takes: "page: Page, base = url()" });
    const line = formatReusables([{ file: "pages/run.ts", ...found }], { repoDir: "/r", specDir: "/r/tests" });
    expect(line).toContain("class RunPage (new RunPage(page: Page, base = url())) { static startRun(page: Page, runName: string, cases: string[] = []) → return new RunPage(page) | get total → ");
    expect(line).toContain("locators save }");
    expect(line).toContain("exports seed(count: number)");
  });

  it("a file over the budget keeps the calls before it keeps the names only", () => {
    const big = { file: "a.ts", classes: [{ name: "A", methods: ["go"], does: ["y".repeat(7000)], signs: ["go(to: string)"] }], exports: [], steps: [] };
    expect(formatReusables([big], { repoDir: "/r", specDir: "/r" })).toBe("./a.ts — class A { go(to: string) }");
  });

  it("a method's statements reach the line, multi-line chains joined and capped; a file over budget keeps names only (#370)", () => {
    const { classes } = scanSource(
      `export class SignupPage {
  constructor(private readonly page: Page) {}
  async register(name: string, email = def()): Promise<void> {
    await this.page.getByLabel('Full name').fill(name);
    await this.page
      .getByRole('button', { name: 'Sign up' })
      .click();
  }
  title = () => this.page.title();
  async long() {
    await this.page.fill('#a', '${"x".repeat(400)}');
  }
}
`,
    );
    expect(classes[0]!.methods).toEqual(["register", "title", "long"]);
    expect(classes[0]!.does.slice(0, 2)).toEqual(["page.getByLabel('Full name').fill(name); page.getByRole('button', { name: 'Sign up' }).click()", "page.title()"]);
    expect(classes[0]!.does[2]).toHaveLength(240);
    const big = { file: "pages/big.page.ts", classes: [{ name: "Big", methods: ["a", "b"], does: ["y".repeat(5000), "z".repeat(5000)] }], exports: [], steps: [] };
    expect(formatReusables([big], { repoDir: "/r", specDir: "/r/tests" })).toBe("../pages/big.page.ts — class Big { a, b }");
  });

  it("across Windows drives the path is absolute with /, never ./D:/…", () => {
    expect(importPath("C:/runs/r1/tests", "D:/repo/pages/a.page.ts")).toMatch(process.platform === "win32" ? /^D:\/repo\/pages\/a\.page\.ts$/ : /\.page\.ts$/);
    expect(importPath(join(tmpdir(), "a"), join(tmpdir(), "a", "b.ts"))).toBe("./b.ts");
  });
});
