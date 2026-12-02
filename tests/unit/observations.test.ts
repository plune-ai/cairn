import { describe, it, expect } from "vitest";
import {
  ObservationsFileSchema,
  collectObservations,
  observationsLine,
  renderObservationsMd,
  severityOf,
  uiCheckItems,
} from "../../src/artifacts/observations.js";
import { renderRunSummary } from "../../src/agent/summary.js";
import { renderReportMd } from "../../src/artifacts/report.js";
import type { ValidationReport } from "../../src/validate/index.js";

const URL = "http://app.test/home?tab=x";
const PAGE = "http://app.test/home?tab=‹v›";

/** A failed UI check as Playwright reports `expect(list).toEqual([])` (captured from a real run, colours off). */
const failed = (items: string[]): string =>
  [
    "Error: expect(received).toEqual(expected) // deep equality",
    "",
    "- Expected  - 1",
    `+ Received  + ${items.length + 2}`,
    "",
    "- Array []",
    "+ Array [",
    ...items.map((i) => `+   ${JSON.stringify(i)},`),
    "+ ]",
  ].join("\n");

describe("severityOf — the severity rule (ADR-0029)", () => {
  it("high: an uncaught error, a 5xx answer, a critical axe violation", () => {
    expect(severityOf({ kind: "page-error" })).toBe("high");
    expect(severityOf({ kind: "request-failed", status: 500 })).toBe("high");
    expect(severityOf({ kind: "request-failed", status: 503 })).toBe("high");
    expect(severityOf({ kind: "a11y-violation", impact: "critical" })).toBe("high");
  });
  it("medium: a console error, a request with no answer, a layout defect, a serious axe violation", () => {
    expect(severityOf({ kind: "console-error" })).toBe("medium");
    expect(severityOf({ kind: "request-failed" })).toBe("medium");
    expect(severityOf({ kind: "layout-defect" })).toBe("medium");
    expect(severityOf({ kind: "a11y-violation", impact: "serious" })).toBe("medium");
  });
  it("low: a 4xx answer, a dead click, a moderate or minor axe violation", () => {
    expect(severityOf({ kind: "request-failed", status: 404 })).toBe("low");
    expect(severityOf({ kind: "request-failed", status: 499 })).toBe("low");
    expect(severityOf({ kind: "dead-click" })).toBe("low");
    expect(severityOf({ kind: "a11y-violation", impact: "moderate" })).toBe("low");
    expect(severityOf({ kind: "a11y-violation", impact: "minor" })).toBe("low");
  });
});

