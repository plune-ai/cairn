import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { ArtifactStore } from "../../src/artifacts/index.js";
import { renderRunSummary } from "../../src/agent/summary.js";
import { validateSuite } from "../../src/validate/index.js";
import { strictExitCode, writeReceipt } from "../../src/validate/receipt.js";

// Inside the project: spec files resolve @playwright/test via node_modules. No page fixture, so no browser is needed.
const BASE = join(process.cwd(), "runs", ".itest-load-error");
const DIRNAME = "import { test } from '@playwright/test';\nconst here = __dirname;\ntest('one', async () => { console.log(here); });\n";
const GOOD = "import { test, expect } from '@playwright/test';\ntest('two', async () => { expect(1).toBe(1); });\n";
const IMPORT = "import { nope } from './missing';\nimport { test } from '@playwright/test';\ntest('three', async () => { nope(); });\n";

const validated = async (id: string, files: Record<string, string>) => {
  const run = await new ArtifactStore(BASE).openRun(id);
  await run.writeSuite({ files: Object.entries(files).map(([path, content]) => ({ path, content })) });
  return { dir: run.dir, report: await validateSuite(run.dir, { reruns: 2, allowWrites: true }) };
};

it("Validation · a real Playwright run whose spec does not load says which file and why (#406)", { timeout: 120000 }, async () => {
  await rm(BASE, { recursive: true, force: true });
  try {
    const { dir, report } = await validated("one", { "a.spec.ts": DIRNAME });
    const error = "ReferenceError: __dirname is not defined in ES module scope (a.spec.ts:2)";
    expect(report.results).toEqual([{ test: "a.spec.ts did not load", status: "failed", incomplete: true, notLoaded: true, error }]);
    expect(strictExitCode(report)).toBe(5);
    expect(renderRunSummary({ runDir: dir, validation: report })).toContain(`  ✗ a.spec.ts did not load: ${error}`);
    await writeReceipt(dir, report);
    expect(JSON.parse(await readFile(join(dir, "receipt.json"), "utf8"))).toMatchObject({ verdict: "incomplete", tests: [{ error }] });
  } finally {
    await rm(BASE, { recursive: true, force: true });
  }
});

it("Validation · one good file beside two that do not load: both are named, nothing is passed (#406)", { timeout: 120000 }, async () => {
  await rm(BASE, { recursive: true, force: true });
  try {
    const { report } = await validated("mixed", { "a.spec.ts": DIRNAME, "b.spec.ts": GOOD, "sub/c.spec.ts": IMPORT });
    expect(report.results.map((r) => r.test).sort()).toEqual(["a.spec.ts did not load", "sub/c.spec.ts did not load"]);
    expect(report.results.find((r) => r.test.startsWith("sub"))!.error).toMatch(/Cannot find module/);
    expect(JSON.stringify(report)).not.toContain(JSON.stringify(process.cwd()).slice(1, -1)); // no path of this machine
    expect(strictExitCode(report)).toBe(5);
  } finally {
    await rm(BASE, { recursive: true, force: true });
  }
});
