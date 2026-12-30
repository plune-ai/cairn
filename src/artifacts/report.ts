import type { AmbiguousFinding, BlockedRequest, ClickEffect, ElementRef, OverlayScope } from "../browser/types.js";
import { scopedLocator, formatOverlays, type OverlayState } from "../observe/overlays.js";
import { DEAD_CLICK_RECHECK_MS, REQUEST_ANSWER_MS, recordedUrl } from "../browser/click-effect.js";
import { norm, type FlowEdge } from "../flow/crawl.js";
import type { TestCase } from "../design/index.js";
import type { JourneyCase } from "../design/schema.js";
import type { CoverageReport } from "../eval/coverage.js";
import type { UnguardedCase } from "../eval/unguarded.js";
import type { OwnerQuestion } from "../design/between.js";
import type { ValidationReport } from "../validate/index.js";
import type { Score } from "../eval/scorers.js";
import { METRIC_LEGEND, dirGlyph } from "../eval/legend.js";
import type { CostReport } from "../llm/cost.js";
import { wasNotSent, type ApiCaseResult } from "../api/runner.js";
import { renderGuardrails, type GuardrailReport } from "../api/guard.js";
import { renderCoverageGate, type ApiCoverageReport, type CoverageGateResult } from "../api/coverage.js";
import { NO_READ_BACK, type ApiScenarioResult } from "../api/scenario-runner.js";
import type { DeciderSummary } from "../decider/types.js";
import type { TriageResult } from "../decider/uses/repair-triage.js";
import type { HealRecord } from "../decider/uses/locator-heal.js";
import { displayPath } from "../agent/summary.js";
import { renderObservationsMd, type ExplorationObservation } from "./observations.js";

/** #224: a click after which Cairn saw no change (outcome `no-effect`), and where; `page` as {@link recordedUrl} writes it. */
export interface DeadClick {
  page: string;
  role: string;
  name?: string;
}

const clickKey = (page: string, role: string, name?: string): string => `${page}\u0000${role}\u0000${name ?? ""}`;

/**
 * The run's dead clicks, once per element and page (exploreStates clicks the same switcher again). An `unknown` click
 * is not one, and neither is a link the crawl followed to another page: its page loaded later than the click was watched.
 */
export function deadClicksOf(clicks: ClickEffect[], edges: FlowEdge[] = []): DeadClick[] {
  const followed = new Set(edges.filter((e) => norm(e.to) !== norm(e.from)).map((e) => clickKey(norm(e.from), e.via.role, e.via.name)));
  const seen = new Set<string>();
  return clicks.flatMap(({ outcome, page, role, name }) => {
    if (outcome !== "no-effect" || followed.has(clickKey(norm(page), role, name))) return [];
    const shown = recordedUrl(page);
    if (seen.has(clickKey(shown, role, name))) return [];
    seen.add(clickKey(shown, role, name));
    return [{ page: shown, role, ...(name !== undefined ? { name } : {}) }];
  });
}

/** Generate a Playwright locator for an element (ref → getByRole). */
export function locatorFor(el: ElementRef & { narrowedBy?: OverlayScope }): string {
  // #225: inside a dialog, found through it; #226: through the row, card or section that tells it apart
  if (el.scope || el.narrowedBy) return scopedLocator(el.scope, el.role, el.name, el.narrowedBy);
  const name = el.name ? `, { name: '${el.name.replace(/'/g, "\\'")}' }` : "";
  return `page.getByRole('${el.role}'${name})`;
}

