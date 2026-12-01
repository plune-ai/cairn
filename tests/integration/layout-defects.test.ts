import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { chromium, type Browser } from "playwright";
import { startFixtureServer, type FixtureServer } from "../fixtures/server.js";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { findLayoutDefects, withUiChecks } from "../../src/codegen/ui-checks.js";
import { ArtifactStore } from "../../src/artifacts/index.js";
import { runSpecs } from "../../src/validate/runner.js";

// Run directories must live INSIDE the project: spec files resolve @playwright/test and @axe-core/playwright via node_modules.
const ITEST_BASE = join(process.cwd(), "runs", ".itest-ui-checks");

/** #62 (ADR-0026): the layout scan the UI-checks spec runs, on a fixture page, in real Chromium. */
describe("layout defects are measured on the page (integration, real Chromium)", () => {
  let server: FixtureServer;
  let browser: Browser;

  beforeAll(async () => {
    server = await startFixtureServer();
    browser = await chromium.launch({ headless: true });
  });
  afterAll(async () => {
    await browser.close();
    await server.close();
  });

  const scan = async (width: number) => {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    try {
      await page.goto(`${server.url}/layout-defects.html`);
      return await findLayoutDefects(page);
    } finally {
      await page.close();
    }
  };

  it("a clipped label is red, the same label with room is green; ellipsis and visually-hidden text are not defects", async () => {
    const defects = await scan(1440);
    const clipped = defects.find((d) => d.selector === "#clipped");
    expect(clipped).toMatchObject({ kind: "clipped-text", text: "Subscribe to the newsletter" });
    expect(clipped?.detail).toMatch(/^text cut by \d+px at the right by its own box$/);
    expect(defects.filter((d) => d.selector === "#fixed")).toEqual([]);
    expect(defects.filter((d) => d.selector === "#ellipsis" || /screen readers/.test(d.text ?? ""))).toEqual([]);
  });

  it("text under another element is an overlap", async () => {
    const defects = await scan(1440);
    expect(defects.find((d) => d.selector === "#covered")).toMatchObject({ kind: "overlap", text: "Price per month" });
    expect(defects.find((d) => d.selector === "#covered")?.detail).toMatch(/^text covered by #badge at \d+,\d+$/);
  });

  it("a block wider than a phone viewport is horizontal scroll at 375 px, not at 1440 px", async () => {
    expect((await scan(1440)).filter((d) => d.kind === "horizontal-scroll")).toEqual([]);
    const narrow = (await scan(375)).filter((d) => d.kind === "horizontal-scroll");
    expect(narrow).toEqual([{ kind: "horizontal-scroll", selector: "#wide", detail: expect.stringMatching(/past the 375px viewport/) }]);
  });

  it("the generated ui-checks spec runs: axe green, the clipped label red at every width, the first run writes the visual baseline and the next one compares", { timeout: 180000 }, async () => {
    await rm(ITEST_BASE, { recursive: true, force: true });
    try {
      const run = await new ArtifactStore(ITEST_BASE).openRun("ui");
      await run.writeSuite(withUiChecks({ files: [] }, `${server.url}/layout-defects.html`));
      for (const pass of ["writes the baseline", "compares"]) {
        const results = await runSpecs(run.dir);
        const status = Object.fromEntries(results.map((r) => [r.title, r.status]));
        for (const w of [1440, 768, 375]) {
          expect(status[`ui-checks · accessibility (axe) · ${w}px`], pass).toBe("passed");
          expect(status[`ui-checks · layout defects · ${w}px`], pass).toBe("failed");
          expect(status[`ui-checks · visual diff · ${w}px`], pass).toBe("passed");
        }
        expect(results.find((r) => r.title === "ui-checks · layout defects · 375px")?.error).toContain("horizontal-scroll #wide");
      }
    } finally {
      await rm(ITEST_BASE, { recursive: true, force: true });
    }
  });
});
