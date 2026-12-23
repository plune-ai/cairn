import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { ArtifactStore } from "../../src/artifacts/index.js";
import { validateSuite } from "../../src/validate/index.js";
import { executionReceipt } from "../../src/validate/receipt.js";

// Inside the project: spec files resolve @playwright/test via node_modules.
const BASE = join(process.cwd(), "runs", ".itest-assertions");

// No page fixture, so no browser is needed: the count comes from Playwright's own reporter API.
it("Validation · real Playwright run counts assertions, a helper's too, and finds the test with none (#389)", { timeout: 120000 }, async () => {
  await rm(BASE, { recursive: true, force: true });
  try {
    const run = await new ArtifactStore(BASE).openRun("count");
    await run.writeSuite({
      files: [
        {
          path: "count.spec.ts",
          content: `import { test, expect } from '@playwright/test';
const check = async (n: number) => { expect(n).toBe(1); };
test('helper', async () => { await test.step('s', () => check(1)); expect(2).toBe(2); });
test('none', async () => {});
test('red', async () => { expect(1).toBe(2); });`,
        },
      ],
    });
    const v = await validateSuite(run.dir, { reruns: 1, allowWrites: true });
    expect(Object.fromEntries(v.results.map((r) => [r.test, r.assertions]))).toEqual({ helper: 2, none: 0, red: 1 });
    expect(executionReceipt(v)).toMatchObject({ verdict: "failed", failures: { assertion: 1 }, weakPasses: { withoutAssertion: 1 } });
    expect((await readdir(run.dir)).filter((f) => f.startsWith("assertion-"))).toEqual([]);
  } finally {
    await rm(BASE, { recursive: true, force: true });
  }
});
