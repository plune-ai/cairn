import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { chromium } from "playwright";
import { loadConfig } from "../../src/config/index.js";
import { prepareCaseRun } from "../../src/case/index.js";

// #405: the app and the validation run are real (Chromium stands for the app); only the model's reply is given.
const { automateCases } = vi.hoisted(() => ({ automateCases: vi.fn() }));
vi.mock("../../src/codegen/index.js", async (original) => ({ ...(await original<object>()), automateCases }));
const { runAutomate } = await import("../../src/agent/index.js");

const config = loadConfig({ LLM_PROFILE: "openrouter", OPENROUTER_API_KEY: "test-key", CAIRN_MAX_REPAIR: "1" });
const CASE = "---\nid: NOTE-1\ntitle: Add a note\n---\n## Steps\n1. Press Add\n## Expected Result\n- One note is listed\n";
const PAGE = `<h1>Notes</h1><button onclick="document.querySelector('ul').append(Object.assign(document.createElement('li'),{textContent:'note'}))">Add</button><ul></ul>`;
const spec = (count: number): string => `import { test, expect } from '@playwright/test';
test('Add a note', async ({ page }) => {
  await test.step('Press Add', async () => {
    await page.getByRole('button', { name: 'Add' }).click();
    await expect(page.getByRole('listitem')).toHaveCount(${count}, { timeout: 1500 });
  });
});
`;

let root: string;
let appFile: string;
beforeEach(async () => {
  await mkdir(resolve("runs"), { recursive: true });
  root = await mkdtemp(resolve("runs", "automate-desktop-")); // inside the project: the specs resolve @playwright/test
  await writeFile(join(root, "note.md"), CASE, "utf8");
  await writeFile(join(root, "page.html"), PAGE, "utf8");
  appFile = join(root, "app.json");
  await writeFile(appFile, JSON.stringify({
    exe: chromium.executablePath(),
    args: ["--headless=new", "--no-sandbox", "--remote-debugging-port={port}", "--user-data-dir={profile}", `file://${join(root, "page.html").replaceAll("\\", "/").replace(/^(?=[A-Z]:)/, "/")}`],
    env: { NOTES_TOKEN: "app-env-value-1234" },
  }), "utf8");
  automateCases.mockReset();
});
afterEach(async () => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));

