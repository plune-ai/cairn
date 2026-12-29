/**
 * QA Explorer Bot — public library API (Sprint 6: frozen for embedding).
 *
 * Example: import { runDesign, runAutomate, runExploration } from "@plune-ai/cairn";
 * Three entry points: explore (everything), design (cases only), automate (code from cases).
 */
import { readFileSync } from "node:fs";

const pkg = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
) as { version: string };

export const BOT_NAME = "@plune-ai/cairn" as const;
/** Read from package.json at load time — single source of truth, no manual drift. */
export const BOT_VERSION: string = pkg.version;

// Entry points.
export { runExploration, runDesign, runAutomate, runExploreGraph } from "./agent/index.js";
export type {
  ExploreInput,
  ExploreResult,
  DesignResult,
  AutomateResult,
  ExploreDeps,
  ExploreOutcome,
} from "./agent/index.js";

// Environment description: Basic Auth → login → start path (ExploreInput.environment).
export { loadEnvironment, parseEnvironment, applyEnvironment } from "./environment/index.js";
export {
  EnvironmentError,
  EnvironmentConfigError,
  BasicAuthRejectedError,
  LoginFailedError,
  StartPageUnreachableError,
} from "./environment/index.js";
export type { Environment, AppliedEnvironment } from "./environment/index.js";

// #387: the permits file (plune/permits.json) — reader and checks; no run acts on a permit yet.
export { loadPermits, permitRefusal, PERMITS_FILE } from "./knowledge/permits.js";
export type { Permit } from "./knowledge/permits.js";

// Test mailbox + TOTP for browser scenarios (ExploreInput.mailbox; off unless a session is passed).
export { MailboxSession, MailsacProvider, mailsacFromEnv } from "./mailbox/index.js";
export type { MailboxStep, MailboxProvider } from "./mailbox/index.js";
export { mailboxNeed } from "./mailbox/rule.js";
export type { MailboxNeed, MailboxSignal } from "./mailbox/rule.js";
// ADR-0026: measured layout defects (clipped text, overlap, horizontal scroll) on a Playwright page.
export { findLayoutDefects } from "./codegen/ui-checks.js";
export type { LayoutDefect, LayoutDefectKind } from "./codegen/ui-checks.js";
// K7 (#380, ADR-0029): exploration observations — the observations.json format, as zod schemas and types.
export {
  OBSERVATIONS_FILE,
  ObservationsFileSchema,
  ExplorationObservationSchema,
  ObservationKindSchema,
  ObservationSeveritySchema,
  collectObservations,
  severityOf,
  observationsLine,
} from "./artifacts/observations.js";
export type { ObservationsFile, ExplorationObservation, ObservationKind, ObservationSeverity } from "./artifacts/observations.js";
export type { PageSignal } from "./browser/types.js";

// Saved API flows as Playwright fixtures (#230): ExploreInput.apiFlows (design) and runAutomate's apiFlows.
export { loadApiFlows, parseApiFlows, renderFlowFixture, flowChangesData, FLOW_FIXTURE_FILE } from "./api/flows.js";
export type { ApiFlowFile, ApiFlow, FlowStep } from "./api/flows.js";

// Config.
export { loadConfig } from "./config/index.js";
export { resolveConfig } from "./core/index.js";
export type { AppConfig, Role, RolesConfig } from "./config/index.js";
export type { ConfigFlags } from "./core/index.js";

// Cost/token reporting (L1-01, ADR-0011).
export type { CostReport, RoleCost } from "./llm/cost.js";

// Run summary + LLM-call budget surfacing (L1-04, Box 3/4).
export { renderRunSummary } from "./agent/summary.js";
export type { BudgetReport, RunSummaryInput } from "./agent/summary.js";

// Domain types (output contracts).
export type { TestCase, DesignedCase } from "./design/index.js";
export type { PageStudy } from "./observe/index.js";
export type { InteractionMap, InteractionElement } from "./documentarian/index.js";
export type { GeneratedSuite } from "./codegen/index.js";
export type { Score } from "./eval/scorers.js";
export type { PilotVerdict } from "./eval/pilot.js";
export type { ValidationReport, ScreencastEntry, ScreencastChapter } from "./validate/index.js";
export type { ChecklistItem } from "./checklist/index.js";
export type { ElementRef, VerifiedElement, StorageState, BackendKind, ClickEffect, ClickOutcome, RecordedRequest } from "./browser/index.js";
