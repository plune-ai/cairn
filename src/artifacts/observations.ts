import { z } from "zod";
import type { PageSignal } from "../browser/types.js";
import { DEAD_CLICK_RECHECK_MS, recordedUrl } from "../browser/click-effect.js";
import { UI_CHECKS_PREFIX } from "../codegen/ui-checks.js";
import type { ValidationReport } from "../validate/index.js";
import type { DeadClick } from "./report.js";

/**
 * K7 (#380, ADR-0029): exploration observations. What Cairn saw go wrong while it walked the app, kept apart from the
 * cases: an observation never becomes a case and never makes the suite red. Written to `runs/<id>/observations.json`.
 */
export const OBSERVATIONS_FILE = "observations.json";

export const ObservationKindSchema = z.enum(["console-error", "page-error", "request-failed", "dead-click", "layout-defect", "a11y-violation"]);
export const ObservationSeveritySchema = z.enum(["low", "medium", "high"]);

export const ExplorationObservationSchema = z.object({
  kind: ObservationKindSchema,
  severity: ObservationSeveritySchema,
  /** One line for a list: what went wrong. */
  title: z.string(),
  /** The page it happened on (query values hidden). */
  page: z.string(),
  /** The steps Cairn took to get there, from opening the page. */
  repro: z.array(z.string()),
  /** What was measured: the console line, the request and its status, the axe rule, the layout defect. */
  evidence: z.string(),
});

/** The whole `observations.json`. */
export const ObservationsFileSchema = z.object({
  schemaVersion: z.literal(1),
  runId: z.string(),
  url: z.string(),
  observations: z.array(ExplorationObservationSchema),
});

export type ObservationKind = z.infer<typeof ObservationKindSchema>;
export type ObservationSeverity = z.infer<typeof ObservationSeveritySchema>;
export type ExplorationObservation = z.infer<typeof ExplorationObservationSchema>;
export type ObservationsFile = z.infer<typeof ObservationsFileSchema>;

/**
 * The severity rule (ADR-0029). high: the page broke (an uncaught error, a 5xx answer, a critical axe violation).
 * medium: something failed that a user may notice (a console error, a request with no answer, a layout defect, a
 * serious axe violation). low: worth a look, often by design (a 4xx answer, a click with no visible change, a moderate
 * or minor axe violation).
 */
export function severityOf(o: { kind: ObservationKind; status?: number; impact?: string }): ObservationSeverity {
  switch (o.kind) {
    case "page-error":
      return "high";
    case "request-failed":
      return o.status === undefined ? "medium" : o.status >= 500 ? "high" : "low";
    case "console-error":
    case "layout-defect":
      return "medium";
    case "a11y-violation":
      return o.impact === "critical" ? "high" : o.impact === "serious" ? "medium" : "low";
    case "dead-click":
      return "low";
  }
}

const clip = (s: string, n = 120): string => {
  const line = s.replace(/\s+/g, " ").trim();
  return line.length > n ? `${line.slice(0, n - 1)}…` : line;
};
const named = (role: string, name?: string): string => `${role}${name ? ` "${name}"` : ""}`;

const SIGNAL_TITLE: Record<PageSignal["kind"], string> = { "console-error": "Console error", "page-error": "Uncaught error", "request-failed": "Request failed" };

function fromSignals(signals: PageSignal[]): ExplorationObservation[] {
  return signals.map((s) => ({
    kind: s.kind,
    severity: severityOf(s),
    title: `${SIGNAL_TITLE[s.kind]}: ${clip(s.text)}`,
    page: s.page,
    repro: s.repro.length ? s.repro : [`Open ${s.page}`],
    evidence: s.text,
  }));
}

function fromDeadClicks(dead: DeadClick[]): ExplorationObservation[] {
  return dead.map((d) => ({
    kind: "dead-click",
    severity: severityOf({ kind: "dead-click" }),
    title: `Click on ${named(d.role, d.name)} changed nothing`,
    page: d.page,
    repro: [`Open ${d.page}`, `Click ${named(d.role, d.name)}`],
    evidence: `no change seen within ${DEAD_CLICK_RECHECK_MS} ms of the click`,
  }));
}