describe("collectObservations — each source (#380)", () => {
  it("a console error, an uncaught error and a failed request keep their repro and evidence", () => {
    const obs = collectObservations({
      url: URL,
      signals: [
        { kind: "console-error", page: PAGE, text: "widget failed", repro: [`Open ${PAGE}`] },
        { kind: "page-error", page: PAGE, text: "Cannot read properties of null", repro: [`Open ${PAGE}`, 'Click button "Break"'] },
        { kind: "request-failed", page: PAGE, text: "GET http://app.test/api/x → 500", status: 500, repro: [`Open ${PAGE}`] },
        { kind: "request-failed", page: PAGE, text: "GET http://app.test/img.png → 404", status: 404, repro: [`Open ${PAGE}`] },
        { kind: "request-failed", page: PAGE, text: "GET http://other.test/a — net::ERR_CONNECTION_REFUSED", repro: [] },
      ],
    });
    expect(obs.map((o) => [o.kind, o.severity])).toEqual([
      ["page-error", "high"],
      ["request-failed", "high"],
      ["console-error", "medium"],
      ["request-failed", "medium"],
      ["request-failed", "low"],
    ]);
    expect(obs[0]).toEqual({
      kind: "page-error",
      severity: "high",
      title: "Uncaught error: Cannot read properties of null",
      page: PAGE,
      repro: [`Open ${PAGE}`, 'Click button "Break"'],
      evidence: "Cannot read properties of null",
    });
    expect(obs[1]!.title).toBe("Request failed: GET http://app.test/api/x → 500");
    expect(obs[3]!.repro).toEqual([`Open ${PAGE}`]); // no step recorded → at least the page
  });

  it("a dead click is an action whose change did not happen", () => {
    const [o] = collectObservations({ url: URL, deadClicks: [{ page: PAGE, role: "button", name: "Save" }] });
    expect(o).toMatchObject({ kind: "dead-click", severity: "low", title: 'Click on button "Save" changed nothing', page: PAGE, repro: [`Open ${PAGE}`, 'Click button "Save"'] });
  });

  it("the UI checks give one observation per axe violation and per layout defect; the visual diff and passed checks none", () => {
    const validation: ValidationReport = {
      greenRatio: 0,
      flakyCount: 0,
      results: [
        { test: "ui-checks · accessibility (axe) · 375px", status: "failed", error: failed(["image-alt (critical): Images must have alternate text — img.hero", "color-contrast (serious): Elements must meet contrast — .muted"]) },
        { test: "ui-checks · layout defects · 768px", status: "failed", error: failed(['clipped-text div > p: cut by 12px "Long title"']) },
        { test: "ui-checks · visual diff · 1440px", status: "failed", error: failed(["something"]) },
        { test: "ui-checks · layout defects · 1440px", status: "passed" },
        { test: "a generated case", status: "failed", error: failed(["not a ui check"]) },
      ],
    };
    const obs = collectObservations({ url: URL, validation });
    expect(obs.map((o) => [o.kind, o.severity, o.title])).toEqual([
      ["a11y-violation", "high", "Accessibility: image-alt (critical): Images must have alternate text at 375px"],
      ["a11y-violation", "medium", "Accessibility: color-contrast (serious): Elements must meet contrast at 375px"],
      ["layout-defect", "medium", 'Layout: clipped-text div > p: cut by 12px "Long title" at 768px'],
    ]);
    expect(obs[2]).toMatchObject({ page: PAGE, repro: [`Open ${PAGE} in a 768px wide viewport`], evidence: 'clipped-text div > p: cut by 12px "Long title"' });
  });

  it("the same thing seen twice on a page is one observation", () => {
    const s = { kind: "console-error" as const, page: PAGE, text: "x", repro: [] };
    expect(collectObservations({ url: URL, signals: [s, { ...s, repro: ["later"] }] })).toHaveLength(1);
  });

  it("reads the items of a coloured diff too", () => {
    expect(uiCheckItems(`\u001b[31m+   "a \\"q\\"",\u001b[39m\n\u001b[31m+ ]\u001b[39m`)).toEqual(['a "q"']);
  });
});

describe("observations in the file, summary and report", () => {
  const obs = collectObservations({
    url: URL,
    signals: [{ kind: "console-error", page: PAGE, text: "widget failed", repro: [`Open ${PAGE}`] }],
    deadClicks: [{ page: PAGE, role: "button", name: "Save" }],
  });

  it("the file parses with the exported schema", () => {
    expect(ObservationsFileSchema.parse({ schemaVersion: 1, runId: "r", url: URL, observations: obs }).observations).toHaveLength(2);
    expect(() => ObservationsFileSchema.parse({ schemaVersion: 1, runId: "r", url: URL, observations: [{ ...obs[0], severity: "urgent" }] })).toThrow();
  });

  it("the summary line counts by severity", () => {
    expect(observationsLine(obs)).toBe("Observations: 2 (high 0 · medium 1 · low 1)");
    expect(renderRunSummary({ runDir: "runs/x", observations: obs })).toContain("  Observations: 2 (high 0 · medium 1 · low 1)");
    expect(renderRunSummary({ runDir: "runs/x" }).join("\n")).not.toContain("Observations");
  });

  it("the report lists each with its repro, and says so when there are none", () => {
    const md = renderReportMd({ runId: "r", url: URL, backend: "lib", profile: "p", pageSemantics: "s", elements: [], testCases: [], observations: obs });
    expect(md).toContain("## Observations: 2 (high 0 · medium 1 · low 1)");
    expect(md).toContain("### [medium] Console error: widget failed");
    expect(md).toContain(`  1. Open ${PAGE}`);
    expect(md).toContain('  2. Click button "Save"');
    expect(renderObservationsMd([]).join("\n")).toContain("None:");
  });
});
