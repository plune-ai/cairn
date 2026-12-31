import { describe, expect, it } from "vitest";
import { join } from "node:path";
import { ArtifactStore } from "../../src/artifacts/index.js";
import { runSpecs } from "../../src/validate/runner.js";

// Inside the project: spec files resolve @playwright/test via node_modules. The folder is git-ignored and written anew each time.
const BASE = join(process.cwd(), "runs", ".itest-dialogs");

const PAGE = `<button onclick="if (confirm('Leave without saving?')) document.body.innerHTML = '<h1>Left</h1>'">Leave</button>`;
const spec = (title: string, before: string, check: string): string => `test('${title}', async ({ page }) => {
  await page.setContent(${JSON.stringify(PAGE)});
  ${before}
  await page.getByRole('button', { name: 'Leave' }).click();
  ${check}
});
`;
const LEFT = "await expect(page.getByRole('heading', { name: 'Left' })).toBeVisible({ timeout: 2000 });";

describe("a browser dialog the test does not answer", () => {
  it("is still dismissed, and the failed test names it; one the test answers is left to the test", async () => {
    const run = await new ArtifactStore(BASE).openRun("r");
    await run.writeSuite({
      files: [{
        path: "a.spec.ts",
        content: "import { test, expect } from '@playwright/test';\n" +
          spec("silent", "", LEFT) +
          spec("answered", "page.once('dialog', async (d) => { await new Promise((r) => setTimeout(r, 200)); await d.accept(); });", LEFT) +
          spec("waited for", "page.waitForEvent('dialog').then((d) => d.accept());", LEFT) +
          spec("dismissed by Playwright", "", "await expect(page.getByRole('button', { name: 'Leave' })).toBeVisible();"),
      }],
    });
    const results = await runSpecs(run.dir, { allowWrites: true });
    expect(results.map((r) => [r.title, r.status, r.dialogs])).toEqual([
      ["silent", "failed", ['confirm "Leave without saving?"']],
      ["answered", "passed", undefined],
      ["waited for", "passed", undefined],
      ["dismissed by Playwright", "passed", undefined],
    ]);
  }, 90_000);
});
