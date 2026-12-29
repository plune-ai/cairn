import { join } from "node:path";
import type { ValidationReport } from "../validate/index.js";
import { executionReceipt } from "../validate/receipt.js";
import type { CostReport } from "../llm/cost.js";
import { ARTIFACT_SCHEMA_VERSION, type RunMode } from "../artifacts/contract.js";
import { observationsLine, type ExplorationObservation } from "../artifacts/observations.js";

/**
 * Normalize a path for DISPLAY (console/report) to forward slashes. `resolve()`/`join()` produce
 * `\` on Windows, so a printed `runs\<id>` differs from the `runs/<id>` a mac/linux user sees and is
 * awkward to copy-paste back into a command. Forward slashes are valid on all three platforms.
 * Display-only — never use this to build a path that hits the filesystem.
 */
export function displayPath(p: string): string {
  return p.replace(/\\/g, "/");
}

/** What of the per-run LLM-call budget was consumed (L1-04, Box 3). */
export interface BudgetReport {
  used: number;
  max: number;
}

/** C1-04 / API-4 (#134): `cairn api` run counters, rendered alongside web-run validation. */
export interface ApiRunSummary {
  passed: number;
  total: number;
  /** Endpoints in the ingested spec covered by the run (API-1's endpoint count). */
  endpointCount: number;
  /** Where the per-case request/response evidence was written. */
  evidencePath: string;
}

export interface RunSummaryInput {
  /** Where the artifacts landed (runs/<id>). */
  runDir: string;
  validation?: ValidationReport;
  cost?: CostReport;
  budget?: BudgetReport;
  /** K2 (ADR-0025): the repair's share of the calls: diff diagnosis + repair attempts, used / max. K8 (ADR-0028):
   * with the quarantined tests that took no call. */
  repair?: BudgetReport & { quarantined?: number };
  testCaseCount?: number;
  /** K7 (#380): an explore run's observations → `Observations: N (high H · medium M · low L)`. */
  observations?: ExplorationObservation[];
  /** The repair loop bailed early because it stopped making progress (Box 2). */
  stoppedEarly?: boolean;
  /** The run ended on a failure path → only partial artifacts were produced (Box 1/3). */
  partial?: boolean;
  /** A free-form note (e.g. the degrade reason) appended to the summary. */
  note?: string;
  /** `cairn api` run counters (API-4) — mutually exclusive with `validation` (web runs). */
  api?: ApiRunSummary;
}

/** 80% of the budget → warn the user the run is close to the cost guardrail. */
const BUDGET_WARN_RATIO = 0.8;

/**
 * Render the final, non-maintainer-friendly run summary as lines (L1-04, Box 4):
 * pass/fail counts, per-role cost+tokens (#6), CallBudget used, and the artifact path.
 * Pure — shared by the CLI, the library, and the failure path.
 */
export function renderRunSummary(s: RunSummaryInput): string[] {
  const lines: string[] = [s.partial ? "=== Run summary (partial) ===" : "=== Run summary ==="];

  if (s.validation) {
    const r = s.validation.results;
    const passed = r.filter((x) => x.status === "passed").length;
    const failed = r.filter((x) => x.status === "failed").length;
    const flaky = r.filter((x) => x.status === "flaky").length;
    const green = Math.round(s.validation.greenRatio * 100);
    lines.push(`  Tests:     ${passed} passed · ${failed} failed · ${flaky} flaky (${green}% green)`);
    // #389: said only when there is something to say, so a clean run reads as before
    const receipt = executionReceipt(s.validation);
    const classes = Object.entries(receipt.failures).map(([c, n]) => `${n} ${c}`);
    if (classes.length) lines.push(`  Failures:  ${classes.join(" · ")}`);
    const broken = r.filter((x) => x.notLoaded);
    for (const b of broken) lines.push(`  ✗ ${b.test}: ${b.error}`); // #406
    if (broken.length) lines.push("  ⚠ no test ran: Playwright runs none while a spec file does not load");
    else if (receipt.incomplete) lines.push(`  ⚠ ${receipt.incomplete} test(s) did not run to a result in every run: not counted as passed`);
    const { onRetry, withoutAssertion = 0, withoutReadBack = 0 } = receipt.weakPasses;
    if (onRetry || withoutAssertion || withoutReadBack) {
      const unread = withoutReadBack ? ` · ${withoutReadBack} with a write not read back` : "";
      lines.push(`  ⚠ weak passes: ${withoutAssertion} without an assertion · ${onRetry} on a retry${unread}`);
    }
    // #94 (BORROW-05): point the reviewer at the per-scenario screencasts (.webm + step chapters).
    const casts = s.validation.screencasts?.filter((c) => c.noVideo === undefined); // #341: a blank video was not kept
    if (casts && casts.length > 0) {
      lines.push(`  Screencasts: ${casts.length} .webm recorded → ${displayPath(join(s.runDir, "screencasts"))}/`);
    }
  }
  if (s.api) {
    lines.push(`  Operations: ${s.api.passed}/${s.api.total} passed · ${s.api.endpointCount} endpoint(s) covered`);
    lines.push(`  Evidence:  ${displayPath(s.api.evidencePath)}`);
  }
  if (typeof s.testCaseCount === "number") lines.push(`  Test cases: ${s.testCaseCount}`);
  if (s.observations) lines.push(`  ${observationsLine(s.observations)}`);

  if (s.budget) {
    const remaining = Math.max(0, s.budget.max - s.budget.used);
    lines.push(`  LLM calls: ${s.budget.used} / ${s.budget.max} used · ${remaining} remaining`);
    if (!s.partial && s.budget.max > 0 && s.budget.used / s.budget.max >= BUDGET_WARN_RATIO) {
      lines.push("  ⚠ approaching the LLM-call budget (cost guardrail)");
    }
  }
  if (s.repair) {
    const left = Math.max(0, s.repair.max - s.repair.used);
    const q = s.repair.quarantined ? ` · ${s.repair.quarantined} quarantined (no calls)` : "";
    lines.push(`  Repair:    ${s.repair.used} / ${s.repair.max} LLM calls (diff diagnosis + repair attempts) · ${left} left${q}`);
  }
  if (s.cost) {
    const usd = s.cost.totalCostUsd === null ? "$— (some prices unknown)" : `$${s.cost.totalCostUsd.toFixed(4)}`;
    lines.push(`  Cost:      ${s.cost.totalTokens} tokens · ${usd}`);
  }
  if (s.stoppedEarly) lines.push("  ⚠ stopped early: no progress across repair attempts");
  if (s.note) lines.push(`  ${s.note}`);
  lines.push(`  Artifacts: ${displayPath(s.runDir)}`);
  return lines;
}

