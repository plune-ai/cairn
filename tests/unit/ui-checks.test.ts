import { describe, it, expect } from "vitest";
import {
  withUiChecks,
  renderUiChecksSpec,
  layoutChecksModule,
  LAYOUT_SCAN,
  UI_CHECKS_FILE,
  LAYOUT_CHECKS_FILE,
} from "../../src/codegen/ui-checks.js";
import { lintErrors, lintSuite } from "../../src/codegen/lint.js";
import { runRepairLoop, failedTestsHint } from "../../src/agent/repair-loop.js";
import { resolveConfig } from "../../src/core/config.js";
import { loadConfig } from "../../src/config/index.js";
import type { GeneratedSuite } from "../../src/codegen/index.js";
import type { ValidationReport } from "../../src/validate/index.js";

const MODEL: GeneratedSuite = { files: [{ path: "home.spec.ts", content: "import { test } from '@playwright/test';\ntest('a', async () => {});\n" }] };
const KEYS = { ANTHROPIC_API_KEY: "k" };

describe("UI checks in the generated suite (#62, ADR-0026)", () => {
  it("off: the config has no uiChecks key, so the suite stays the model's files", () => {
    expect("uiChecks" in loadConfig(KEYS)).toBe(false);
    expect("uiChecks" in loadConfig({ ...KEYS, UI_CHECKS: "off" })).toBe(false);
    expect("uiChecks" in resolveConfig({}, KEYS)).toBe(false);
  });

  it("on: UI_CHECKS=on or --ui-checks; any other value is an error", () => {
    expect(loadConfig({ ...KEYS, UI_CHECKS: "on" }).uiChecks).toBe(true);
    expect(resolveConfig({ uiChecks: true }, KEYS).uiChecks).toBe(true);
    expect(() => loadConfig({ ...KEYS, UI_CHECKS: "yes" })).toThrow("Invalid UI_CHECKS='yes'. Allowed: off | on.");
  });

  it("on: the suite keeps the model's files and gets the spec and its helper (a model file of the same name is replaced)", () => {
    const suite = withUiChecks({ files: [...MODEL.files, { path: UI_CHECKS_FILE, content: "// model wrote this" }] }, "https://app.example/");
    expect(suite.files.map((f) => f.path)).toEqual(["home.spec.ts", LAYOUT_CHECKS_FILE, UI_CHECKS_FILE]);
    expect(suite.files[0]).toBe(MODEL.files[0]);
    expect(suite.files.find((f) => f.path === UI_CHECKS_FILE)?.content).toBe(renderUiChecksSpec("https://app.example/"));
  });

  it("the spec: axe, layout defects and a visual diff per breakpoint, against the run's URL", () => {
    const spec = renderUiChecksSpec("https://app.example/?q='x'");
    expect(spec).toContain(`const URL = "https://app.example/?q='x'";`);
    expect(spec).toContain("const BREAKPOINTS = [1440,768,375];");
    expect(spec).toContain(`const AXE_TAGS = ["wcag2a","wcag2aa","wcag21a","wcag21aa","wcag22aa"];`);
    expect(spec).toContain("test.use({ viewport: { width, height: 900 } });");
    expect(spec).toContain("await import('@axe-core/playwright')");
    expect(spec).toContain("import { findLayoutDefects } from './layout-checks';");
    expect(spec).toContain("await expect(page).toHaveScreenshot(name, { fullPage: true });");
    for (const t of ["accessibility (axe)", "layout defects", "visual diff"]) expect(spec).toContain(`test(\`ui-checks · ${t} · \${width}px\``);
  });

  it("the helper carries the page scan as a string, so the project's tsc never types it", () => {
    const mod = layoutChecksModule();
    expect(mod).toContain(`const SCAN = ${JSON.stringify(`(${LAYOUT_SCAN})()`)};`);
    expect(mod).toContain("return page.evaluate(SCAN) as Promise<LayoutDefect[]>;");
  });

  it("the cairn-written files trip neither the lint gate nor the flaky-hardening hint", () => {
    const suite = withUiChecks(MODEL, "https://app.example/");
    expect(lintErrors(suite)).toEqual([]);
    expect(lintSuite(suite)).toEqual([]);
  });
});

describe("repair leaves the UI checks alone: a red one is a finding about the page", () => {
  const report = (results: ValidationReport["results"]): ValidationReport => ({
    results,
    greenRatio: results.filter((r) => r.status === "passed").length / results.length,
    flakyCount: 0,
  });

  it("only UI checks red → no repair attempt", async () => {
    const events: string[] = [];
    let generated = 0;
    const out = await runRepairLoop({
      generate: async () => (generated++, MODEL),
      validate: async () => report([{ test: "a", status: "passed" }, { test: "ui-checks · layout defects · 375px", status: "failed", error: "clipped-text" }]),
      maxRepair: 2,
      onProgress: (e) => events.push(e),
    });
    expect(out.attempts).toBe(0);
    expect(generated).toBe(1);
    expect(events).toContain("repair — skipped: the only failing tests are 1 UI check(s) — findings about the page, not code to repair.");
  });

  it("a red model test still repairs, and the hint names it alone", () => {
    const hint = failedTestsHint([
      { test: "a", status: "failed", error: "locator not found" },
      { test: "ui-checks · accessibility (axe) · 1440px", status: "failed", error: "color-contrast" },
    ]);
    expect(hint).toBe("- a: locator not found");
  });
});