describe("runAutomate --app (#405)", () => {
  it("a repair is told what a step opened in the window, with its real names and no value of the app's env", async () => {
    await writeFile(join(root, "page.html"), `<h1>Notes</h1><button onclick="document.querySelector('div').hidden=false">Add</button><div role="alertdialog" aria-label="Note limit" hidden><p>app-env-value-1234</p><button>About Pro</button></div>`, "utf8");
    automateCases.mockResolvedValue({ files: [{ path: "note.spec.ts", content: spec(1) }] });
    const { runDir, caseRun } = await prepareCaseRun({ caseFile: join(root, "note.md"), runsBaseDir: root, desktop: true });
    await runAutomate({ runDir, caseRun, config, appFile, validate: true });
    const hint = automateCases.mock.calls[1]![3] as string;
    expect(hint).toContain('- alertdialog "Note limit"');
    expect(hint).toContain('- button "About Pro"');
    expect(hint).not.toContain('- heading "Notes"');
    expect(hint).toContain("PREVIOUS SPEC");
    expect(hint).toContain("toHaveCount(1, { timeout: 1500 })"); // the code it repairs
    expect(hint).not.toContain("connectOverCDP"); // not cairn's own fixture
    expect(hint).not.toContain("app-env-value-1234");
  }, 120_000);

  it("reads the app's window for the codegen, repairs a red spec and delivers a green one with the fixture", async () => {
    automateCases
      .mockResolvedValueOnce({ files: [{ path: "note.spec.ts", content: spec(2) }] })
      .mockResolvedValueOnce({ files: [{ path: "note.spec.ts", content: spec(1) }] });
    const { runDir, caseRun } = await prepareCaseRun({ caseFile: join(root, "note.md"), runsBaseDir: root, desktop: true });
    const seen: string[] = [];
    const result = await runAutomate({ runDir, caseRun, config, appFile, validate: true, onProgress: (e) => seen.push(e) });

    const ctx = automateCases.mock.calls[0]![1] as { caseSection: string };
    expect(ctx.caseSection).toContain('- button "Add"');
    expect(ctx.caseSection).toContain("Never call page.goto()");
    expect(automateCases.mock.calls[1]![3]).toContain("toHaveCount");
    expect(result.validation?.results.map((r) => r.status)).toEqual(["passed"]);
    expect(await readFile(join(runDir, "tests/note.spec.ts"), "utf8")).toContain("from './desktop.fixture'");
    expect(await readFile(join(runDir, "tests/desktop.fixture.ts"), "utf8")).not.toContain("app-env-value-1234");
    expect(seen.some((s) => s.includes("the app's window was read"))).toBe(true);
  }, 120_000);

  it("a repair that opened a new window goes on, though the same check fails; one that opened none stops", async () => {
    await writeFile(join(root, "page.html"), `<h1>Notes</h1><button onclick="document.querySelector('p').hidden=false">Add</button><p hidden>Sure?</p>`, "utf8");
    const press = spec(1);
    automateCases
      .mockResolvedValueOnce({ files: [{ path: "note.spec.ts", content: press.replace(/.*click.*\n/, "") }] })
      .mockResolvedValue({ files: [{ path: "note.spec.ts", content: press }] });
    const { runDir, caseRun } = await prepareCaseRun({ caseFile: join(root, "note.md"), runsBaseDir: root, desktop: true });
    const result = await runAutomate({ runDir, caseRun, config: { ...config, maxRepair: 5 }, appFile, validate: true });
    expect(automateCases).toHaveBeenCalledTimes(3); // red, red on a new window, red on the same one: stop
    expect(result.repairBudget?.used).toBe(2);
  }, 120_000);

  it("each start of the app gets a copy of the seed profile", async () => {
    const seed = join(root, "seed");
    await mkdir(seed);
    await writeFile(join(seed, "page.html"), PAGE.replace("<ul></ul>", "<ul><li>saved</li></ul>"), "utf8");
    const app = JSON.parse(await readFile(appFile, "utf8")) as { args: string[] };
    await writeFile(appFile, JSON.stringify({ ...app, profile: "./seed", args: [...app.args.slice(0, -1), "{profile}/page.html"] }), "utf8");
    automateCases.mockResolvedValue({ files: [{ path: "note.spec.ts", content: spec(2) }] });
    const { runDir, caseRun } = await prepareCaseRun({ caseFile: join(root, "note.md"), runsBaseDir: root, desktop: true });
    const result = await runAutomate({ runDir, caseRun, config, appFile, validate: true });
    expect((automateCases.mock.calls[0]![1] as { caseSection: string }).caseSection).toContain("listitem: saved");
    expect(result.validation?.results.map((r) => r.status)).toEqual(["passed"]);
    expect(automateCases).toHaveBeenCalledTimes(1);
  }, 120_000);

  it("an app that does not start stops the run before any model call", async () => {
    await writeFile(appFile, JSON.stringify({ exe: join(root, "missing.exe") }), "utf8");
    const { runDir, caseRun } = await prepareCaseRun({ caseFile: join(root, "note.md"), runsBaseDir: root, desktop: true });
    await expect(runAutomate({ runDir, caseRun, config, appFile, validate: true })).rejects.toThrow(/did not start/);
    expect(automateCases).not.toHaveBeenCalled();
  }, 60_000);

  it("refuses the options that belong to a page at an address", async () => {
    const { runDir, caseRun } = await prepareCaseRun({ caseFile: join(root, "note.md"), runsBaseDir: root, desktop: true });
    await expect(runAutomate({ runDir, caseRun, config, appFile, sessionName: "x" })).rejects.toThrow("--app does not work with --session");
  });
});