export interface ReportInput {
  runId: string;
  url: string;
  backend: string;
  profile: string;
  pageSemantics: string;
  elements: ElementRef[];
  testCases: TestCase[];
  validation?: ValidationReport;
  scores?: Score[];
  consoleErrors?: string[];
  /** K7 (#380): an explore run's observations — the section is there whenever this is (absent on design). */
  observations?: ExplorationObservation[];
  /** Per-role cost + tokens (L1-01); rendered as a table when present. */
  cost?: CostReport;
  /** Per-run LLM-call budget usage (L1-04, Box 3) — rendered as a header bullet when present. */
  budget?: { used: number; max: number };
  /** The repair loop bailed early because it stopped making progress (L1-04, Box 2). */
  stoppedEarly?: boolean;
  /** #59: multi-page journey cases (rendered as a section when present). */
  journeys?: JourneyCase[];
  /** #61: coverage view (covered vs observed-but-untested surface). */
  coverage?: CoverageReport;
  /** Designed cases no green test stands behind, and what to do about them; rendered when present. */
  unguarded?: UnguardedCase[];
  unguardedAdvice?: string[];
  /** `--between`: questions only the owner can answer. */
  questions?: OwnerQuestion[];
  /** #61: suggested gap cases (--gaps) — rendered as clearly-marked suggestions. */
  gapCases?: TestCase[];
  /** ADR-0022: tests repair-triage kept out of repair — rendered only when non-empty. */
  notRepaired?: TriageResult[];
  /** ADR-0022: locator replacements proposed to the repair that produced the kept suite — rendered only when non-empty. */
  healed?: HealRecord[];
  /** ADR-0022: an active decider's calls and fallbacks — rendered only when present. */
  decider?: DeciderSummary;
  /** #224: clicks Cairn saw no change after — the section is always there, empty when there are none (lib backend). */
  deadClicks?: DeadClick[];
  /** #225: the overlays found as states — the section is rendered only when there are some. */
  overlays?: OverlayState[];
  /** #226: elements nothing told apart from others like it, not clicked — the section is rendered only when there are some. */
  ambiguous?: AmbiguousFinding[];
  /** #225 review 3: the write guard of overlay exploration and what it stopped; a note when there was none. */
  overlayGuard?: { guard: "network" | "none"; blocked: BlockedRequest[]; note?: string };
}

/** A pipe in an element's name or a URL must not split a table row. */
const cell = (s: string): string => s.replace(/\|/g, "\\|");

function mark(status: string): string {
  return status === "passed" ? "✓" : status === "flaky" ? "~" : "✗";
}