/**
 * The items a failed UI check listed: its `expect(list).toEqual([])` prints each one as a `+   "…",` line of the diff.
 * ponytail: reads Playwright's diff text; a structured attachment from the spec is the upgrade if that format moves.
 */
export function uiCheckItems(error: string): string[] {
  const out: string[] = [];
  // colour codes first, when a run left them on
  for (const m of error.replace(/\u001b\[\d+m/g, "").matchAll(/^\+\s+("(?:[^"\\]|\\.)*"),?\s*$/gm)) {
    try {
      out.push(JSON.parse(m[1]!) as string);
    } catch {
      out.push(m[1]!.slice(1, -1));
    }
  }
  return out;
}

function fromUiChecks(validation: ValidationReport | undefined, url: string): ExplorationObservation[] {
  const page = recordedUrl(url);
  return (validation?.results ?? []).flatMap((r) => {
    if (!r.test.startsWith(UI_CHECKS_PREFIX) || r.status === "passed" || !r.error) return [];
    const axe = r.test.includes("accessibility (axe)");
    if (!axe && !r.test.includes("layout defects")) return []; // the visual diff is a comparison, not a defect found
    const width = /· (\d+)px/.exec(r.test)?.[1];
    const repro = [`Open ${page}${width ? ` in a ${width}px wide viewport` : ""}`];
    return uiCheckItems(r.error).map((item): ExplorationObservation => {
      if (axe) {
        const [, rule, impact] = /^(\S+) \((\w+)\)/.exec(item) ?? [];
        return { kind: "a11y-violation", severity: severityOf({ kind: "a11y-violation", impact }), title: `Accessibility: ${clip(item.split(" — ")[0] ?? rule ?? item)}${width ? ` at ${width}px` : ""}`, page, repro, evidence: item };
      }
      return { kind: "layout-defect", severity: severityOf({ kind: "layout-defect" }), title: `Layout: ${clip(item)}${width ? ` at ${width}px` : ""}`, page, repro, evidence: item };
    });
  });
}

const RANK: Record<ObservationSeverity, number> = { high: 0, medium: 1, low: 2 };

/** Every observation of an explore run, once each (same kind, page and evidence), most severe first. */
export function collectObservations(i: { signals?: PageSignal[]; deadClicks?: DeadClick[]; validation?: ValidationReport; url: string }): ExplorationObservation[] {
  const seen = new Set<string>();
  const all = [...fromSignals(i.signals ?? []), ...fromDeadClicks(i.deadClicks ?? []), ...fromUiChecks(i.validation, i.url)].filter((o) => {
    const key = `${o.kind}\u0000${o.page}\u0000${o.evidence}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return all.sort((a, b) => RANK[a.severity] - RANK[b.severity]);
}

/** `Observations: N (high H · medium M · low L)` — the run summary's line. */
export function observationsLine(obs: ExplorationObservation[]): string {
  const n = (s: ObservationSeverity): number => obs.filter((o) => o.severity === s).length;
  return `Observations: ${obs.length} (high ${n("high")} · medium ${n("medium")} · low ${n("low")})`;
}

/** The report section: every observation with its repro. */
export function renderObservationsMd(obs: ExplorationObservation[]): string[] {
  const lines = [`## ${observationsLine(obs)}`, ""];
  if (obs.length === 0) return [...lines, "None: no console error, failed request, dead click or UI-check defect was seen.", ""];
  lines.push(`Possible bugs Cairn saw while exploring. They are not test cases and do not fail the suite. All of them: ${OBSERVATIONS_FILE}.`, "");
  for (const o of obs) {
    lines.push(`### [${o.severity}] ${o.title}`, `- Kind: ${o.kind} · Page: ${o.page}`, `- Evidence: \`${o.evidence.replace(/`/g, "'")}\``, "- Repro:");
    o.repro.forEach((s, k) => lines.push(`  ${k + 1}. ${s}`));
    lines.push("");
  }
  return lines;
}
