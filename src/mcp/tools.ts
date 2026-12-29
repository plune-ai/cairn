import { z } from "zod";
import { resolveConfig } from "../core/config.js";
import { runExploration, runDesign, runAutomate } from "../agent/index.js";
import type { ExploreInput } from "../agent/index.js";
import type { TestCase } from "../design/index.js";
import type { ValidationReport } from "../validate/index.js";
import { readInputFile } from "../fs/run-dir.js";
import { resolveStyleText } from "../design/style.js";
import { BrowserBackendSchema, DeciderProviderSchema } from "../config/schema.js";
import { ROUTING_PRESET_NAMES } from "../config/profiles.js";
import { ExplorationObservationSchema } from "../artifacts/observations.js";

/**
 * MCP tool layer (#49). Each tool is a THIN adapter over the shared core: validate input → reuse
 * `resolveConfig` (config / routing / cost) → call the SAME `runExploration` / `runDesign` the CLI
 * calls → return a compact structured result. No new generation logic lives here.
 *
 * Core is injected via {@link ToolDeps} so the handlers are unit-testable without a browser or LLM.
 */

/** ADR-0022 pass-through; the rest of the decision layer is configured by env (DECIDER_*). */
const DECIDER_DESCRIPTION = "Opt-in decision layer: off | jev | laya | compat (the rest via DECIDER_* env; see docs/decider.md)";

/**
 * Closed values come from the configuration's own lists, so a value added there reaches the tools, and an unknown one
 * is a validation error for the client instead of a warning in the server's log.
 */
const deciderParam = DeciderProviderSchema.optional().describe(DECIDER_DESCRIPTION);
const routingParam = z
  .enum(ROUTING_PRESET_NAMES)
  .optional()
  .describe("Role-routing preset: fast (Groq worker) | volume (OpenRouter worker) | volume-fast (Anthropic codegen — faster, recommended when OpenRouter codegen overruns timeouts)");

/** Tool input shape (zod raw shape) — a subset of the `cairn explore` / `design` flags. */
export const TOOL_INPUT_SHAPE = {
  url: z.string().describe("Page URL to generate tests for"),
  session: z.string().optional().describe("Saved session name (.auth/<name>.storageState.json) for authenticated targets"),
  checklist: z.string().optional().describe("Path to a checklist file (md/text) that guides what to test"),
  style: z.string().optional().describe("Planning style or house-style pack (happy | negative | coverage | a pack name/path)"),
  routing: routingParam,
  backend: BrowserBackendSchema.optional().describe("Browser backend: lib (in-process, default) | cli"),
  channel: z.string().optional().describe("System browser channel, e.g. chrome or msedge (drives the installed browser; helps OAuth)"),
  flow: z.boolean().optional().describe("Follow in-app navigation across pages → multi-page journey cases"),
  maxPages: z.number().int().positive().optional().describe("Max pages to crawl with flow (default 3)"),
  setup: z.boolean().optional().describe("For journeys (flow): plan starting-state setup (fixture / API seed)"),
  gaps: z.boolean().optional().describe("Suggest cases for the top untested surface"),
  critique: z.boolean().optional().describe("Design-time self-critique pass (prune weak cases + top up technique gaps)"),
  fresh: z.boolean().optional().describe("Ignore prior-run experience for this URL (full set, no delta)"),
  intoProject: z.boolean().optional().describe("explore only: write specs into an existing Playwright project's testDir (detect playwright.config.*) instead of runs/<id>/tests"),
  projectDir: z.string().optional().describe("Explicit project dir for intoProject (detection searches from cwd upward when omitted)"),
  decider: deciderParam,
};

export const ToolInputSchema = z.object(TOOL_INPUT_SHAPE);
export type ToolInput = z.infer<typeof ToolInputSchema>;

/** Core seam (injected) — the exact functions the CLI uses; mocked in tests. */
export interface ToolDeps {
  resolveConfig: typeof resolveConfig;
  runExploration: typeof runExploration;
  runDesign: typeof runDesign;
  runAutomate: typeof runAutomate;
}