export type RunErrorKind = "navigation" | "session" | "budget" | "config" | "llm-timeout" | "unknown";

export interface RunErrorInfo {
  kind: RunErrorKind;
  /** A one-line, user-facing description. Session, budget and config keep the keyword the TUI classifier
   * (tui/hooks/use-runner.ts) sorts by; llm-timeout the TUI takes from this function itself (#194). */
  line: string;
  /** An actionable next step (e.g. where the partial results were saved). */
  hint: string;
  /** The error's own first line, untouched — what a wrong `kind` must never erase (#181). */
  detail: string;
}

/**
 * Classify a thrown run error into a friendly {kind, line, hint} (L1-04, Box 1/3) so the user
 * sees a readable message + actionable next step instead of a raw stack trace.
 */
export function classifyRunError(
  err: unknown,
  ctx: { sessionName?: string; runDir?: string } = {},
): RunErrorInfo {
  const raw = err instanceof Error ? err.message : String(err);
  const first = (raw.split(/\r?\n/)[0] ?? "").trim();
  const m = first.toLowerCase();
  const where = ctx.runDir ? ` Partial results saved to ${displayPath(ctx.runDir)}.` : "";

  // #181: the per-step LLM timeout (`timeoutInvoke`) says "timed out" too. Its own signature goes first, so the
  // navigation branch below cannot file a slow model as a page that could not load.
  if (m.includes("llm step timed out")) {
    return {
      kind: "llm-timeout",
      line: "An LLM step timed out — the model provider was too slow to answer.",
      // No provider names in this one line; the full message, with its profile advice, stays in `detail`. The TUI
      // asks this function first (#194), so its keyword sort no longer takes the advice for a missing API key.
      hint: `Try a faster routing (e.g. --routing volume-fast), or raise STEP_TIMEOUT_MS.${where}`,
      detail: first,
    };
  }
  if (m.includes("budget") || m.includes("call cap") || m.includes("callbudget")) {
    return {
      kind: "budget",
      line: "Call budget reached — the run hit the cost guardrail and stopped early.",
      hint: `Increase maxLlmCalls if this is expected, or check for a loop.${where}`,
      detail: first,
    };
  }
  if (
    m.includes("storagestate") ||
    m.includes("session") ||
    m.includes("expired") ||
    m.includes("login") ||
    m.includes("sign in")
  ) {
    return {
      kind: "session",
      line: "The login session looks expired or missing.",
      hint: `Re-capture it: cairn session capture --url <loginUrl>${ctx.sessionName ? ` --name ${ctx.sessionName}` : ""}.${where}`,
      detail: first,
    };
  }
  if (
    m.includes("api key") ||
    m.includes("api_key") ||
    m.includes("apikey") ||
    (m.includes("anthropic") && m.includes("required")) ||
    (m.includes("openrouter") && m.includes("required"))
  ) {
    return {
      kind: "config",
      line: "An API key looks missing or invalid.",
      hint: `Set ANTHROPIC_API_KEY / OPENROUTER_API_KEY in your environment.${where}`,
      detail: first,
    };
  }
  if (
    m.includes("timeout") ||
    m.includes("timed out") ||
    m.includes("navigation") ||
    m.includes("net::err") ||
    m.includes("could not load") ||
    m.includes("could not reach") ||
    m.includes("page.goto") ||
    m.includes("err_name_not_resolved")
  ) {
    return {
      kind: "navigation",
      line: first.startsWith("Could not") ? first : "Could not load the page (navigation failed or timed out).",
      hint: `Check the URL is correct and reachable, then try again.${where}`,
      detail: first,
    };
  }
  return { kind: "unknown", line: first || "The run failed.", hint: `See the message above.${where}`, detail: first };
}

export interface PartialReportInput {
  runId: string;
  url: string;
  /** Which kind of run failed. Optional only because a caller might not know it; pass it when you do. */
  mode?: RunMode;
  error: string;
  /** The error's own first line, kept beside the friendly `error` so a wrong classification never erases the cause. */
  errorDetail?: string;
  cost?: CostReport;
  budget?: BudgetReport;
}

/** Build the report.json payload for a failed/partial run (L1-04, Box 1/3). Pure. */
export function partialReportPayload(i: PartialReportInput): Record<string, unknown> {
  return {
    // A partial artifact is still an artifact someone parses — it carries the same version and kind
    // as a complete one, so a reader can tell what it is holding before deciding it is unusable.
    schemaVersion: ARTIFACT_SCHEMA_VERSION,
    runId: i.runId,
    url: i.url,
    ...(i.mode ? { mode: i.mode } : {}),
    partial: true,
    error: i.error,
    ...(i.errorDetail ? { errorDetail: i.errorDetail } : {}),
    ...(i.cost ? { cost: i.cost } : {}),
    ...(i.budget ? { budget: i.budget } : {}),
  };
}