/** Human-readable Markdown run report: semantics, elements+selectors, cases, validation. */
export function renderReportMd(r: ReportInput): string {
  const lines: string[] = ["# QA Explorer — run report", ""];
  lines.push(`- **URL:** ${r.url}`);
  lines.push(`- **Run ID:** ${r.runId}`);
  lines.push(`- **Backend:** ${r.backend} · **Profile:** ${r.profile}`);
  lines.push(`- **Purpose:** ${r.pageSemantics}`);
  if (r.validation) {
    lines.push(
      `- **Validation:** ${Math.round(r.validation.greenRatio * 100)}% green (flaky: ${r.validation.flakyCount})`,
    );
  }
  if (r.budget) {
    const remaining = Math.max(0, r.budget.max - r.budget.used);
    lines.push(`- **LLM calls:** ${r.budget.used} / ${r.budget.max} (${remaining} remaining — cost guardrail)`);
  }
  if (r.stoppedEarly) {
    lines.push("- **⚠ Repair:** stopped early — no progress across attempts (best-so-far suite kept)");
  }
  lines.push("");

  if (r.notRepaired && r.notRepaired.length > 0) {
    lines.push(
      `## Not repaired — likely an app bug or a broken environment (${r.notRepaired.length})`,
      "",
      "The decision layer judged these failures confidently enough to keep them out of repair: check the application or the environment, not the test.",
      "",
      "| test | category | confidence |",
      "|---|---|---|",
    );
    for (const t of r.notRepaired) lines.push(`| ${t.test} | ${t.category} | ${t.confidence.toFixed(2)} |`);
    lines.push("");
  }

  if (r.healed && r.healed.length > 0) {
    lines.push(
      `## Locators healed (${r.healed.length})`,
      "",
      "The repair was offered these replacements: picked by the decision layer, matched exactly once on the page. Check that each test still targets what its case means.",
      "",
      "| test | was | now | confidence |",
      "|---|---|---|---|",
    );
    for (const h of r.healed) lines.push(`| ${cell(h.test)} | \`${cell(h.from)}\` | \`${cell(h.to)}\` | ${h.confidence.toFixed(2)} |`);
    lines.push("");
  }

  if (r.scores && r.scores.length > 0) {
    lines.push(
      "## Metrics (scores)",
      "",
      "↑ higher is better · ↓ lower is better · judge = scored by an LLM, the rest are computed from run data.",
      "",
      "| metric | value | meaning |",
      "|---|---|---|",
    );
    for (const s of r.scores) {
      const meta = METRIC_LEGEND[s.name]; // unknown metric → no glyph, empty meaning (graceful)
      const glyph = dirGlyph(s.name);
      const name = `${s.name}${glyph ? ` ${glyph}` : ""}${meta?.kind === "judge" ? " (judge)" : ""}`;
      const value = `${s.value.toFixed(2)}${s.comment ? ` — ${s.comment}` : ""}`;
      lines.push(`| ${name} | ${value} | ${meta?.blurb ?? ""} |`);
    }
    lines.push("");
  }

  if (r.cost && r.cost.perRole.length > 0) {
    lines.push(
      "## Cost (per role)",
      "",
      "| role | model(s) | calls | input tok | output tok | cost (USD) |",
      "|---|---|---|---|---|---|",
    );
    for (const c of r.cost.perRole) {
      const usd = c.costUsd === null ? "—" : `$${c.costUsd.toFixed(4)}`;
      lines.push(`| ${c.role} | ${c.models.join(", ")} | ${c.calls} | ${c.inputTokens} | ${c.outputTokens} | ${usd} |`);
    }
    const total = r.cost.totalCostUsd === null ? "— (some prices unknown)" : `$${r.cost.totalCostUsd.toFixed(4)}`;
    lines.push(`| **total** |  |  |  | ${r.cost.totalTokens} | ${total} |`, "");
  }

  if (r.decider) {
    const d = r.decider;
    lines.push(
      "## Decision layer",
      "",
      `- **Provider:** ${d.provider} · model ${d.model}`,
      // Decisions asked = answered + fallbacks; only the answered ones reached the server (DECIDER_MAX_CALLS bounds them).
      `- **Decisions:** ${d.calls} · **answered:** ${d.calls - d.fallbacks.length} · **fallbacks:** ${d.fallbacks.length}` +
        `${d.fallbacks.length ? " (the current path ran instead)" : ""}`,
    );
    const grouped = new Map<string, number>();
    for (const f of d.fallbacks) grouped.set(`${f.use} — ${f.reason}`, (grouped.get(`${f.use} — ${f.reason}`) ?? 0) + 1);
    for (const [k, n] of grouped) lines.push(`  - ${k} (×${n})`);
    lines.push("");
  }

  if (r.consoleErrors && r.consoleErrors.length > 0) {
    lines.push(`## Page JS errors (${r.consoleErrors.length})`, "");
    for (const e of r.consoleErrors.slice(0, 20)) lines.push(`- ${e}`);
    lines.push("");
  }

  if (r.observations) lines.push(...renderObservationsMd(r.observations));

  const dead = r.deadClicks ?? [];
  if (r.backend === "cli") lines.push("## Dead clicks", "", "Not recorded on the cli backend.", "");
  else if (dead.length === 0) {
    lines.push("## Dead clicks (0)", "", `None: Cairn saw a change within ${DEAD_CLICK_RECHECK_MS} ms of every click it could judge.`, "");
  } else {
    lines.push(
      `## Dead clicks (${dead.length})`,
      "",
      `Cairn saw no change within ${DEAD_CLICK_RECHECK_MS} ms of each click below — check it by hand.`,
      `It cannot see: a server-side effect whose request got no answer within ${REQUEST_ANSWER_MS} ms or went to another ` +
        "origin, a change that comes later than that, a change inside an iframe or drawn on a canvas, and a change of " +
        "style alone (a colour, an animation).",
      "",
      "| page | element |",
      "|---|---|",
    );
    for (const d of dead) lines.push(`| ${cell(d.page)} | ${cell(`${d.role}${d.name !== undefined ? ` "${d.name}"` : ""}`)} |`);
    lines.push("");
  }

  if (r.ambiguous && r.ambiguous.length > 0) {
    lines.push(
      `## Ambiguous elements (${r.ambiguous.length})`,
      "",
      "Cairn found several visible elements with the same role and name and nothing to tell them apart — no named row, card, section or list item around them. It did not click them (a blind first one could be the wrong element behind a green test).",
      "Two buttons with the same accessible name and no difference between them are often a real accessibility problem too: a screen-reader user cannot tell them apart. Give each a distinguishing name or put it in a named container.",
      "",
      "| page | element | how many |",
      "|---|---|---|",
    );
    for (const a of r.ambiguous) {
      lines.push(`| ${cell(a.page)} | ${cell(`${a.role}${a.name !== undefined ? ` "${a.name}"` : ""}${a.scope ? ` in ${a.scope.role}${a.scope.name ? ` "${a.scope.name}"` : ""}` : ""}`)} | ${a.count} |`);
    }
    lines.push("");
  }

  if (r.overlays && r.overlays.length > 0) {
    lines.push(`## Overlays (${r.overlays.length})`, "", "Dialogs, drawers, menus and wizards found as states: what opens each, what is in it, how it closes.", "");
    lines.push("```", formatOverlays(r.overlays), "```", "");
  }
  if (r.overlayGuard?.note) lines.push(`Overlay exploration: ${r.overlayGuard.note}.`, "");
  if (r.overlayGuard && r.overlayGuard.blocked.length > 0) {
    // #225 review 3: what the write guard stopped while overlays were explored — nothing of it reached the server.
    // #225 review 5: it goes by the method alone, so this does not say each one was a write.
    lines.push(`### Requests stopped while exploring overlays (${r.overlayGuard.blocked.length})`, "");
    lines.push(
      "Each request below was stopped before it left the browser that presses, because its method is not GET, HEAD or OPTIONS. A stopped request is not necessarily a write: an app may also read through POST, and what depends on the answer was then not there to explore.",
      "",
    );
    lines.push("| method | path | pressed before it | times |", "|---|---|---|---|");
    for (const b of r.overlayGuard.blocked) {
      const pressed = b.pressed ? `${b.pressed.role}${b.pressed.name ? ` "${b.pressed.name}"` : ""}` : "—";
      lines.push(`| ${b.method} | ${cell(b.path)} | ${cell(pressed)} | ${b.count} |`);
    }
    lines.push("");
  }

  const interactive = r.elements.filter((e) => e.interactive);
  lines.push(`## Interactive elements (${interactive.length})`, "");
  lines.push("| ref | role | name | Playwright locator |", "|---|---|---|---|");
  for (const e of interactive) {
    lines.push(`| ${e.ref} | ${e.role} | ${e.name ?? ""} | \`${locatorFor(e)}\` |`);
  }
  lines.push("");

  if (r.unguarded?.length) {
    lines.push(`## Not guarded: ${r.unguarded.length} of ${r.testCases.length} designed cases`, "");
    lines.push("No green test stands behind these: if one of them breaks, no green test here will turn red.", "");
    for (const u of r.unguarded) lines.push(`- ${u.title} (${u.why})`);
    if (r.unguardedAdvice?.length) lines.push("", "What to do:", ...r.unguardedAdvice.map((a) => `- ${a}`));
    lines.push("");
  }
  if (r.questions?.length) {
    lines.push(`## Questions for the owner (${r.questions.length})`, "", "Nobody gave the right answer to these. Where a test is named, it passed and the tests of the other answers failed on their checks: that is what the app does today, not proof that it is right. When the answer is another one, change the test and report the defect.", "");
    for (const q of r.questions) {
      lines.push(`- ${q.question}`, `  - ${q.behaviour}`);
      lines.push(q.guardedBy ? `  - Today: ${q.today} Its test "${q.guardedBy}" passed and now guards it; not confirmed.` : `  - No test guards this${q.notSettled ? `: ${q.notSettled}` : ""}.`);
      for (const o of q.ruledOut ?? []) lines.push(`  - Not today: ${o.answer} Its test failed on: ${o.failedOn}`);
    }
    lines.push("");
  }

  lines.push(`## Test cases (${r.testCases.length})`, "");
  const statusByTitle = new Map((r.validation?.results ?? []).map((x) => [x.test, x.status]));
  for (const tc of r.testCases) {
    const st = statusByTitle.get(tc.title);
    lines.push(`### ${tc.id} · [${tc.priority} · ${tc.technique}] ${tc.title}${st ? ` — ${mark(st)}` : ""}`);
    if (tc.preconditions.length) lines.push(`- Preconditions: ${tc.preconditions.join("; ")}`);
    for (const s of tc.steps) lines.push(`- ${s}`);
    lines.push(`- ⇒ ${tc.expected}`);
    if (tc.elementRefs.length) lines.push(`- refs: ${tc.elementRefs.join(", ")}`);
    lines.push("");
  }

  // #61: coverage gap-analysis — covered vs observed-but-untested, grouped by page.
  if (r.coverage) {
    const c = r.coverage;
    lines.push(`## Coverage (${c.covered}/${c.observed} interactive elements — ${Math.round(c.ratio * 100)}%)`, "");
    if (c.untestedEdges.length > 0) {
      lines.push(`- **Untested transitions:** ${c.untestedEdges.length}`);
      for (const e of c.untestedEdges) lines.push(`  - ${e.from} → ${e.to} (via ${e.via.role} "${e.via.name ?? ""}")`);
      lines.push("");
    }
    for (const p of c.byPage) {
      if (p.gaps.length === 0) continue;
      lines.push(`### Untested on ${p.url} (${p.covered}/${p.observed} covered)`, "");
      lines.push("| ref | role | name | why it matters |", "|---|---|---|---|");
      for (const g of p.gaps) lines.push(`| ${g.ref} | ${g.role} | ${g.name ?? ""} | ${g.why} |`);
      lines.push("");
    }
  }

  // #61: suggested cases to close the top gaps (only with --gaps) — clearly marked as suggestions.
  if (r.gapCases && r.gapCases.length > 0) {
    lines.push(`## Suggested gap cases (${r.gapCases.length}) — SUGGESTIONS, review before adopting`, "");
    for (const tc of r.gapCases) {
      lines.push(`### ${tc.id} · [${tc.priority} · ${tc.technique}] ${tc.title}`);
      for (const s of tc.steps) lines.push(`- ${s}`);
      lines.push(`- ⇒ ${tc.expected}`);
      if (tc.elementRefs.length) lines.push(`- refs: ${tc.elementRefs.join(", ")}`);
      lines.push("");
    }
  }

  // #59: multi-page user journeys (only present on a --flow run).
  if (r.journeys && r.journeys.length > 0) {
    lines.push(`## User journeys (${r.journeys.length}) — multi-page`, "");
    for (const j of r.journeys) {
      lines.push(`### ${j.id} · [${j.priority} · ${j.technique}] ${j.title}`);
      if (j.preconditions.length) lines.push(`- Preconditions: ${j.preconditions.join("; ")}`);
      for (const s of j.steps) {
        const refs = s.elementRefs.length ? ` [refs: ${s.elementRefs.join(", ")}]` : "";
        lines.push(`- (${s.page}) ${s.action}${refs}`);
      }
      lines.push(`- ⇒ ${j.expected}`, "");
    }
  }
  return lines.join("\n");
}