export const defaultDeps: ToolDeps = { resolveConfig, runExploration, runDesign, runAutomate };

/** Compact a validation report into pass/fail/flaky counts (shared by explore + automate). */
function compactValidation(v: ValidationReport | undefined) {
  if (!v) return undefined;
  return {
    greenRatio: v.greenRatio,
    passed: v.results.filter((x) => x.status === "passed").length,
    failed: v.results.filter((x) => x.status === "failed").length,
    flaky: v.flakyCount,
  };
}

/** Map tool input → the shared `ExploreInput` exactly like `exploreModality` does (config reused). */
async function buildExploreInput(input: ToolInput, deps: ToolDeps): Promise<ExploreInput> {
  const config = deps.resolveConfig({ backend: input.backend, routing: input.routing, channel: input.channel, decider: input.decider });
  const checklistText = input.checklist ? await readInputFile(input.checklist, "Checklist") : undefined;
  const styleText = input.style ? await resolveStyleText(input.style) : undefined;
  return {
    url: input.url,
    config,
    sessionName: input.session,
    checklistText,
    style: input.style,
    styleText,
    fresh: input.fresh,
    critique: input.critique,
    flow: input.flow,
    maxPages: input.flow ? (input.maxPages ?? 3) : undefined,
    setup: input.setup,
    gaps: input.gaps,
    intoProject: input.intoProject,
    projectDir: input.projectDir,
  };
}

/** Compact, LLM-friendly view of a generated case (drops nothing essential, keeps the payload small). */
function compactCases(cases: TestCase[]) {
  return cases.map((c) => ({
    id: c.id,
    title: c.title,
    technique: c.technique,
    type: c.type,
    priority: c.priority,
    execution: c.execution,
    steps: c.steps,
    expected: c.expected,
    elementRefs: c.elementRefs,
  }));
}

/**
 * Result schemas: the tools' `outputSchema` and the source of their result types, so the code that builds a result is
 * type-checked against what the client is told. The server sends `schema.parse(result)` (server.ts), which drops any
 * key the schema does not name: the published JSON Schema forbids extra keys, and a client checks against it.
 */
const CompactCaseSchema = z.object({
  id: z.string(),
  title: z.string(),
  technique: z.string(),
  type: z.string(),
  priority: z.string(),
  execution: z.string(),
  steps: z.array(z.string()),
  expected: z.string(),
  elementRefs: z.array(z.string()),
});

const ValidationSummarySchema = z.object({ greenRatio: z.number(), passed: z.number(), failed: z.number(), flaky: z.number() });

const CostSchema = z.object({
  perRole: z.array(
    z.object({
      role: z.string(),
      models: z.array(z.string()),
      calls: z.number(),
      inputTokens: z.number(),
      outputTokens: z.number(),
      totalTokens: z.number(),
      costUsd: z.number().nullable(),
    }),
  ),
  totalTokens: z.number(),
  totalCostUsd: z.number().nullable(),
});

const ScoreSchema = z.object({ name: z.string(), value: z.number(), comment: z.string().optional() });

export const ExploreToolResultSchema = z.object({
  runId: z.string(),
  runDir: z.string(),
  pageSemantics: z.string(),
  testCases: z.array(CompactCaseSchema),
  validation: ValidationSummarySchema.optional(),
  scores: z.array(ScoreSchema),
  pilot: z.object({ verdict: z.string(), reason: z.string(), guidance: z.string() }).optional(),
  cost: CostSchema,
  testCaseFiles: z.array(z.string()),
  /** K7 (#380): possible bugs seen while exploring, most severe first; never cases. */
  observations: z.array(ExplorationObservationSchema),
});
export type ExploreToolResult = z.infer<typeof ExploreToolResultSchema>;

export async function exploreTool(input: ToolInput, deps: ToolDeps = defaultDeps): Promise<ExploreToolResult> {
  const r = await deps.runExploration(await buildExploreInput(input, deps));
  return {
    runId: r.runId,
    runDir: r.runDir,
    pageSemantics: r.analysis.pageSemantics,
    testCases: compactCases(r.testCases),
    validation: compactValidation(r.validation),
    scores: r.scores.map((s) => ({ name: s.name, value: s.value, comment: s.comment })),
    pilot: r.pilot ? { verdict: r.pilot.verdict, reason: r.pilot.reason, guidance: r.pilot.guidance } : undefined,
    cost: r.cost,
    testCaseFiles: r.testCaseFiles,
    observations: r.observations,
  };
}