/** C1-04 / API-4 (#134): `cairn api` run report — sibling of {@link renderReportMd} for the api modality. */
export interface ApiReportInput {
  runId: string;
  /** The base URL the cases were run against. */
  baseUrl: string;
  /** The OpenAPI spec source (path or URL). */
  source: string;
  results: ApiCaseResult[];
  /** Endpoints in the ingested spec covered by the run. */
  endpointCount: number;
  evidencePath: string;
  /** API-6 (#136): spec-vs-tested coverage (playswag-style) — rendered as a gaps section when present. */
  coverage?: ApiCoverageReport;
  /** #197: the `--min-coverage` verdict, when the flag was given. */
  coverageGate?: CoverageGateResult;
  /** API-9 (#146): multi-endpoint scenario chains — rendered as a section only when non-empty. */
  scenarios?: ApiScenarioResult[];
  /** #196: request-guardrail summary (executed / skipped / blocked, budget used). */
  guardrails?: GuardrailReport;
}

/** Human-readable Markdown run report for `cairn api`: per-operation pass/fail + evidence link. */
export function renderApiReportMd(r: ApiReportInput): string {
  const sent = r.results.filter((x) => !wasNotSent(x));
  const passed = sent.filter((x) => x.passed).length;
  const lines: string[] = ["# QA Explorer — API run report", ""];
  lines.push(`- **Base URL:** ${r.baseUrl}`);
  lines.push(`- **Spec:** ${r.source}`);
  lines.push(`- **Run ID:** ${r.runId}`);
  lines.push(`- **Operations:** ${passed}/${sent.length} passed · ${r.endpointCount} endpoint(s) covered`);
  lines.push(`- **Evidence:** ${displayPath(r.evidencePath)}`);
  lines.push("");

  lines.push(`## Operations (${r.results.length})`, "");
  lines.push("| status | method | url | expected | got |", "|---|---|---|---|---|");
  for (const x of r.results) {
    const got = x.skipped ? `skipped: ${x.skipped}` : x.blocked ? `blocked: ${x.blocked}` : x.error ? `error: ${x.error}` : String(x.response?.status ?? "—");
    lines.push(`| ${wasNotSent(x) ? "⊘" : x.passed ? "✓" : "✗"} | ${x.method} | ${x.url} | ${x.expectedStatus} | ${got} |`);
  }
  lines.push("");

  // API-9 (#146): per-scenario pass/fail, each step's own row (mirrors the Operations table above).
  if (r.scenarios && r.scenarios.length > 0) {
    const ranScenarios = r.scenarios.filter((s) => !s.skipped);
    const scenariosPassed = ranScenarios.filter((s) => s.passed).length;
    lines.push(`## Scenarios (${scenariosPassed}/${ranScenarios.length} passed)`, "");
    for (const s of r.scenarios) {
      lines.push(`### ${s.skipped ? "⊘" : s.passed ? "✓" : "✗"} ${s.name}`, "");
      lines.push("| status | method | url | expected | got |", "|---|---|---|---|---|");
      for (const step of s.steps) {
        const got = step.skipped ? `skipped: ${step.skipped}` : step.error ? step.error : String(step.response?.status ?? "—");
        lines.push(`| ${wasNotSent(step) ? "⊘" : step.passed ? "✓" : "✗"} | ${step.method} | ${step.url || "—"} | ${step.expectedStatus} | ${got} |`);
      }
      lines.push("");
      const notes = [...s.steps.flatMap((step) => (step.warnings ?? []).map((w) => `${step.name}: ${w}`)), ...(s.noReadBack ? [NO_READ_BACK] : [])];
      if (notes.length) lines.push(...notes.map((n) => `- ⚠ ${n}`), "");
    }
  }

  // API-6 (#136): spec-vs-tested coverage (playswag-style) — gaps only; covered ops need no row.
  if (r.coverage) {
    const c = r.coverage;
    lines.push(`## Coverage (${c.coveredCount}/${c.endpointCount} endpoint(s) — ${Math.round(c.ratio * 100)}%)`, "");
    const gaps = c.endpoints.filter((e) => e.status !== "covered");
    if (gaps.length > 0) {
      lines.push("| status | method | path | operationId | tested | missing |", "|---|---|---|---|---|---|");
      for (const e of gaps) {
        const missing = e.declaredStatuses.filter((s) => !e.testedStatuses.includes(s)).join(", ");
        const dep = e.deprecated ? " (deprecated)" : "";
        lines.push(
          `| ${e.status === "partial" ? "⚠ partial" : "✗ uncovered"} | ${e.method} | ${e.path}${dep} | ${e.operationId ?? ""} | ${e.testedStatuses.join(", ") || "—"} | ${missing} |`,
        );
      }
      lines.push("");
    }
  }
  // #197: the --min-coverage verdict with n / N, the percentage and the operations that are not counted.
  if (r.coverageGate) {
    lines.push(...renderCoverageGate(r.coverageGate).map((l) => (l.startsWith("=== ") ? `## ${l.slice(4, -4)}` : l)), "");
  }
  // #196: what the request guardrails did (executed / skipped by reason / blocked, budget used).
  if (r.guardrails) lines.push(...renderGuardrails(r.guardrails).map((l) => (l === "=== Guardrails ===" ? "## Guardrails" : l)), "");
  return lines.join("\n");
}