export const DesignToolResultSchema = ExploreToolResultSchema.omit({ validation: true, pilot: true, observations: true });
export type DesignToolResult = z.infer<typeof DesignToolResultSchema>;

export async function designTool(input: ToolInput, deps: ToolDeps = defaultDeps): Promise<DesignToolResult> {
  const r = await deps.runDesign(await buildExploreInput(input, deps));
  return {
    runId: r.runId,
    runDir: r.runDir,
    pageSemantics: r.analysis.pageSemantics,
    testCases: compactCases(r.testCases),
    scores: r.scores.map((s) => ({ name: s.name, value: s.value, comment: s.comment })),
    cost: r.cost,
    testCaseFiles: r.testCaseFiles,
  };
}

/**
 * Input for the `automate` tool — the second half of the decoupled flow. Unlike explore/design (whose
 * input is a `url`), automate's input is a previous run that already holds ready ATC cases.
 */
export const AUTOMATE_INPUT_SHAPE = {
  run: z.string().describe("Run folder with ready ATC cases: runs/<id>, a bare <id>, or an absolute path"),
  validate: z.boolean().optional().describe("Run the new tests against the target site after codegen (requires a session)"),
  session: z.string().optional().describe("Saved session name for validation"),
  routing: routingParam,
  channel: z.string().optional().describe("System browser channel for validation, e.g. chrome or msedge"),
  intoProject: z.boolean().optional().describe("Write specs into an existing Playwright project's testDir (detect playwright.config.*) instead of the run's tests/"),
  projectDir: z.string().optional().describe("Explicit project dir for intoProject (detection searches from cwd upward when omitted)"),
  decider: deciderParam,
};

export const AutomateInputSchema = z.object(AUTOMATE_INPUT_SHAPE);
export type AutomateInput = z.infer<typeof AutomateInputSchema>;

export const AutomateToolResultSchema = z.object({
  runDir: z.string(),
  specFiles: z.array(z.string()),
  /** #51: host project's testDir specs were ejected into (undefined in greenfield mode). */
  projectTestDir: z.string().optional(),
  validation: ValidationSummarySchema.optional(),
  cost: CostSchema,
  /** ADR-0022: automate writes no report, so its result carries the decision layer (absent without one). */
  decider: z
    .object({
      provider: z.string(),
      model: z.string(),
      calls: z.number(),
      fallbacks: z.array(z.object({ use: z.string(), reason: z.string() })),
      cost: CostSchema.optional(),
    })
    .optional(),
  notRepaired: z.array(z.object({ test: z.string(), category: z.string(), confidence: z.number(), exclude: z.boolean() })).optional(),
  healed: z.array(z.object({ test: z.string(), from: z.string(), to: z.string(), confidence: z.number(), rerunPassed: z.boolean().optional() })).optional(),
});
export type AutomateToolResult = z.infer<typeof AutomateToolResultSchema>;

export async function automateTool(input: AutomateInput, deps: ToolDeps = defaultDeps): Promise<AutomateToolResult> {
  const config = deps.resolveConfig({ routing: input.routing, channel: input.channel, decider: input.decider });
  const r = await deps.runAutomate({
    runDir: input.run,
    config,
    validate: input.validate,
    sessionName: input.session,
    intoProject: input.intoProject,
    projectDir: input.projectDir,
  });
  return {
    runDir: r.runDir,
    specFiles: r.specFiles,
    projectTestDir: r.projectTestDir,
    validation: compactValidation(r.validation),
    cost: r.cost,
    ...(r.decider ? { decider: r.decider } : {}),
    ...(r.notRepaired?.length ? { notRepaired: r.notRepaired } : {}),
    ...(r.healed?.length ? { healed: r.healed } : {}),
  };
}
