import { randomUUID } from "node:crypto";
import { resolve, dirname, basename, join, relative, sep } from "node:path";
import { cp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { ARTIFACT_SCHEMA_VERSION, withTraceUrl } from "../artifacts/contract.js";
import { makeGateway } from "../browser/index.js";
import { ApiTrafficRecorder, parseApiOrigins, writeTrafficSpec } from "../browser/api-traffic.js";
import { applyEnvironment, EnvironmentConfigError, redact, writeTempSession } from "../environment/index.js";
import type { AppliedEnvironment, Environment } from "../environment/index.js";
import type { MailboxSession } from "../mailbox/index.js";
import { ensureBrowsersInstalled } from "../browser/preflight.js";
import { RoleRouter, type CostLedger, type CostReport } from "../llm/index.js";
import { CallBudget } from "../llm/structured.js";
import { PromptRegistry } from "../prompts/index.js";
import { initTelemetry, type Telemetry } from "../telemetry/index.js";
import { ArtifactStore, rmrf, type RunWriter } from "../artifacts/index.js";
import { resolveProjectTarget, ejectSuiteToProject, findPlaywrightConfig, projectBaseUrl } from "../project/index.js";
import { findReusables, formatReusables, importPath, type Reusable } from "../project/reusables.js";
import { resolveInside } from "../fs/inside-dir.js";
import { parseRecording, recordingCodegenSection } from "../case/recording.js";
import { caseCodegenSection, mapSteps, parseHumanCase, rebaseImports, stepMapErrors, withSpecHeaders, type CaseRun, type StepMapEntry } from "../case/index.js";
import { deadClicksOf, renderReportMd } from "../artifacts/report.js";
import { OBSERVATIONS_FILE, collectObservations, observationsLine, type ExplorationObservation, type ObservationsFile } from "../artifacts/observations.js";
import { parseTestCaseMd, parseApiTestCaseMd } from "../artifacts/testcase-md.js";
import { automateCases, automateApiCases } from "../codegen/index.js";
import { batchedGenerator } from "../codegen/batches.js";
import { MAILBOX_FIXTURE_FILE, mailboxPromptSection, withMailboxFixture } from "../codegen/mailbox.js";
import { mailboxNeed } from "../mailbox/rule.js";
import { UI_CHECKS_PREFIX, withUiChecks } from "../codegen/ui-checks.js";
import { lintSuite, lintHint, lintErrors } from "../codegen/lint.js";
import { writeAssessment, type AssessedCase } from "../codegen/assess-file.js";
import { deterministicScores, type Score } from "../eval/scorers.js";
import { computeCoverage } from "../eval/coverage.js";
import { designGapCases } from "../eval/gap-cases.js";
import { unguardedAdvice, unguardedCases, type UnguardedCase } from "../eval/unguarded.js";
import type { OwnerQuestion } from "../design/between.js";
import { judgeTestCases, judgeChecklistCoverage, checklistCoverageScore } from "../eval/judge.js";
import {
  deciderReaches,
  makeDecider,
  secretValues,
  writeShadowFile,
  deciderReportKeys,
  type Decider,
  type DeciderSummary,
} from "../decider/index.js";
import { redact as redactKnown } from "../decider/redact.js";
import { readScreens, screensSection } from "../observe/screens.js";
import { makeTriage, type TriageResult } from "../decider/uses/repair-triage.js";
import { lazyGateway, makeHeal, type HealRecord } from "../decider/uses/locator-heal.js";
import { pilotReview, type PilotVerdict } from "../eval/pilot.js";
import { collectPriorRuns, unionPassedTitles, experienceForUrl } from "../eval/collect.js";
import { ingestChecklist, formatChecklist, formatGoal, styleDirective } from "../checklist/index.js";
import { loadKnowledge, loadProjectMemory, memoryProgressLine } from "../knowledge/index.js";
import { permitsForRun } from "../knowledge/permits.js";
import type { InteractionMap } from "../documentarian/index.js";
import { validateSuite, type ValidationReport } from "../validate/index.js";
import { executionReceipt, greenShare, writeReceipt } from "../validate/receipt.js";
import { SessionStore } from "../session/index.js";
import { resolveRunDir, defaultRunsBaseDir, readInputFile } from "../fs/run-dir.js";
import { runExploreGraph } from "./graph.js";
import { flowReportPayload, flowSnapshotPath } from "../flow/crawl.js";
import { finalizeFailure } from "./finalize.js";
import { runRepairLoop, type RepairLoopResult } from "./repair-loop.js";
import { repairExistingSuite, type ProposedRename } from "./existing-suite.js";
import { brokenEnvironment, diagnosisNote, labelFailures, type CauseLabel, type SuiteFailure } from "./failure-cause.js";
import { diagnoseFailures, driftHint, fileOfTest, heldInCode, keepHeldFiles, markFixme, plannedSteps, readAppDiff, readDelivered, repairDiff, sameDir, withoutTests, writeSuiteTo, type DiffVerdict } from "./diff-repair.js";
import { buildTestCaseDocs } from "./testcase-docs.js";
import { displayPath, type BudgetReport } from "./summary.js";
import type { AppConfig } from "../config/index.js";
import type { StorageState } from "../browser/index.js";
import type { PageStudy } from "../observe/index.js";
import type { PageAnalysis } from "../analyze/index.js";
import type { TestCase } from "../design/index.js";
import { isAutomated } from "../design/schema.js";
import type { GeneratedSuite } from "../codegen/index.js";
import { DESKTOP_FIXTURE_FILE, withDesktopFixture } from "../validate/desktop-fixture.js";
import { desktopCodegenSection, desktopRepairSection, studyDesktopApp, windowAtFailure } from "./desktop-case.js";
import { FLOW_FIXTURE_FILE, flowEnvSecrets, formatFlowsForPrompt, renderFlowFixture, withFlowFixture, type ApiFlowFile } from "../api/flows.js";

export { runExploreGraph } from "./graph.js";
export type { ExploreDeps, ExploreOutcome } from "./graph.js";

export interface ExploreInput {
  url: string;
  config: AppConfig;
  checklistText?: string;
  /** #63 (MEM-01): natural-language goal — biases observation + planning toward it instead of a blind crawl. */
  goal?: string;
  /** Base directory for runs/ (default ./runs in the project — needed to resolve @playwright/test). */
  runsBaseDir?: string;
  /** Name of the saved session (cookies+localStorage) → .auth/<name>.storageState.json. */
  sessionName?: string;
  /** Direct path to a storageState file (names vary across projects) — takes priority over sessionName. */
  sessionFile?: string;
  /** Directory of saved sessions (default ./.auth). */
  sessionsDir?: string;
  /** Directory of domain knowledge (.md, URL-matched; default ./knowledge). */
  knowledgeDir?: string;
  /** #93: cross-run cache dir for the page-understanding artifact (default ./.cairn-cache/understanding). */
  understandingCacheDir?: string;
  /** Planning style: happy | negative | coverage | all (default all). */
  style?: string;
  /** #80: pre-resolved text for the prompt's {{style}} slot (a house-style pack). Wins over `style`. */
  styleText?: string;
  /** Test-case language (override; otherwise cfg.testCaseLanguage / env QA_TESTCASE_LANG / "English"). */
  language?: string;
  /** Visible browser (debug). */
  headed?: boolean;
  /** Live per-node progress (CLI prints to stderr). */
  onProgress?: (event: string) => void;
  /** Ignore prior-run experience for this URL (collectPriorRuns is skipped). */
  fresh?: boolean;
  /** #82: run the design-time self-critique pass (prune + technique top-up) on the worker tier. Default off. */
  critique?: boolean;
  /** #229: origins besides the run URL's whose API requests go into openapi.derived.json (comma-separated). */
  apiOrigins?: string;
  /** #285: validation may send writes (POST/PUT/PATCH/DELETE) to the target and its API origins, and the cases and tests
   * perform them. Default off: blocked, and such cases are left to a person. */
  allowMutations?: boolean;
  /** #387: the permits file (`--permits`); default: `plune/permits.json` of the current folder, when it is there. */
  permitsFile?: string;
  /** Look for what the checklist does not say: more cases, and questions for the owner. One reasoner call. Default off. */
  between?: boolean;
  /** #59: follow in-app navigation and design multi-page journey cases. Default off (single page). */
  flow?: boolean;
  /** #59: max pages to crawl when `flow` is on (page cap — cost guardrail). */
  maxPages?: number;
  /** #60: plan + emit starting-state setup (fixtures / API seed) for journeys. Default off. */
  setup?: boolean;
  /** #61: also suggest cases for the top untested surface (the coverage VIEW is always emitted). Default off. */
  gaps?: boolean;
  /** #230: `design` only — the saved API flows the cases may use for data and sign-in preconditions. Absent = as before. */
  apiFlows?: ApiFlowFile;
  /** #51: write the final specs into an existing Playwright project's testDir (conventions-respecting) instead of runs/<id>/tests. */
  intoProject?: boolean;
  /** #51: explicit project dir for --into-project; when omitted, detection searches from cwd upward. */
  projectDir?: string;
  /** #94 (BORROW-05): record a `.webm` per scenario during validation (review-gate affordance). Default off. */
  screencast?: boolean;
  /**
   * Environment description (src/environment): Basic Auth → login → start path, applied in that order before the
   * run starts (`url` is where the run then explores — the CLI defaults it to the start URL). Absent = as before.
   */
  environment?: Environment;
  /** Mailbox/TOTP session (src/mailbox, ADR-0023): its addresses, links, codes and TOTP secret are masked in progress, run.log and validation errors. Off when absent. */
  mailbox?: MailboxSession;
}

/** What a run takes from an applied environment (see {@link startEnvironment}). */
interface EnvRun {
  applied: AppliedEnvironment;
  /** Temp file with the post-login session, for the validation runner. */
  sessionPath?: string;
}

/**
 * Applies `input.environment` (if any) before the browser work: Basic Auth → login → start path. The `cli` backend
 * cannot carry a Basic Auth / login context, so that combination is refused up front instead of half-working.
 */
async function startEnvironment(
  input: { environment?: Environment; headed?: boolean; sessionName?: string; sessionFile?: string },
  cfg: AppConfig,
  onProgress: (event: string) => void,
): Promise<EnvRun | undefined> {
  const env = input.environment;
  if (!env) return undefined;
  if (cfg.browser.backend === "cli" && (env.basicAuth || env.user)) {
    throw new EnvironmentConfigError(
      "An environment with basicAuth or user needs the lib browser backend (the cli backend cannot carry Basic Auth or a login session). Use --backend lib.",
    );
  }
  const applied = await applyEnvironment(env, {
    onProgress,
    headless: !input.headed,
    channel: cfg.browser.channel,
    skipLogin: Boolean(input.sessionFile || input.sessionName),
  });
  return { applied, sessionPath: applied.storageState ? writeTempSession(applied.storageState) : undefined };
}

/** The run's cost. A call that was charged and never metered (refused, timed out) may still be billed: the total is unknown, not 0. */
function runCost(ledger: CostLedger, budget: CallBudget): CostReport {
  const cost = ledger.report();
  const metered = cost.perRole.reduce((n, r) => (r.role === "decider" ? n : n + r.calls), 0); // the decider has its own budget
  return budget.spent > metered ? { ...cost, totalCostUsd: null } : cost;
}

/**
 * #387: the run's permits, read before anything is opened or paid for. With --allow-mutations no guard runs, so there is
 * nothing for a permit to open and nothing that would count its uses: the file is not read.
 */
async function runPermits(
  input: { permitsFile?: string; allowMutations?: boolean },
  at: { repoDir: string; url: string; runDir?: string },
  log: (line: string) => void,
): ReturnType<typeof permitsForRun> {
  if (!input.allowMutations) return permitsForRun({ ...at, file: input.permitsFile, log });
  if (input.permitsFile !== undefined) log("permits — --allow-mutations allows every write: --permits is not used");
  return { permits: [], section: undefined };
}

/**
 * Failure texts and page snapshots of a validation run can echo what a test typed or the app showed, and they go to the
 * repair: mask the environment's secret values, and those the project's knowledge files name.
 */
export function redactValidation(report: ValidationReport, secrets: readonly string[], known: readonly string[]): ValidationReport {
  if (secrets.length + known.length === 0) return report;
  const hide = (s: string): string => redactKnown(redact(s, secrets, false), known);
  return {
    ...report,
    results: report.results.map((r) => ({
      ...r,
      ...(r.error ? { error: hide(r.error) } : {}),
      // #354: the page snapshot shows what a test typed into a field, as a textbox's value
      ...(r.pageSnapshot ? { pageSnapshot: hide(r.pageSnapshot) } : {}),
      ...(r.dialogs ? { dialogs: r.dialogs.map(hide) } : {}),
    })),
  };
}

export interface ExploreResult {
  runId: string;
  runDir: string;
  study: PageStudy;
  analysis: PageAnalysis;
  testCases: TestCase[];
  suite?: GeneratedSuite;
  validation?: ValidationReport;
  scores: Score[];
  pilot?: PilotVerdict;
  /** Per-role cost + tokens for the run (L1-01, ADR-0011). */
  cost: CostReport;
  /** Per-run LLM-call budget usage (L1-04, Box 3) — surfaced so a run can't silently burn out. */
  budget: BudgetReport;
  /** The repair loop bailed early because it stopped making progress (L1-04, Box 2). */
  stoppedEarly: boolean;
  /** ATC/MTC case docs written to testcases/ (#39 — explore now emits them like design). */
  testCaseFiles: string[];
  /** #51: when --into-project ejected specs into a host project, the absolute paths written there. */
  projectSpecFiles?: string[];
  /** #51: the host project's testDir the specs were ejected into (undefined in greenfield mode). */
  projectTestDir?: string;
  /** K7 (#380): possible bugs seen while exploring, most severe first — never cases (observations.json). */
  observations: ExplorationObservation[];
  /** Designed cases no green test stands behind. */
  unguarded: UnguardedCase[];
  /** `--between`: questions only the owner can answer (absent when the pass did not run). */
  questions?: OwnerQuestion[];
}

/**
 * INT-03 (#51): if `--into-project` is set, eject the final best suite into a detected Playwright
 * project's testDir (conventions-respecting, collision-safe) and remove the run-private `tests/`
 * sandbox so the trail keeps NO duplicate of the deliverable. Validation/repair already ran against
 * that sandbox (same Playwright, identical result) — this only relocates the validated specs to where
 * the project's own runner discovers them. Returns {} (greenfield fallthrough) when not requested or
 * when no `playwright.config.*` is found; the caller then restores the suite to runs/<id>/tests.
 */
async function ejectToProjectIfRequested(opts: {
  intoProject?: boolean;
  projectDir?: string;
  suite?: GeneratedSuite;
  runWriter: RunWriter;
  onProgress: (event: string) => void;
}): Promise<{ projectSpecFiles?: string[]; projectTestDir?: string }> {
  if (!opts.intoProject || !opts.suite) return {};
  const target = await resolveProjectTarget({ dir: opts.projectDir });
  if (!target) {
    opts.onProgress(
      `into-project — no playwright.config.* found (searched from ${displayPath(process.cwd())} upward) — wrote to runs/<id>/tests instead.`,
    );
    return {};
  }
  const res = await ejectSuiteToProject(opts.suite.files, target);
  // Single deliverable: drop the run-private sandbox (+ its generated config) so the trail holds no
  // spec duplicate — study/report/testcases stay in runs/<id>/ (best-effort; never sinks the run).
  try {
    await rmrf(join(opts.runWriter.dir, "tests"));
    await rm(join(opts.runWriter.dir, "playwright.config.cjs"), { force: true });
  } catch {
    // best-effort cleanup
  }
  const renameNote = res.renamed.length ? ` · ${res.renamed.length} renamed (name collisions avoided)` : "";
  const skipNote = res.skipped.length ? ` · ${res.skipped.length} skipped (path outside testDir: ${res.skipped.join(", ")})` : "";
  opts.onProgress(
    `into-project — wrote ${res.written.length} spec(s) → ${displayPath(res.testDir)}` +
      `${target.configPath ? ` (config: ${displayPath(target.configPath)})` : ""}${renameNote}${skipNote}`,
  );
  return { projectSpecFiles: res.written, projectTestDir: res.testDir };
}

/**
 * Best-effort: write the run's scores to Langfuse against its trace (requires a self-hosted instance).
 * Call it inside `runInTrace`, where the trace is still active and `last_trace_id` is set.
 */
function sendScores(telemetry: Telemetry, scores: readonly Score[]): void {
  const traceId = telemetry.callbackHandler?.last_trace_id;
  if (!telemetry.enabled || !telemetry.client || !traceId) return;
  try {
    for (const sc of scores) {
      telemetry.client.score.create({ traceId, name: sc.name, value: sc.value, comment: sc.comment, dataType: "NUMERIC" });
    }
  } catch {
    // best-effort
  }
}

/**
 * End-to-end exploration → methodological cases → runnable @playwright/test → validation/repair (MVP, Sprint 3).
 * Artifacts land in runsBaseDir/<runId>/; everything is traced in Langfuse.
 */
export async function runExploration(input: ExploreInput): Promise<ExploreResult> {
  const cfg = input.config;
  // Onboarding guardrail: explore observes + validates → it needs a browser. Fail fast with a
  // copy-paste fix BEFORE spending any LLM calls, instead of dying deep in the run (see preflight.ts).
  // FIX B (0.3.3): pass the channel — skipped when a system browser (chrome/msedge) is configured,
  // since that path needs no bundled Chromium (the bug: this fired even with BROWSER_CHANNEL=chrome).
  ensureBrowsersInstalled({ channel: cfg.browser.channel });
  const keys = { anthropicApiKey: cfg.anthropicApiKey, openrouterApiKey: cfg.openrouterApiKey, groqApiKey: cfg.groqApiKey };
  const budget = new CallBudget(80); // cost-guardrail: safeguard (normally ~6-10 calls/run)

  // Progress → live (CLI) + buffered into run.log, flushed incrementally so a mid-run kill
  // still leaves the log on disk (#38). `persistLog` is wired once the run dir exists.
  const logLines: string[] = [];
  let persistLog: () => void = () => undefined; // no-op until the run dir exists
  let envSecrets: string[] = []; // secret values of an applied environment — masked in every progress line / run.log
  const onProgress = (raw: string): void => {
    const event = redact(raw, [...envSecrets, ...(input.mailbox?.secrets ?? [])], false);
    logLines.push(`${new Date().toISOString()}  ${event}`);
    input.onProgress?.(event);
    persistLog();
  };
  const permits = await runPermits(input, { repoDir: process.cwd(), url: input.url }, onProgress);

  // L1-04 (Box 3): warn ONCE when the run nears the call budget, so it can't silently burn out.
  let warnedBudget = false;
  const onCharge = (used: number, max: number): void => {
    if (!warnedBudget && max > 0 && used / max >= 0.8) {
      warnedBudget = true;
      onProgress(`⚠ approaching the LLM-call budget (${used}/${max} calls — cost guardrail)`);
    }
  };
  // #229: the lib backend records the app's API requests (the run's origin, plus --api-origin) for openapi.derived.json.
  const apiTraffic = cfg.browser.backend === "lib" ? new ApiTrafficRecorder({ origins: parseApiOrigins(input.url, input.apiOrigins) }) : undefined;
  const telemetry = await initTelemetry(cfg);
  const router = new RoleRouter(
    cfg,
    keys,
    budget,
    undefined,
    undefined,
    onCharge,
    telemetry.callbackHandler ? [telemetry.callbackHandler] : undefined, // Task 2: thread handler into each LLM call
  ); // L1-01: routing + cost ledger

  // Environment (Basic Auth → login → start path) runs first; the caller passes the start URL as `url` unless --url overrides it.
  const envRun = await startEnvironment(input, cfg, onProgress);
  if (envRun) {
    envSecrets = envRun.applied.secrets;
  }

  // Auth: load storageState into the gateway (observe) and pass the path to the runner (validate).
  let storageState: StorageState | undefined = envRun?.applied.storageState;
  let sessionPath: string | undefined = envRun?.sessionPath;
  const sessionStore = new SessionStore(resolve(input.sessionsDir ?? ".auth"));
  if (input.sessionFile) {
    sessionPath = resolve(input.sessionFile);
    storageState = await sessionStore.loadFile(sessionPath);
  } else if (input.sessionName) {
    sessionPath = sessionStore.pathFor(input.sessionName);
    // load() (not loadFile): a missing named session yields an actionable message, not a raw ENOENT (L1-05).
    storageState = await sessionStore.load(input.sessionName);
  }

  const gateway = makeGateway({
    backend: cfg.browser.backend,
    storageState,
    channel: cfg.browser.channel,
    headless: !input.headed,
    httpCredentials: envRun?.applied.httpCredentials,
    apiTraffic,
  });
  const prompts = new PromptRegistry();
  const artifacts = new ArtifactStore(resolve(input.runsBaseDir ?? defaultRunsBaseDir()));
  const runId = randomUUID();
  const runWriter = await artifacts.openRun(runId);
  // #38: now that the run dir exists, flush run.log on every progress event (best-effort).
  persistLog = () => void runWriter.writeLog(logLines.join("\n")).catch(() => undefined);

  // Checklist (Sprint 4): a human narrows down WHAT to test → steers the design + measures coverage.
  const checklistItems = input.checklistText ? ingestChecklist(input.checklistText) : [];
  const checklistFormatted = formatChecklist(checklistItems);
  const knowledgeText = await loadKnowledge(resolve(input.knowledgeDir ?? "knowledge"), { url: input.url });
  // ADR-0022: undefined unless DECIDER names a provider AND one of its use points can fire here — without one, every
  // use point takes today's path.
  const decider = deciderReaches(cfg.decider, { repair: cfg.maxRepair > 0, checklist: checklistItems.length > 0 })
    ? makeDecider(cfg.decider, { ledger: router.ledger, telemetry, secrets: secretValues(knowledgeText, process.env), warn: onProgress })
    : undefined;
  // #93: cross-run page-understanding cache (keyed by url + page fingerprint) — a re-run on the same
  // page reuses it and skips the ground LLM call. Persist the artifact into the run dir too (durability).
  const understandingCacheDir = resolve(input.understandingCacheDir ?? ".cairn-cache/understanding");
  const onUnderstanding = (map: InteractionMap): void =>
    void runWriter.writeUnderstanding(map).catch(() => undefined);
  // `--fresh` skips this disk read entirely → no "previously STABLE cases" dedup block, so the run
  // generates a full set (clean A/B comparison) instead of only the delta vs. past runs of this URL.
  const experienceText = await experienceForUrl({
    runsBaseDir: resolve(input.runsBaseDir ?? defaultRunsBaseDir()),
    url: input.url,
    currentRunId: runId,
    fresh: input.fresh,
  });
  const styleText = input.styleText ?? styleDirective(input.style ?? "all");
  const languageText = input.language ?? cfg.testCaseLanguage;

  // L1-01: resolve per-role tiers (override ?? profile tier), then build metered invokers.
  const visionTier = cfg.models.vision ?? cfg.models.reasoning;
  const analyzeTier = router.tierFor("worker", visionTier);
  const designTier = router.tierFor("reasoner", cfg.models.reasoning);
  const codegenTier = router.tierFor("worker", cfg.models.bulk);
  const studiedOrigins = new Set<string>();
  const deps = {
    gateway,
    prompts,
    analyzeInvoke: router.invoke("worker", analyzeTier),
    designInvoke: router.invoke("reasoner", designTier),
    codegenInvoke: router.invoke("worker", codegenTier),
    // #82: self-critique runs on the worker tier (CAIRN_ROLE_WORKER) to bound cost; built only when opted in.
    critiqueInvoke: input.critique ? router.invoke("worker", codegenTier) : undefined,
    critique: input.critique,
    allowMutations: input.allowMutations,
    betweenInvoke: input.between ? router.invoke("reasoner", designTier) : undefined,
    flow: input.flow,
    maskText: (s: string) => redactKnown(redact(s, [...envSecrets, ...(input.mailbox?.secrets ?? [])], false), secretValues(knowledgeText, {})),
    maxPages: input.maxPages,
    setup: input.setup,
    // #60: setup planning runs on the worker tier (CAIRN_ROLE_WORKER); built only when opted in.
    setupInvoke: input.setup ? router.invoke("worker", router.tierFor("worker", cfg.models.bulk)) : undefined,
    useVision: analyzeTier.supportsVision,
    goalText: formatGoal(input.goal),
    understandingCacheDir,
    fresh: input.fresh,
    onUnderstanding,
    checklistText: checklistFormatted,
    knowledgeText,
    experienceText,
    styleText,
    languageText,
    mailbox: input.mailbox, // ADR-0023 §4: on → the steps go into the tests where a signal fires
    uiChecks: cfg.uiChecks, // ADR-0026: UI_CHECKS / --ui-checks
    permitsText: permits.section,
    runWriter,
    validate: async (runDir: string) =>
      redactValidation(
        await validateSuite(runDir, {
          storageStatePath: sessionPath,
          channel: cfg.browser.channel,
          workers: cfg.playwrightWorkers,
          screencast: input.screencast,
          httpCredentialsEnv: envRun?.applied.httpCredentialsEnv,
          secretsInRun: envSecrets.length > 0 || input.mailbox !== undefined,
          // #285: the pages the run studied may sit on another origin than --url (a redirect): theirs are guarded too.
          allowWrites: input.allowMutations,
          permits: permits.permits,
          guardOrigins: [...parseApiOrigins(input.url, input.apiOrigins), ...studiedOrigins],
          log: onProgress,
        }),
        [...envSecrets, ...(input.mailbox?.secrets ?? [])],
        secretValues(knowledgeText, {}),
      ),
    maxRepair: cfg.maxRepair,
    onProgress,
    // #38: persist study + snapshots the moment observe succeeds, so a mid-run kill still leaves
    // the page study/screenshot/ARIA on disk (best-effort — never break the run).
    onStudy: async (study: PageStudy) => {
      try {
        studiedOrigins.add(new URL(study.url).origin);
        await runWriter.writeStudy(study);
        if (study.screenshotB64) await runWriter.writeScreenshot(study.screenshotB64);
        await runWriter.writeAria(study.ariaYaml);
      } catch {
        // durability is best-effort
      }
    },
    // Durability: persist the ATC/MTC case docs the moment they are designed, so a kill during the long
    // codegen/validate phase still leaves the cases on disk (best-effort). suiteFromUrl(studyUrl)
    // matches the final write below → identical files, no duplicates.
    onTestCases: async (testCases: TestCase[], verified: import("../browser/index.js").VerifiedElement[], studyUrl: string) => {
      try {
        const { docs } = buildTestCaseDocs(testCases, verified, suiteFromUrl(studyUrl), checklistItems.length > 0);
        await runWriter.writeTestCases(docs);
      } catch {
        // durability is best-effort
      }
    },
    // L1-05: a session was supplied → fail fast if the first page is a login screen (expired session).
    expectAuthenticated: Boolean(input.sessionName || input.sessionFile),
    sessionName: input.sessionName,
    decider,
  };

  try {
    // Task 2: wrap in a root trace so nested LangChain CallbackHandler generations attach to ONE trace.
    // Fix 2: the entire post-graph evaluation (scores + judges + pilot + score-attach) runs INSIDE
    // the callback so judge/pilot LLM calls fire the handler while the root span is still active.
    const result = await telemetry.runInTrace(
      "exploration",
      { metadata: { runId, backend: cfg.browser.backend, profile: cfg.llmProfile }, input: { url: input.url, runId } },
      async () => {
        const out = await runExploreGraph(deps, { url: input.url, runId });

        // (Expired-session detection now fails fast inside the graph's identifyElements node — L1-05.)

        // keep-best: final = the BEST suite/validation across all attempts (repair could not make it worse).
        const suite = out.bestSuite ?? out.suite;
        const validation = out.bestValidation ?? out.validation;
        // #51: eject into an existing Playwright project when requested; else restore best to runs/<id>/tests.
        const ejected = await ejectToProjectIfRequested({
          intoProject: input.intoProject,
          projectDir: input.projectDir,
          suite,
          runWriter,
          onProgress,
        });
        if (!ejected.projectTestDir && out.bestSuite) await runWriter.writeSuite(out.bestSuite); // restore the best code on disk

        // Phase 4: study prior runs of this URL + collect the best (collect-best).
        const runsBase = resolve(input.runsBaseDir ?? defaultRunsBaseDir());
        const priorRuns = (await collectPriorRuns(runsBase, out.study.url)).filter((r) => r.runId !== runId);
        const currentPassed = (validation?.results ?? [])
          .filter((r) => r.status === "passed")
          .map((r) => r.test);
        const allTimePassing = unionPassedTitles([
          ...priorRuns,
          { runId, url: out.study.url, greenRatio: validation?.greenRatio ?? 0, passedTests: currentPassed },
        ]);
        const bestPriorGreen = priorRuns[0]?.greenRatio;
        onProgress(
          `collect — prior runs for URL: ${priorRuns.length}` +
            (bestPriorGreen !== undefined ? `; best so far: ${Math.round(bestPriorGreen * 100)}%` : "") +
            `; stable cases total (all-time): ${allTimePassing.length}`,
        );

        // B1: run metrics — deterministic scorers + LLM-judge (SDK-side).
        onProgress("score — scoring (scorers + LLM-judge)…");
        const scores: Score[] = deterministicScores({
          study: out.study,
          verified: out.verified,
          testCases: out.testCases,
          suite,
          validation,
        });
        try {
          scores.push(
            ...(await judgeTestCases(
              out.testCases,
              out.analysis.pageSemantics,
              router.invoke("judge", cfg.models.judge),
              prompts,
              // #331: an explore run with no automated test still ran: no test is evidence of its own, not "no run"
              { validation: validation ?? { results: [], greenRatio: 0, flakyCount: 0 }, url: out.study.url, goal: input.goal },
            )),
          );
        } catch {
          // the judge is not critical for the run
        }
        if (checklistItems.length > 0) {
          // The LLM judge, falling back to token overlap — or, with DECIDER_USES=coverage, the decider first.
          scores.push(
            await checklistCoverageScore(
              checklistItems,
              out.testCases,
              () => judgeChecklistCoverage(checklistItems, out.testCases, router.invoke("judge", cfg.models.judge), prompts),
              coverageDecider(decider),
            ),
          );
        }
        onProgress(`score — ${scores.length} metrics`);

        sendScores(telemetry, scores);

        // Pilot supervisor: a holistic verdict for the run (idea from explorbot).
        let pilot: PilotVerdict | undefined;
        try {
          // #91: the session log the provenance check verifies a "pass" against — what the run actually
          // touched (case titles/steps + observed element names). A "pass" naming an absent entity is rejected.
          const sessionLog = [
            ...out.testCases.flatMap((tc) => [tc.title, ...tc.steps]),
            ...out.verified.map((v) => v.name ?? "").filter(Boolean),
          ];
          pilot = await pilotReview(
            out.analysis.pageSemantics,
            validation,
            out.testCases,
            // L1-01: Pilot verdict now runs on the strong `reasoner` role (was the cheap `judge` tier) —
            // intended behavior change toward a "smart judge". See ADR-0011.
            router.invoke("reasoner", router.tierFor("reasoner", cfg.models.reasoning)),
            prompts,
            sessionLog,
          );
          onProgress(`pilot — verdict: ${pilot.verdict} — ${pilot.reason}`);
        } catch {
          // pilot is not critical
        }

        const cost = router.ledger.report(); // L1-01: per-role cost + tokens for this run
        const budgetReport: BudgetReport = { used: budget.spent, max: budget.max }; // L1-04 (Box 3)
        const stoppedEarly = Boolean(out.stoppedEarly); // L1-04 (Box 2)
        const unguarded = unguardedCases(out.testCases, validation, out.bestSuite);
        const flowReport = flowReportPayload(out.flowGraph, out.journeys, out.setupPlans); // #59/#60: graph + journeys + setup

        // #61: coverage view (always — a read-only set-difference); --gaps additionally suggests cases.
        const coveragePages = out.flowGraph
          ? out.flowGraph.nodes.map((n) => ({ url: n.url, elements: n.verified }))
          : [{ url: out.study.url, elements: out.verified }];
        const coverage = computeCoverage({
          pages: coveragePages,
          edges: out.flowGraph?.edges ?? [],
          testCases: out.testCases,
          journeys: out.journeys,
        });
        let gapCases: TestCase[] = [];
        if (input.gaps) {
          const topGaps = coverage.byPage.flatMap((p) => p.gaps).slice(0, 12); // bound cost
          if (topGaps.length > 0) {
            onProgress(`gaps — suggesting cases for ${topGaps.length} untested element(s) (worker)…`);
            try {
              gapCases = await designGapCases(
                { gaps: topGaps, pageSemantics: out.analysis.pageSemantics, language: languageText },
                { invoke: router.invoke("worker", router.tierFor("worker", cfg.models.bulk)), prompts },
              );
            } catch {
              // best-effort — the coverage view still ships without suggestions
            }
          }
        }

        // #39: also emit ATC/MTC case docs (.md) — explore now produces the human-readable cases like
        // design, so manual MTC cases are visible deliverables (not just buried inside report.md).
        const caseSuite = suiteFromUrl(out.study.url);
        const caseDocs = buildTestCaseDocs(out.testCases, out.verified, caseSuite, checklistItems.length > 0);
        const testCaseFiles = await runWriter.writeTestCases(caseDocs.docs);
        onProgress(
          `explore — wrote ${testCaseFiles.length} cases: ${caseDocs.autoN} ATC, ${caseDocs.manualN} MTC → testcases/`,
        );

        await runWriter.writeStudy(out.study);
        if (out.study.screenshotB64) await runWriter.writeScreenshot(out.study.screenshotB64);
        await runWriter.writeAria(out.study.ariaYaml);
        // #103: persist a per-page aria/screenshot for every crawled flow node (not just the start page).
        if (out.flowGraph) {
          await runWriter.writeFlowSnapshots(
            out.flowGraph.nodes.map((n, i) => ({
              dir: flowSnapshotPath(i, n.url),
              ariaYaml: n.study.ariaYaml,
              screenshotB64: n.study.screenshotB64,
            })),
          );
        }
        // #224: only the lib backend watches clicks — on cli there is nothing to report, not "none".
        const watchesClicks = cfg.browser.backend === "lib";
        const deadClicks = watchesClicks ? deadClicksOf(out.clicks, out.flowGraph?.edges) : undefined;
        if (watchesClicks) await runWriter.writeRequests(out.clicks.flatMap((c) => c.requests));
        await writeTrafficSpec(apiTraffic, runWriter.dir, input.url, [...secretValues(knowledgeText, process.env), ...envSecrets], onProgress);
        if (out.overlays) {
          // #225 review 3: beside the states, whether the write guard was on and what it stopped
          await runWriter.writeOverlays({ overlays: out.overlays, skipped: out.overlaySkipped ?? [], toasts: out.overlayToasts ?? [], ...(out.overlayGuard ?? {}) });
        }
        // K7 (#380): what went wrong on the way, kept apart from the cases; a page's text may carry a secret, masked here
        const hide = (s: string): string => redact(s, [...envSecrets, ...(input.mailbox?.secrets ?? [])], false);
        const signals = (gateway.signals?.() ?? []).map((s) => ({ ...s, text: hide(s.text), repro: s.repro.map(hide) }));
        const observations = collectObservations({ signals, deadClicks, validation, url: out.study.url });
        const observationsFile: ObservationsFile = { schemaVersion: 1, runId, url: out.study.url, observations };
        await writeFile(join(runWriter.dir, OBSERVATIONS_FILE), JSON.stringify(observationsFile, null, 2), "utf8");
        onProgress(`observations — ${observationsLine(observations)} → ${OBSERVATIONS_FILE}`);
        if (out.bestSuite) await writeAssessment(runWriter.dir, out.bestSuite, out.testCases, onProgress, out.droppedByRepair); // #390
        await runWriter.writeReport({
          schemaVersion: ARTIFACT_SCHEMA_VERSION,
          runId,
          url: out.study.url,
          mode: "explore",
          pageSemantics: out.analysis.pageSemantics,
          // Each case links to the run's trace when tracing is on and gives a publishable address; else no key.
          testCases: withTraceUrl(out.testCases, await telemetry.traceUrl?.(onProgress)),
          validation,
          ...(validation ? { receipt: executionReceipt(validation) } : {}), // #389: absent when nothing was validated
          scores,
          pilot,
          cost,
          budget: budgetReport,
          stoppedEarly,
          critique: out.critique, // #82: prune/top-up delta (undefined when the pass didn't run)
          flow: flowReport, // #59: page/flow graph + journey cases (undefined for single-page runs)
          coverage, // #61: covered vs observed-but-untested surface
          ...(gapCases.length ? { gapCases } : {}),
          unguarded,
          ...(out.questions ? { questions: out.questions } : {}),
          deadClicks, // #224: clicks Cairn saw no change after, [] when none, absent on cli
          ...(out.overlays ? { overlays: out.overlays } : {}), // #225: dialogs, drawers, menus, wizards found as states
          ...(out.ambiguous?.length ? { ambiguous: out.ambiguous } : {}), // #226: not clicked: nothing told them apart
          history: {
            priorRuns: priorRuns.length,
            bestPriorGreen: bestPriorGreen ?? null,
            allTimePassing,
          },
          // ADR-0022: keys that exist only on an opted-in run (no schema bump — rule 10).
          ...deciderReportKeys(decider, out.notRepaired, out.healed),
        });
        await runWriter.writeReportMd(
          renderReportMd({
            runId,
            url: out.study.url,
            backend: cfg.browser.backend,
            profile: cfg.llmProfile,
            pageSemantics: out.analysis.pageSemantics,
            elements: out.study.elements,
            testCases: out.testCases,
            validation,
            scores,
            consoleErrors: out.study.consoleErrors,
            observations,
            cost,
            budget: budgetReport,
            stoppedEarly,
            journeys: out.journeys,
            coverage,
            gapCases,
            unguarded,
            unguardedAdvice: unguardedAdvice(unguarded, { runDir: `runs/${runId}`, allowMutations: input.allowMutations }),
            questions: out.questions,
            deadClicks,
            overlays: out.overlays,
            ambiguous: out.ambiguous,
            ...(out.overlayGuard ? { overlayGuard: out.overlayGuard } : {}),
            ...deciderReportKeys(decider, out.notRepaired, out.healed),
          }),
        );
        await writeShadowFile(runWriter.dir, decider).catch(() => onProgress("decider — could not write decider-shadow.json"));
        const green = validation ? `${Math.round(validation.greenRatio * 100)}%` : "—";
        await runWriter.writeLog(
          [...logLines, "", `summary: green=${green} testCases=${out.testCases.length} runId=${runId}`].join("\n"),
        );

        return {
          runId,
          runDir: runWriter.dir,
          study: out.study,
          analysis: out.analysis,
          testCases: out.testCases,
          suite,
          validation,
          scores,
          pilot,
          cost,
          budget: budgetReport,
          stoppedEarly,
          testCaseFiles,
          projectSpecFiles: ejected.projectSpecFiles,
          projectTestDir: ejected.projectTestDir,
          observations,
          unguarded,
          questions: out.questions,
        };
      },
    );

    return result;
  } catch (err) {
    // L1-04 (Box 1/3/4): the single failure path — write a partial report + a readable, actionable
    // summary, then throw a friendly Error. The user never sees a raw traceback or a silent halt.
    // #276: the traffic recorded so far is a result of its own; a later failure must not discard its OpenAPI draft.
    await writeTrafficSpec(apiTraffic, runWriter.dir, input.url, [...secretValues(knowledgeText, process.env), ...envSecrets], onProgress);
    throw await finalizeFailure(runWriter, {
      runId,
      url: input.url,
      mode: "explore",
      error: err,
      cost: router.ledger.report(),
      budget: { used: budget.spent, max: budget.max },
      sessionName: input.sessionName,
      onProgress,
      logLines,
    });
  } finally {
    await gateway.close();
    await telemetry.shutdown();
  }
}

export interface DesignResult {
  runId: string;
  runDir: string;
  study: PageStudy;
  analysis: PageAnalysis;
  testCases: TestCase[];
  testCaseFiles: string[];
  scores: Score[];
  /** Per-role cost + tokens for the run (L1-01). */
  cost: CostReport;
}

/** ADR-0022: the decider for checklist coverage — only when that use is enabled. */
function coverageDecider(d: Decider | undefined): Decider | undefined {
  return d?.uses.has("coverage") ? d : undefined;
}

function suiteFromUrl(url: string): string {
  try {
    const seg = new URL(url).pathname.split("/").filter(Boolean).pop() ?? "page";
    return `${seg.replace(/[^a-z0-9]+/gi, "-").toUpperCase()}-UI`;
  } catch {
    return "PAGE-UI";
  }
}

/**
 * Design-only flow (Sprint: decoupled workflow): explore the page (observe+verify+multi-state+probe),
 * WRITE test cases in the user's format (testcases/ATC-*.md with selectors), WITHOUT codegen/validate.
 * Automation is a separate `automate` command.
 */
export async function runDesign(input: ExploreInput): Promise<DesignResult> {
  const cfg = input.config;
  // Onboarding guardrail: design drives the bundled Chromium to observe the page (skipped when a
  // system-browser channel is configured) → fail fast with a copy-paste fix before any LLM call.
  ensureBrowsersInstalled({ channel: cfg.browser.channel });
  const keys = { anthropicApiKey: cfg.anthropicApiKey, openrouterApiKey: cfg.openrouterApiKey, groqApiKey: cfg.groqApiKey };
  const budget = new CallBudget(80); // cost-guardrail: safeguard (normally ~6-10 calls/run)
  const logLines: string[] = [];
  // Parity with runExploration (#38): buffer progress into run.log, flushed incrementally so a
  // mid-run kill leaves the log on disk. `persistLog` is wired once the run dir exists.
  let persistLog: () => void = () => undefined; // no-op until the run dir exists
  let envSecrets: string[] = []; // secret values of an applied environment — masked in every progress line / run.log
  const onProgress = (raw: string): void => {
    const event = redact(raw, [...envSecrets, ...(input.mailbox?.secrets ?? [])], false);
    logLines.push(`${new Date().toISOString()}  ${event}`);
    input.onProgress?.(event);
    persistLog();
  };
  const permits = await runPermits(input, { repoDir: process.cwd(), url: input.url }, onProgress);

  // #229: the lib backend records the app's API requests (the run's origin, plus --api-origin) for openapi.derived.json.
  const apiTraffic = cfg.browser.backend === "lib" ? new ApiTrafficRecorder({ origins: parseApiOrigins(input.url, input.apiOrigins) }) : undefined;
  const telemetry = await initTelemetry(cfg);
  const router = new RoleRouter(
    cfg,
    keys,
    budget,
    undefined,
    undefined,
    undefined,
    telemetry.callbackHandler ? [telemetry.callbackHandler] : undefined, // Task 2: thread handler into each LLM call
  ); // L1-01: per-role routing + cost ledger

  const envRun = await startEnvironment(input, cfg, onProgress);
  if (envRun) {
    envSecrets = envRun.applied.secrets;
  }

  let storageState: StorageState | undefined = envRun?.applied.storageState;
  const sessionStore = new SessionStore(resolve(input.sessionsDir ?? ".auth"));
  if (input.sessionFile) storageState = await sessionStore.loadFile(resolve(input.sessionFile));
  // load() (not loadFile): actionable message on a missing named session, not a raw ENOENT (L1-05).
  else if (input.sessionName) storageState = await sessionStore.load(input.sessionName);

  const gateway = makeGateway({
    backend: cfg.browser.backend,
    storageState,
    channel: cfg.browser.channel,
    headless: !input.headed,
    httpCredentials: envRun?.applied.httpCredentials,
    apiTraffic,
  });
  const prompts = new PromptRegistry();
  const artifacts = new ArtifactStore(resolve(input.runsBaseDir ?? defaultRunsBaseDir()));
  const runId = randomUUID();
  const runWriter = await artifacts.openRun(runId);
  // #38: now that the run dir exists, flush run.log on every progress event (best-effort).
  persistLog = () => void runWriter.writeLog(logLines.join("\n")).catch(() => undefined);

  const checklistItems = input.checklistText ? ingestChecklist(input.checklistText) : [];
  const knowledgeText = await loadKnowledge(resolve(input.knowledgeDir ?? "knowledge"), { url: input.url });
  // ADR-0022: design consults the decider only for checklist coverage (there is no repair here).
  const decider = deciderReaches(cfg.decider, { repair: false, checklist: checklistItems.length > 0 })
    ? makeDecider(cfg.decider, { ledger: router.ledger, telemetry, secrets: secretValues(knowledgeText, process.env), warn: onProgress })
    : undefined;
  // #93: cross-run page-understanding cache (keyed by url + page fingerprint) — a re-run on the same
  // page reuses it and skips the ground LLM call. Persist the artifact into the run dir too (durability).
  const understandingCacheDir = resolve(input.understandingCacheDir ?? ".cairn-cache/understanding");
  const onUnderstanding = (map: InteractionMap): void =>
    void runWriter.writeUnderstanding(map).catch(() => undefined);
  // `--fresh` skips this disk read entirely → no "previously STABLE cases" dedup block, so the run
  // generates a full set (clean A/B comparison) instead of only the delta vs. past runs of this URL.
  const experienceText = await experienceForUrl({
    runsBaseDir: resolve(input.runsBaseDir ?? defaultRunsBaseDir()),
    url: input.url,
    currentRunId: runId,
    fresh: input.fresh,
  });
  const styleText = input.styleText ?? styleDirective(input.style ?? "all");
  const languageText = input.language ?? cfg.testCaseLanguage;
  // L1-01: resolve per-role tiers (override ?? profile tier), then build metered invokers.
  const visionTier = cfg.models.vision ?? cfg.models.reasoning;
  const analyzeTier = router.tierFor("worker", visionTier);
  const designTier = router.tierFor("reasoner", cfg.models.reasoning);
  const codegenTier = router.tierFor("worker", cfg.models.bulk);

  const designDeps = {
    gateway,
    prompts,
    analyzeInvoke: router.invoke("worker", analyzeTier),
    designInvoke: router.invoke("reasoner", designTier),
    codegenInvoke: router.invoke("worker", codegenTier),
    // #82: self-critique runs on the worker tier (CAIRN_ROLE_WORKER) to bound cost; built only when opted in.
    critiqueInvoke: input.critique ? router.invoke("worker", codegenTier) : undefined,
    critique: input.critique,
    flow: input.flow,
    maxPages: input.maxPages,
    setup: input.setup,
    // #60: setup planning runs on the worker tier (CAIRN_ROLE_WORKER); built only when opted in.
    setupInvoke: input.setup ? router.invoke("worker", router.tierFor("worker", cfg.models.bulk)) : undefined,
    useVision: analyzeTier.supportsVision,
    understandingCacheDir,
    fresh: input.fresh,
    onUnderstanding,
    checklistText: formatChecklist(checklistItems),
    knowledgeText,
    experienceText,
    styleText,
    languageText,
    apiFlowsText: input.apiFlows ? formatFlowsForPrompt(input.apiFlows) : undefined, // #230
    permitsText: permits.section,
    mailbox: input.mailbox, // ADR-0023 §4: design writes no code; a page that needs e-mail/OTP is marked in progress
    runWriter,
    validate: () => Promise.resolve({ results: [], greenRatio: 0, flakyCount: 0 }),
    maxRepair: 0,
    onProgress,
    // #38 parity with explore: persist study + snapshots the moment observe succeeds, so a mid-run
    // kill still leaves the page study/screenshot/ARIA on disk (best-effort — never break the run).
    onStudy: async (study: PageStudy) => {
      try {
        await runWriter.writeStudy(study);
        if (study.screenshotB64) await runWriter.writeScreenshot(study.screenshotB64);
        await runWriter.writeAria(study.ariaYaml);
      } catch {
        // durability is best-effort
      }
    },
    // Durability: design's loss window is small (END right after designTestCases), but still real — flush
    // the case docs the instant they are designed so an interrupt before the final write keeps them.
    onTestCases: async (testCases: TestCase[], verified: import("../browser/index.js").VerifiedElement[], studyUrl: string) => {
      try {
        const { docs } = buildTestCaseDocs(testCases, verified, suiteFromUrl(studyUrl), checklistItems.length > 0);
        await runWriter.writeTestCases(docs);
      } catch {
        // durability is best-effort
      }
    },
    codeless: true,
    // L1-05: a session was supplied → fail fast if the first page is a login screen (expired session).
    expectAuthenticated: Boolean(input.sessionName || input.sessionFile),
    sessionName: input.sessionName,
  };

  try {
    // Task 2: wrap in a root trace so nested LangChain CallbackHandler generations attach to ONE trace.
    // Fix 2: the entire post-graph evaluation (scores + judges + score-attach) runs INSIDE
    // the callback so judge LLM calls fire the handler while the root span is still active.
    const result = await telemetry.runInTrace(
      "design",
      { metadata: { runId, backend: cfg.browser.backend, profile: cfg.llmProfile, mode: "design" }, input: { url: input.url, runId } },
      async () => {
        const out = await runExploreGraph(designDeps, { url: input.url, runId });

        // (Expired-session detection now fails fast inside the graph's identifyElements node — L1-05.)

        const suite = suiteFromUrl(out.study.url);
        const { docs, autoN, manualN } = buildTestCaseDocs(
          out.testCases,
          out.verified,
          suite,
          checklistItems.length > 0,
        );
        const testCaseFiles = await runWriter.writeTestCases(docs);
        onProgress(
          `design — wrote ${testCaseFiles.length} cases: ${autoN} auto/ATC, ${manualN} manual/MTC (${suite}) → testcases/`,
        );

        const scores: Score[] = deterministicScores({
          study: out.study,
          verified: out.verified,
          testCases: out.testCases,
        });
        try {
          scores.push(
            ...(await judgeTestCases(
              out.testCases,
              out.analysis.pageSemantics,
              router.invoke("judge", cfg.models.judge),
              prompts,
            )),
          );
        } catch {
          // judge optional
        }
        if (checklistItems.length > 0) {
          scores.push(
            await checklistCoverageScore(
              checklistItems,
              out.testCases,
              () => judgeChecklistCoverage(checklistItems, out.testCases, router.invoke("judge", cfg.models.judge), prompts),
              coverageDecider(decider),
            ),
          );
        }

        sendScores(telemetry, scores); // #321: design sent none, explore did
        await runWriter.writeStudy(out.study);
        if (out.study.screenshotB64) await runWriter.writeScreenshot(out.study.screenshotB64);
        await runWriter.writeAria(out.study.ariaYaml);
        // #103: persist a per-page aria/screenshot for every crawled flow node (not just the start page).
        if (out.flowGraph) {
          await runWriter.writeFlowSnapshots(
            out.flowGraph.nodes.map((n, i) => ({
              dir: flowSnapshotPath(i, n.url),
              ariaYaml: n.study.ariaYaml,
              screenshotB64: n.study.screenshotB64,
            })),
          );
        }
        // #61: coverage view (always) + optional gap-case suggestions (--gaps).
        const coveragePages = out.flowGraph
          ? out.flowGraph.nodes.map((n) => ({ url: n.url, elements: n.verified }))
          : [{ url: out.study.url, elements: out.verified }];
        const coverage = computeCoverage({
          pages: coveragePages,
          edges: out.flowGraph?.edges ?? [],
          testCases: out.testCases,
          journeys: out.journeys,
        });
        let gapCases: TestCase[] = [];
        if (input.gaps) {
          const topGaps = coverage.byPage.flatMap((p) => p.gaps).slice(0, 12);
          if (topGaps.length > 0) {
            try {
              gapCases = await designGapCases(
                { gaps: topGaps, pageSemantics: out.analysis.pageSemantics, language: languageText },
                { invoke: router.invoke("worker", router.tierFor("worker", cfg.models.bulk)), prompts },
              );
            } catch {
              // best-effort
            }
          }
        }

        const cost = router.ledger.report(); // L1-01: per-role cost + tokens for this run
        const watchesClicks = cfg.browser.backend === "lib"; // #224: the cli backend watches no click
        if (watchesClicks) await runWriter.writeRequests(out.clicks.flatMap((c) => c.requests));
        await writeTrafficSpec(apiTraffic, runWriter.dir, input.url, [...secretValues(knowledgeText, process.env), ...envSecrets], onProgress);
        if (out.overlays) {
          // #225 review 3: beside the states, whether the write guard was on and what it stopped
          await runWriter.writeOverlays({ overlays: out.overlays, skipped: out.overlaySkipped ?? [], toasts: out.overlayToasts ?? [], ...(out.overlayGuard ?? {}) });
        }
        await runWriter.writeReport({
          schemaVersion: ARTIFACT_SCHEMA_VERSION,
          runId,
          url: out.study.url,
          mode: "design",
          suite,
          pageSemantics: out.analysis.pageSemantics,
          // Each case links to the run's trace when tracing is on and gives a publishable address; else no key.
          testCases: withTraceUrl(out.testCases, await telemetry.traceUrl?.(onProgress)),
          // #219: the run dir moves (CI artifact, Plune), so the report keeps each case file relative to it, with /.
          testCaseFiles: testCaseFiles.map((f) => relative(runWriter.dir, f).split(sep).join("/")),
          scores,
          cost,
          critique: out.critique, // #82: prune/top-up delta (undefined when the pass didn't run)
          flow: flowReportPayload(out.flowGraph, out.journeys, out.setupPlans), // #59/#60: graph + journeys + setup
          coverage, // #61: covered vs observed-but-untested surface
          ...(gapCases.length ? { gapCases } : {}),
          deadClicks: watchesClicks ? deadClicksOf(out.clicks, out.flowGraph?.edges) : undefined, // #224: absent on cli
          ...(out.overlays ? { overlays: out.overlays } : {}), // #225
          ...(out.ambiguous?.length ? { ambiguous: out.ambiguous } : {}), // #226
          ...deciderReportKeys(decider), // ADR-0022: only on an opted-in run
        });
        await writeShadowFile(runWriter.dir, decider).catch(() => onProgress("decider — could not write decider-shadow.json"));
        await runWriter.writeLog(
          [...logLines, "", `summary: mode=design testCases=${out.testCases.length} suite=${suite} runId=${runId}`].join("\n"),
        );

        return {
          runId,
          runDir: runWriter.dir,
          study: out.study,
          analysis: out.analysis,
          testCases: out.testCases,
          testCaseFiles,
          scores,
          cost,
        };
      },
    );

    return result;
  } catch (err) {
    // L1-04 parity with runExploration: write a partial report + a friendly, actionable summary
    // instead of leaking a raw traceback. Study/snapshots/log/cases were already persisted
    // incrementally (onStudy/persistLog/onTestCases), so the partial run is still useful on disk.
    // #276: the traffic recorded so far is a result of its own; a later failure must not discard its OpenAPI draft.
    await writeTrafficSpec(apiTraffic, runWriter.dir, input.url, [...secretValues(knowledgeText, process.env), ...envSecrets], onProgress);
    throw await finalizeFailure(runWriter, {
      runId,
      url: input.url,
      mode: "design",
      error: err,
      cost: router.ledger.report(),
      budget: { used: budget.spent, max: budget.max },
      sessionName: input.sessionName,
      onProgress,
      logLines,
    });
  } finally {
    await gateway.close();
    await telemetry.shutdown();
  }
}

export interface AutomateResult {
  runDir: string;
  specFiles: string[];
  /** #51: the host project's testDir specs were ejected into (undefined in greenfield mode). */
  projectTestDir?: string;
  validation?: ValidationReport;
  /** Per-role cost + tokens for the codegen step(s) (L1-01). */
  cost: CostReport;
  /** Per-run LLM-call budget usage (L1-04, Box 3). */
  budget: BudgetReport;
  /** The repair loop bailed early because it stopped making progress (L1-04 #40). */
  stoppedEarly: boolean;
  /** ADR-0022: failures repair-triage kept out of repair (absent unless something was). */
  notRepaired?: TriageResult[];
  /** ADR-0022: locator replacements proposed in the kept suite's repair hint (absent unless one was). */
  healed?: HealRecord[];
  /** ADR-0022: an active decider's calls and fallbacks (absent without one). */
  decider?: DeciderSummary;
  /** ADR-0024: a human-case run's step ↔ test.step() map (also `step-map.json`); absent for other runs. */
  stepMap?: StepMapEntry[];
  /** #408: expected results of a human case that no assertion of the kept spec names (also in `assess.json`); absent when none. */
  unmatchedExpected?: string[];
  /** #408: checks a repair attempt removed and the kept spec still lacks (also in `assess.json`); absent when none. */
  droppedByRepair?: RepairLoopResult["droppedByRepair"];
  /** #360: with `--repo`, the reusable files offered to the codegen (repo-relative) and whether the kept spec imports each. */
  reusables?: { file: string; used: boolean }[];
  /** K2 (ADR-0025): repair calls (diff diagnosis + repair attempts) used / max; present when the suite was validated. */
  repairBudget?: BudgetReport;
  /** K2 (ADR-0025): the `--diff` re-run of the delivered specs (also `repair.json`, the diff in `repair.diff`). */
  diffRepair?: DiffRepairReport;
}

export interface DiffRepairReport {
  /** `base..head` as read (as given when it could not be read). */
  range: string;
  /** Why the app diff could not be read (no git, no such ref, no change): the repair then ran as before. */
  noDiff?: string;
  verdicts: DiffVerdict[];
  /** `runs/<id>/repair.diff`; an empty file when nothing changed. */
  diffFile: string;
  /** The repaired spec was written where it was delivered (`--apply-repair`). */
  applied: boolean;
  /** Tests a fixme verdict could not be marked on (title not found in the code). */
  unmarked: string[];
  /** Drifted tests whose repair was not kept: their file holds a test kept out of the repair (ADR-0025 §4). */
  notKept: string[];
  /** H-05 (ADR-0027), an ingested suite: the locator renames proposed for drifted tests. */
  renames?: ProposedRename[];
  /** H-05: the renamed tests ran again after `--apply-repair` wrote them. */
  replayed?: boolean;
  /** K3 (ADR-0028): each red test's cause label. */
  causes?: CauseLabel[];
  /** K3, an ingested suite: ≥ 50 % red — one suite-level cause, nothing repaired. */
  suiteFailure?: SuiteFailure;
  /** K4, an ingested suite: red tests in quarantine (no model call). */
  quarantined?: string[];
}

/** The origin of a URL, or undefined when it is not one (#230: the API flows' default address). */
/**
 * A relative import of `file`, with or without its extension: `../../../pages/signup.page` for `pages/signup.page.ts`.
 * ponytail: compares the file name only, so a same-named file in another folder reads as imported; resolve the path if that bites.
 */
function importsFile(code: string, file: string): boolean {
  const stem = (p: string): string => p.replace(/\.[cm]?[jt]sx?$/i, "").split("/").pop()!;
  return [...code.matchAll(/(?:\bfrom|\bimport)\s*\(?\s*['"](\.{1,2}\/[^'"]+)['"]/g)].some((m) => stem(m[1]!) === stem(file));
}

function originOrUndefined(url: string): string | undefined {
  try {
    const { origin } = new URL(url);
    return origin === "null" ? undefined : origin; // file: and custom schemes, a desktop app's window (#405)
  } catch {
    return undefined;
  }
}

/**
 * `automate` command: from ready cases (runDir/testcases/*.md) → @playwright/test code in runDir/tests/.
 * The second half of the decoupled flow (design → automate). Optionally validates (requires a session).
 */
export async function runAutomate(input: {
  runDir: string;
  config: AppConfig;
  /** Base directory for runs/ (default ./runs) — used to resolve a bare run id passed as runDir. */
  runsBaseDir?: string;
  sessionName?: string;
  sessionFile?: string;
  sessionsDir?: string;
  validate?: boolean;
  /** #51: eject specs into an existing Playwright project's testDir instead of runDir/tests. */
  intoProject?: boolean;
  /** #51: explicit project dir for --into-project (detection searches from cwd upward when omitted). */
  projectDir?: string;
  /** #94 (BORROW-05): record a `.webm` per scenario during --validate (review-gate affordance). Default off. */
  screencast?: boolean;
  /** Environment description (Basic Auth → login → start path) for the --validate run; ignored without --validate. */
  environment?: Environment;
  /** Mailbox/TOTP session (src/mailbox, ADR-0023): its addresses, links, codes and TOTP secret are masked in progress, run.log and validation errors. Off when absent. */
  mailbox?: MailboxSession;
  /** #230: saved API flows — the specs use their fixture for data and sign-in preconditions; `api-flows.fixture.ts` is written beside them. */
  apiFlows?: ApiFlowFile;
  /**
   * #230: with `apiFlows`, flows that change data may run against the API's address (the file's baseUrl, else the run's
   * origin). #285: with `validate`, the generated tests may send writes to the run's origin and that API; off: blocked.
   */
  allowMutations?: boolean;
  /** #387: the permits file (`--permits`); default: `plune/permits.json` of the case's repo, else of the current folder, when it is there. */
  permitsFile?: string;
  headed?: boolean;
  /** ADR-0024: repo, seed and header paths of a human-case run (`prepareCaseRun`); a case run without it still works. */
  caseRun?: CaseRun;
  /** K2 (ADR-0025): re-run the specs this run delivered and read the app's `git diff <base>[..<head>]` before repairing. Needs `validate`. */
  diffRange?: string;
  /** K2: the app's git repository (default: the current directory). */
  appRepo?: string;
  /** K2: write the repaired / fixme-marked spec where it was delivered; without it only `repair.diff` is written. */
  applyRepair?: boolean;
  /** K4 (ADR-0028), an ingested suite: forget its quarantined tests first. */
  clearQuarantine?: boolean;
  /** A browser recording of the case's steps; default: `<runDir>/recording.json` when that file exists. */
  recordingFile?: string;
  /** #405: the JSON file of a desktop app: the case is read against its window, and the specs start their own copies of it. */
  appFile?: string;
  onProgress?: (event: string) => void;
}): Promise<AutomateResult> {
  const cfg = input.config;
  if (input.diffRange !== undefined && !input.validate) throw new Error("--diff re-runs the delivered specs: it needs --validate (and a session).");
  if (input.appFile !== undefined) {
    const unused = [
      [input.diffRange !== undefined, "--diff"],
      [input.sessionName !== undefined || input.sessionFile !== undefined, "--session"],
      [input.environment !== undefined, "--env-file"],
      [input.apiFlows !== undefined, "--flows"],
      [cfg.uiChecks, "--ui-checks"],
      [input.permitsFile !== undefined, "--permits"],
    ].flatMap(([on, name]) => (on ? [name] : []));
    if (unused.length) throw new Error(`--app does not work with ${unused.join(", ")}: they are for a page at an address.`);
  }
  const keys = { anthropicApiKey: cfg.anthropicApiKey, openrouterApiKey: cfg.openrouterApiKey, groqApiKey: cfg.groqApiKey };
  const budget = new CallBudget(80); // cost-guardrail: safeguard (normally ~6-10 calls/run)
  let envSecrets: string[] = [];
  const emit = input.onProgress ?? ((): void => undefined);
  const onProgress = (raw: string): void => emit(redact(raw, [...envSecrets, ...(input.mailbox?.secrets ?? [])], false));
  // #40: automate now repairs (multiple codegen calls) → warn as it nears the budget, like explore.
  let warnedBudget = false;
  const onCharge = (used: number, max: number): void => {
    if (!warnedBudget && max > 0 && used / max >= 0.8) {
      warnedBudget = true;
      onProgress(`⚠ approaching the LLM-call budget (${used}/${max} calls — cost guardrail)`);
    }
  };
  const router = new RoleRouter(cfg, keys, budget, undefined, undefined, onCharge); // L1-01 routing + ledger
  const runDir = await resolveRunDir(input.runDir, { runsBaseDir: resolve(input.runsBaseDir ?? defaultRunsBaseDir()) });

  const rep = JSON.parse(await readFile(join(runDir, "report.json"), "utf8")) as {
    url?: string;
    pageSemantics?: string;
    mode?: string;
  };
  let baseUrl = rep.url ?? "";
  const pageSemantics = rep.pageSemantics ?? "";
  const isApi = rep.mode === "api"; // API-7 (#144): report.json's mode (API-4) picks the codegen path.
  // H-05 (ADR-0027): a run made by `cairn ingest` holds the user's own suite, not cases: it is only re-run against a diff.
  if (rep.mode === "ingest") {
    if (input.diffRange === undefined) throw new Error("This run holds an ingested suite (cairn ingest): re-run it with --validate --diff <base>.");
    if (input.sessionName || input.sessionFile || input.environment || input.intoProject) {
      onProgress("automate — an ingested suite runs with its own playwright.config: --session, --env-file and --into-project are not used");
    }
    if (input.permitsFile !== undefined) onProgress("automate — an ingested suite has no write guard: --permits is not used");
    const k = await repairExistingSuite({
      runDir,
      diffRange: input.diffRange,
      appRepo: input.appRepo,
      applyRepair: input.applyRepair,
      quarantineAfter: cfg.quarantineAfter,
      clearQuarantine: input.clearQuarantine,
      invoke: router.invoke("worker", router.tierFor("worker", cfg.models.bulk)),
      onProgress,
    });
    const cost = runCost(router.ledger, budget);
    await writeReceipt(runDir, k.validation, { cost }); // #389
    return {
      runDir,
      specFiles: k.ingested.files.map((f) => join(k.ingested.dir, f.path)),
      projectTestDir: k.ingested.dir,
      validation: k.validation,
      cost,
      budget: { used: budget.spent, max: budget.max },
      stoppedEarly: false,
      repairBudget: k.repairBudget,
      diffRepair: k.report,
    };
  }
  // ADR-0022: automate consults the decider for repair-triage only, inside its web validate ⇄ repair loop. A run
  // that has no such loop builds none: no data notice, no empty shadow file, no report key. It designs nothing, so
  // knowledge is read here for one reason: to know which values the cases may echo and must never be sent.
  const decider =
    deciderReaches(cfg.decider, { repair: Boolean(input.validate) && !isApi && cfg.maxRepair > 0, checklist: false })
      ? makeDecider(cfg.decider, {
          ledger: router.ledger,
          secrets: secretValues(await loadKnowledge(resolve("knowledge"), { url: baseUrl }), process.env),
          warn: onProgress,
        })
      : undefined;
  let notRepaired: TriageResult[] | undefined;
  let healed: HealRecord[] | undefined;

  const tcDir = join(runDir, "testcases");
  const mdFiles = (await readdir(tcDir)).filter((f) => f.endsWith(".md"));

  const artifacts = new ArtifactStore(dirname(runDir));
  const runWriter = await artifacts.openRun(basename(runDir));

  let suite: GeneratedSuite;
  // ADR-0024: a human case (`automate --case`): its steps are the test.step()s, checked after generation.
  const isCase = rep.mode === "case";
  let caseSteps: string[] = [];
  let assessedCases: AssessedCase[] = [];
  let droppedByRepair: RepairLoopResult["droppedByRepair"];
  let found: Reusable[] | undefined;
  let caseTarget: Awaited<ReturnType<typeof resolveProjectTarget>>;
  let validation: ValidationReport | undefined;
  let stoppedEarly = false;
  let environment: string | undefined;
  let repairBudget: BudgetReport | undefined;
  // K2 (ADR-0025): the specs delivered earlier, re-run against the app's diff instead of a fresh generation.
  if (input.diffRange !== undefined && isApi) throw new Error("--diff re-runs browser specs; an API run has no repair loop.");
  // K2: a backup left by a run that was killed mid-repair is the only good copy of the delivered specs: put it back first.
  const backup = join(runWriter.dir, "repair-delivered.tmp");
  if (input.diffRange !== undefined && (await readdir(backup).then(() => true, () => false))) {
    await rmrf(join(runWriter.dir, "tests"));
    await cp(backup, join(runWriter.dir, "tests"), { recursive: true });
    await rmrf(backup);
    onProgress("repair — an interrupted --diff run left its backup: runs/<id>/tests is put back as it was delivered");
  }
  const delivered = input.diffRange !== undefined ? await readDelivered(runWriter.dir) : undefined;
  let diffRepair: { range: string; noDiff?: string; verdicts: DiffVerdict[] } | undefined;
  /** #386: the delivered spec's red tests as first seen, and each repair attempt's results (none: its code had errors and did not run). */
  let redDelivered: ValidationReport["results"] = [];
  const repairRuns: (ValidationReport["results"] | undefined)[] = [];
  /** K2: tests kept out of the repair — a fixme verdict, or a test the delivered code already marks fixme/skip. */
  const held = new Set<string>();
  /** K2: the delivered specs live in this run's tests/, which the validation rewrites: they are put back afterwards. */
  const home = delivered ? await sameDir(delivered.dir, join(runWriter.dir, "tests")) : false;

  if (isApi) {
    // Every field a request needs (method/path/params/body/expected status) is already fully
    // structured in the ATC case — deterministic templating, no LLM (same reasoning as API-2's case
    // generation). No browser either, so --validate (web's repair/session loop) doesn't apply here.
    const apiCases: ReturnType<typeof parseApiTestCaseMd>[] = [];
    for (const f of mdFiles) apiCases.push(parseApiTestCaseMd(await readFile(join(tcDir, f), "utf8")));
    onProgress(`automate — ${apiCases.length} API case(s) from ${displayPath(tcDir)}`);
    if (input.validate) onProgress("automate — --validate needs a browser/session (web-only); skipping for an API run.");
    if (input.apiFlows) onProgress("automate — --flows is for UI tests; an API run's cases do not use it.");
    if (input.permitsFile !== undefined) onProgress("automate — --permits is for UI tests; an API run's cases do not use it.");
    suite = automateApiCases(apiCases, { baseUrl });
  } else {
    const allCases: ReturnType<typeof parseTestCaseMd>[] = [];
    for (const f of mdFiles) {
      const md = await readFile(join(tcDir, f), "utf8");
      allCases.push(isCase ? parseHumanCase(md) : parseTestCaseMd(md));
    }
    // Only auto/ATC — manual/MTC cases are NOT automated (they are manual).
    const cases = allCases.filter(isAutomated);
    assessedCases = isCase ? cases.map((c) => ({ ...c, named: true as const })) : cases;
    const skipped = allCases.length - cases.length;
    onProgress(`automate — ${cases.length} auto cases (skipped manual/MTC: ${skipped}) from ${displayPath(tcDir)}`);

    // #387: not for a desktop app, whose window's requests the guard sees through more than one session.
    const permits = input.appFile === undefined ? await runPermits(input, { repoDir: input.caseRun?.repoDir ?? process.cwd(), url: baseUrl, runDir: runWriter.dir }, onProgress) : { permits: [], section: undefined };
    const invoke = router.invoke("worker", router.tierFor("worker", cfg.models.bulk));
    const prompts = new PromptRegistry();
    let caseSection: string | undefined;
    // #405: the app starts once before any model call: one that does not start costs nothing, and the codegen gets its window.
    const desktop = input.appFile === undefined ? undefined : await studyDesktopApp(input.appFile);
    if (desktop) {
      envSecrets = desktop.secrets;
      baseUrl = desktop.url;
      onProgress(`automate — the app's window was read: ${desktop.elements} element(s)`);
    }
    const caseRun: CaseRun = input.caseRun ?? { specHeader: { spec: `testcases/${mdFiles[0] ?? ""}` } };
    if (isCase) {
      caseSteps = cases.flatMap((c) => c.steps);
      const repoDir = caseRun.repoDir;
      // A spec that imports the repo's page objects belongs in the testDir of a config inside the repo (ADR-0024 §4).
      const configPath = repoDir ? await findPlaywrightConfig(repoDir) : undefined;
      caseTarget =
        repoDir && configPath && resolveInside(repoDir, relative(repoDir, configPath))
          ? await resolveProjectTarget({ dir: dirname(configPath) })
          : undefined;
      const specDir = caseTarget?.testDir ?? join(runWriter.dir, "tests");
      found = repoDir ? await findReusables(repoDir) : undefined;
      const reusables = repoDir && found ? formatReusables(found, { repoDir, specDir }) : "";
      const seed = caseRun.seedFile
        ? { path: importPath(specDir, caseRun.seedFile), content: (await readInputFile(caseRun.seedFile, "Seed spec")).slice(0, 8000) }
        : undefined;
      caseSection = caseCodegenSection({ steps: caseSteps, expected: cases.flatMap((c) => c.expected), reusables, seed });
      onProgress(
        `automate — human case: ${caseSteps.length} step(s) → test.step()` +
          (repoDir ? ` · ${reusables ? reusables.split("\n").length : 0} reusable file(s) in ${displayPath(repoDir)}` : "") +
          (seed ? ` · seed ${caseRun.specHeader.seed ?? seed.path}` : "") +
          (caseTarget ? ` · spec → ${displayPath(caseTarget.testDir)}` : ""),
      );
    }
    if (desktop) caseSection = [caseSection, desktopCodegenSection(desktop)].filter(Boolean).join("\n\n");
    // The browser recording of the steps (Plune's recording context): pages, shared components and recorded locators, so the
    // code is laid out as Page Objects. A file that does not read is left out with a warning, never a failure.
    const recordingPath = input.recordingFile ? resolve(input.recordingFile) : join(runDir, "recording.json");
    const recordingRaw = await readFile(recordingPath, "utf8").catch(() => undefined);
    if (recordingRaw === undefined && input.recordingFile) onProgress(`⚠ recording not read: ${displayPath(recordingPath)}`);
    if (recordingRaw !== undefined) {
      const parsed = parseRecording(recordingRaw);
      if (!parsed.ok) onProgress(`⚠ recording left out (${parsed.reason}): ${displayPath(recordingPath)}`);
      else {
        const section = recordingCodegenSection(parsed.recording, isCase ? caseSteps.length : undefined);
        caseSection = caseSection ? `${caseSection}\n\n${section}` : section;
        onProgress(`automate — recording: ${parsed.recording.steps.length} recorded step(s)`);
      }
    }
    // ADR-0021 §4: the target repo's memory (the case's --repo, else the cwd) goes into the codegen prompt.
    const memory = await loadProjectMemory(caseRun.repoDir ?? process.cwd());
    onProgress(`automate — ${memoryProgressLine(memory)}`);
    // #230: with flows, the codegen is told about them and the suite carries the fixture module the specs import.
    const flows = input.apiFlows;
    const flowsText = flows ? formatFlowsForPrompt(flows) : undefined;
    const apiBase = flows ? (flows.baseUrl ?? originOrUndefined(baseUrl)) : undefined;
    const fixture = flows
      ? renderFlowFixture(flows, { baseUrl: apiBase, allowMutationsFor: input.allowMutations ? apiBase : undefined })
      : undefined;
    if (flows) {
      onProgress(
        `automate — ${flows.flows.length} API flow(s) → ${FLOW_FIXTURE_FILE}` +
          (input.allowMutations && apiBase ? ` · flows that change data may run against ${new URL(apiBase).origin}` : " · flows that change data are skipped (no --allow-mutations)"),
      );
    }
    // ADR-0023 §4: a case step that names the letter or a code from it → the specs take the mailbox steps (when on).
    const mail = mailboxNeed(
      { fields: [], text: "", steps: cases.flatMap((c) => c.steps) },
      { enabled: input.mailbox !== undefined, totpSecretEnv: input.mailbox?.totpSecretEnv },
    );
    if (mail) {
      onProgress(
        mail.steps
          ? `automate — ${mail.reason}: the specs take the steps ${mail.steps.map((s) => s.action).join(" → ")} (${MAILBOX_FIXTURE_FILE})`
          : `automate — ${mail.reason}: this needs e-mail/OTP, and the mailbox steps are off (no MailboxSession), so none is added`,
      );
    }
    const mailSection = mail?.steps ? mailboxPromptSection(mail) : undefined;
    // The code is written from the words of a case: without a look at the app every name and option in it is a guess.
    let lookAtApp: (() => Promise<string>) | undefined;
    let screens: Promise<string> | undefined;
    // in parts, as explore does: one reply is capped, and 25 cases ended in the middle of a file
    const writeSuite = batchedGenerator(cases, async (some, repairHint) =>
      automateCases(some, { baseUrl: desktop ? redact(baseUrl, envSecrets, false) : baseUrl, pageSemantics, apiFlows: flowsText, mailbox: mailSection, caseSection, memory: memory.section || undefined, permits: permits.section, allowMutations: input.allowMutations && input.validate, screens: await (screens ??= lookAtApp?.()) }, { invoke, prompts }, repairHint),
    );
    const buildSuite = async (repairHint?: string): Promise<GeneratedSuite> => {
      const s = await writeSuite(repairHint);
      const withFlows = fixture ? withFlowFixture(s, fixture) : s;
      const out = mailSection && input.mailbox ? withMailboxFixture(withFlows, input.mailbox.codeSecrets) : withFlows;
      const headed = isCase ? withSpecHeaders(out, caseRun.specHeader) : out;
      if (desktop) return withDesktopFixture(headed); // #405: last, so every other fixture gets the app's window too
      return cfg.uiChecks ? withUiChecks(headed, baseUrl) : headed; // ADR-0026

    };

    let sessionPath: string | undefined;
    const sessionStore = new SessionStore(resolve(input.sessionsDir ?? ".auth"));
    if (input.sessionFile) sessionPath = resolve(input.sessionFile);
    else if (input.sessionName) sessionPath = sessionStore.pathFor(input.sessionName);
    // #250: the run only passes this path on. Playwright reads the file in every test and its parse error quotes it, so
    // an unread bad file would become every test's failure text, and the repair hint. It stops here, in one fixed line.
    if (input.validate && input.sessionFile) await sessionStore.loadFile(resolve(input.sessionFile));
    else if (input.validate && input.sessionName) await sessionStore.load(input.sessionName);

    // Environment for the validation run: Basic Auth for the context, the post-login session for use.storageState.
    const envRun = input.validate ? await startEnvironment(input, cfg, onProgress) : undefined;
    if (envRun) {
      envSecrets = envRun.applied.secrets;
      if (envRun.sessionPath) sessionPath = envRun.sessionPath;
    }
    // #250: the fixture reads these from the environment while a test runs, so a failure's text can repeat them, and
    // that text goes into the repair hint, the triage, the report and the progress lines.
    if (flows) envSecrets = [...envSecrets, ...flowEnvSecrets(flows)];

    if (input.validate) {
      // Onboarding guardrail: validation runs the generated suite → fail fast with a copy-paste fix
      // before spending LLM calls on codegen. FIX B (0.3.3): pass the channel — skipped when a system
      // browser is configured (the bug: `automate --validate` fired this even with BROWSER_CHANNEL=chrome).
      if (!desktop) ensureBrowsersInstalled({ channel: cfg.browser.channel }); // an app brings its own
      // ADR-0022 locator-heal: automate has no browser of its own. One opens only when a heal needs it — the lib
      // backend (it counts matches), with the run's session, on the design run's start page — and closes with the loop.
      // ponytail: not for a desktop app (#405): its start window rarely shows what a failed step was looking at.
      const healBrowser = !desktop && decider?.uses.has("locator-heal")
        ? lazyGateway(async () =>
            makeGateway({
              backend: "lib",
              storageState: sessionPath ? await sessionStore.loadFile(sessionPath) : undefined,
              channel: cfg.browser.channel,
              httpCredentials: envRun?.applied.httpCredentials,
            }),
          )
        : undefined;
      const heal = decider && healBrowser ? makeHeal({ decider, gateway: healBrowser, url: baseUrl }) : undefined;
      const runTests = join(runWriter.dir, "tests");
      // ADR-0024: written for the repo's testDir, validated here — repo imports re-pointed for this copy only.
      const specHome = delivered?.dir ?? caseTarget?.testDir;
      const writeForRun = (s: GeneratedSuite): Promise<string[]> =>
        runWriter.writeSuite(specHome && resolve(specHome) !== resolve(runTests) ? rebaseImports(s, { from: specHome, to: runTests }) : s);
      const knownSecrets = secretValues(await loadKnowledge(resolve("knowledge"), { url: baseUrl }), {});
      if (!desktop) {
        lookAtApp = async () => {
          const browser = makeGateway({
            backend: "lib",
            storageState: sessionPath ? await sessionStore.loadFile(sessionPath) : undefined,
            channel: cfg.browser.channel,
            httpCredentials: envRun?.applied.httpCredentials,
          });
          try {
            const first = await browser.observe({ url: baseUrl });
            const read = await readScreens(browser, { url: first.url, aria: first.ariaSnapshot }, { onProgress });
            return screensSection(read, (s) => redactKnown(redact(s, [...envSecrets, ...(input.mailbox?.secrets ?? [])], false), knownSecrets));
          } catch (e) {
            const why = e instanceof Error ? e.message : String(e);
            const down = why.includes("ERR_CONNECTION_REFUSED") ? brokenEnvironment(why, baseUrl) : undefined;
            if (down) throw new Error(`Validation cannot start: ${down}. No code was written and no model call was made; start the app and run again.`);
            onProgress(`screens — skipped (${e instanceof Error ? e.message.split("\n")[0] : String(e)})`);
            return "";
          } finally {
            await browser.close();
          }
        };
      }
      const projectConfig = desktop ? undefined : caseTarget?.configPath;
      const projectUrl = projectConfig ? projectBaseUrl(await readFile(projectConfig, "utf8"), baseUrl) : undefined;
      const validateOnce = async (): Promise<ValidationReport> =>
        redactValidation(
          await validateSuite(runWriter.dir, {
            storageStatePath: sessionPath,
            channel: cfg.browser.channel,
            workers: cfg.playwrightWorkers,
            screencast: input.screencast,
            httpCredentialsEnv: envRun?.applied.httpCredentialsEnv,
            // A flow's requests carry its secrets and whatever it captured: a trace would keep every header.
            secretsInRun: envSecrets.length > 0 || input.mailbox !== undefined || flows !== undefined,
            // #285: the run's origin and the flows' API are guarded unless --allow-mutations.
            allowWrites: input.allowMutations,
            permits: permits.permits,
            guardOrigins: [baseUrl, apiBase].flatMap((u) => originOrUndefined(u ?? "") ?? []),
            flowsFixture: fixture !== undefined,
            ...(input.appFile === undefined ? {} : { appFile: input.appFile }),
            ...(projectUrl ? { baseURL: projectUrl } : {}),
            log: onProgress,
          }),
          [...envSecrets, ...(input.mailbox?.secrets ?? [])],
          knownSecrets,
        );
      // K2: the delivered spec runs first; its failures are read against the app diff before anything is repaired.
      let verdicts: DiffVerdict[] = [];
      let lastResults: ValidationReport["results"] = []; // #405: with the window each red test ended on
      const windows: string[] = [];
      let lastSuite: GeneratedSuite | undefined;
      let diagnosisMax = 0;
      let diagnosisUsed = 0;
      let initial: { suite: GeneratedSuite; validation: ValidationReport } | undefined;
      if (home) await cp(runTests, backup, { recursive: true });
      try {
      if (delivered) {
        const diff = await readAppDiff(resolve(input.appRepo ?? "."), input.diffRange ?? "");
        if ("reason" in diff) onProgress(`repair — no app diff: ${diff.reason}; repairing as before`);
        else onProgress(`repair — app diff ${diff.range}: ${diff.hunks.length} hunk(s)`);
        await writeForRun(delivered.suite);
        let first = await validateOnce();
        // Playwright reports a fixme/skip test as not passed: one the code already holds back is not red, nor repaired.
        for (const t of heldInCode(delivered.suite, first.results.filter((r) => r.status !== "passed").map((r) => r.test))) held.add(t);
        first = withoutTests(first, held);
        // ADR-0026: a red UI check is a finding about the page; the diff diagnosis never turns it into a fixme.
        // #406: nor a file that did not load, which holds no test to mark.
        const failed = first.results.filter((r) => r.status !== "passed" && !r.notLoaded && !r.test.startsWith(UI_CHECKS_PREFIX));
        if (!("reason" in diff)) {
          diagnosisMax = 1;
          if (failed.length) {
            diagnosisUsed = 1;
            try {
              verdicts = await diagnoseFailures(failed, { diff, suite: delivered.suite }, invoke);
            } catch (e) {
              onProgress(`repair — the diff diagnosis failed (${e instanceof Error ? e.message : String(e)}); repairing as before`);
            }
            for (const v of verdicts) onProgress(`repair — ${v.test}: ${v.verdict}${v.hunk ? ` [diff: ${v.hunk}]` : ""} — ${v.diagnosis}`);
            const fixme = verdicts.filter((v) => v.verdict !== "drift");
            for (const v of fixme) held.add(v.test);
            if (fixme.length) onProgress(`repair — ${fixme.length} test(s) → test.fixme with the diagnosis, not repaired`);
            first = withoutTests(first, held);
          }
        }
        diffRepair = { range: "reason" in diff ? (input.diffRange ?? "") : diff.range, ...("reason" in diff ? { noDiff: diff.reason } : {}), verdicts };
        redDelivered = failed;
        initial = { suite: delivered.suite, validation: first };
      }
        // #40: validate ⇄ repair ⇄ keep-best (+ no-progress early-stop) — the SAME convergence the explore
        // graph uses, instead of a single one-shot generation. Lifts the decoupled flow to explore-grade green.
        // K2: a delivered spec left with no failure (green, or every failure fixme'd) has nothing to repair.
        const nothingLeft = initial !== undefined && !initial.validation.results.some((r) => r.status !== "passed");
        const result: RepairLoopResult = nothingLeft && initial
          ? { bestSuite: initial.suite, bestValidation: initial.validation, attempts: 0, stoppedEarly: false }
          : await runRepairLoop({
          initial,
          generate: async (hint) => {
            let seen = "";
            if (desktop && hint) {
              const shown = windowAtFailure(lastResults, desktop.ariaSnapshot);
              if (shown && !windows.includes(shown)) windows.push(shown);
              seen = desktopRepairSection(lastSuite, windows);
            }
            // K2: drifted tests carry what the diff did to them into the same repair.
            const s = await buildSuite([hint, driftHint(verdicts), seen].filter(Boolean).join("\n") || undefined);
            lastSuite = desktop && { ...s, files: s.files.filter((f) => f.path !== DESKTOP_FIXTURE_FILE) };
            await writeForRun(s);
            repairRuns.push(undefined);
            return s;
          },
          validate: async () => {
            const v = held.size ? withoutTests(await validateOnce(), held) : await validateOnce();
            lastResults = v.results;
            if (repairRuns.length) repairRuns[repairRuns.length - 1] = v.results;
            return v;
          },
          maxRepair: cfg.maxRepair,
          onProgress,
          moved: desktop && ((v) => {
            const shown = windowAtFailure(v.results, desktop.ariaSnapshot);
            return shown !== "" && !windows.includes(shown);
          }),
          lint: (s) => lintHint(lintSuite(s)), // #57: feed fragile-pattern findings into repair
          // #226: pointer clicks, forced clicks and blind positions are repaired before the run; ADR-0024: so is a lost
          // case step — as an error, because a spec that skips a step can still pass.
          errors: isCase ? (s) => [...lintErrors(s), ...stepMapErrors(mapSteps(caseSteps, s))] : lintErrors,
          broken: desktop ? undefined : (error) => brokenEnvironment(error, baseUrl),
          triage: decider?.uses.has("repair-triage") ? makeTriage(decider, heal) : undefined,
          heal,
        });
        suite = result.bestSuite;
        validation = result.bestValidation;
        stoppedEarly = result.stoppedEarly;
        notRepaired = result.notRepaired;
        healed = result.healed;
        droppedByRepair = result.droppedByRepair;
        environment = result.environment;
        repairBudget = { used: diagnosisUsed + result.attempts, max: diagnosisMax + cfg.maxRepair };
      } finally {
        await healBrowser?.close();
        // K2: the run's tests/ held the delivered specs: back as they were, even when the repair threw.
        if (home) {
          await rmrf(runTests);
          await cp(backup, runTests, { recursive: true });
          await rmrf(backup);
        }
      }
      onProgress(
        delivered && validation.results.length === 0
          ? "automate — validation: every red test is held back as fixme; none left to run"
          : environment
          ? `automate — validation: the tests were not judged: ${environment}`
          : `automate — validation: ${greenShare(validation)}${stoppedEarly ? " · stopped early (no progress)" : ""}`,
      );
    } else {
      suite = await buildSuite(); // single pass — repair needs validation to measure progress
    }
  }

  let specFiles: string[];
  let ejected: Awaited<ReturnType<typeof ejectToProjectIfRequested>> = {};
  let diffReport: DiffRepairReport | undefined;
  if (delivered && diffRepair) {
    // K2: the delivered spec changes only with --apply-repair; the run keeps the proposal as a diff either way.
    // A file holding a held-back test keeps its delivered text: the regenerated one may have rewritten that test.
    const kept = keepHeldFiles(delivered.suite, suite, [...held]);
    const isLost = (test: string): boolean => {
      const i = fileOfTest(delivered.suite, test);
      return i < 0 || kept.reverted.includes(delivered.suite.files[i]!.path);
    };
    const notKept = diffRepair.verdicts.filter((v) => v.verdict === "drift" && isLost(v.test)).map((v) => v.test);
    // the run after the replacement was of code that is not kept: it says nothing about the spec this run leaves
    if (kept.reverted.length) {
      healed = healed?.map((h) => {
        const out = { ...h };
        if (isLost(h.test)) delete out.rerunPassed;
        return out;
      });
    }
    if (notKept.length) {
      onProgress(`repair — not kept for ${notKept.join(", ")}: the file also holds a test held back as fixme`);
      // the report then speaks of the kept suite: a drift repair that was dropped is not a pass
      if (validation) {
        const results = validation.results.map((r) => (notKept.includes(r.test) ? { test: r.test, status: "failed" as const, error: "repair not kept: its file holds a test held back as fixme" } : r));
        validation = { ...validation, results, greenRatio: results.length ? results.filter((r) => r.status === "passed").length / results.length : 0 };
      }
    }
    const marked = markFixme(kept.suite, diffRepair.verdicts.filter((v) => v.verdict !== "drift"));
    if (marked.unmarked.length) onProgress(`repair — no test() titled ${marked.unmarked.join(", ")} found to mark as fixme`);
    suite = marked.suite;
    const diffFile = join(runWriter.dir, "repair.diff");
    const text = await repairDiff(delivered.suite, suite);
    await writeFile(diffFile, text, "utf8");
    const changed = JSON.stringify(suite.files) !== JSON.stringify(delivered.suite.files);
    const applied = Boolean(input.applyRepair && changed);
    // ponytail: files the repair renamed or dropped stay in place on --apply-repair; the diff shows them.
    if (applied) await writeSuiteTo(delivered.dir, suite);
    if (!home) await rmrf(join(runWriter.dir, "tests")).catch(() => undefined); // the validation copy of specs that live elsewhere
    else if (!changed) onProgress("repair — nothing to change in the delivered spec");
    /** #386: what this run did about one red test. */
    const tried = (test: string): string[] => {
      const v = diffRepair!.verdicts.find((x) => x.test === test);
      const notes = [diagnosisNote(v, diffRepair!.noDiff)];
      if (v && v.verdict !== "drift") return [...notes, marked.unmarked.includes(test) ? "test.fixme not proposed: no test() with this title found" : `test.fixme ${applied ? "written" : "proposed"}`];
      if (!repairRuns.length) notes.push("no repair attempt ran");
      repairRuns.forEach((results, i) => {
        const r = results?.find((x) => x.test === test);
        const said = !results ? "not run, its code had errors" : !r ? "no test with this title in the rewritten spec" : `${r.status}${r.error && r.status !== "passed" ? `: ${r.error}` : ""}`;
        notes.push(`repair attempt ${i + 1}: ${said}`);
      });
      if (notKept.includes(test)) notes.push("the repair was not kept: its file holds a test held back as fixme");
      return notes;
    };
    const causes = labelFailures(redDelivered, diffRepair.verdicts, {
      planned: (t) => plannedSteps(delivered.suite, t),
      tried,
      mask: (text) => redact(text, [...envSecrets, ...(input.mailbox?.secrets ?? [])]),
    });
    diffReport = { ...diffRepair, causes, diffFile, applied, unmarked: marked.unmarked, notKept };
    await writeFile(join(runWriter.dir, "repair.json"), JSON.stringify(diffReport, null, 2), "utf8");
    if (changed) {
      onProgress(`repair — proposal → ${displayPath(diffFile)}${applied ? ` · applied to ${displayPath(delivered.dir)}` : " · not applied (--apply-repair writes it to the spec)"}`);
    }
    specFiles = delivered.suite.files.flatMap((f) => resolveInside(delivered.dir, f.path) ?? []);
    if (!home) ejected = { projectTestDir: delivered.dir };
  } else {
    // #51: eject into an existing Playwright project when requested; else write to runDir/tests as before.
    ejected = await ejectToProjectIfRequested({
      intoProject: input.intoProject || caseTarget !== undefined,
      projectDir: caseTarget?.configPath ? dirname(caseTarget.configPath) : input.projectDir,
      suite,
      runWriter,
      onProgress,
    });
    if (ejected.projectTestDir) {
      specFiles = ejected.projectSpecFiles ?? [];
    } else {
      specFiles = await runWriter.writeSuite(suite); // final/best suite on disk
      onProgress(`automate — ${specFiles.length} spec file(s) → tests/`);
    }
    // K2: where the specs went, so a later `automate --diff` re-runs these very files ("tests" = inside this run).
    const dir = ejected.projectTestDir ?? join(runWriter.dir, "tests");
    await writeFile(
      join(runWriter.dir, "specs.json"),
      JSON.stringify({ dir: ejected.projectTestDir ?? "tests", files: specFiles.map((f) => relative(dir, f).split(sep).join("/")) }, null, 2),
      "utf8",
    );
  }

  const cost = runCost(router.ledger, budget); // L1-01: per-role cost + tokens for the codegen step(s)
  // #389: the receipt is made to be passed on, and a page's name for an element can hold what the run signed in with
  const mask = (text: string): string => redact(text, [...envSecrets, ...(input.mailbox?.secrets ?? [])], false);
  await writeReceipt(runWriter.dir, validation, {
    cost,
    ...(healed ? { healed: healed.map((h) => ({ ...h, from: mask(h.from), to: mask(h.to) })) } : {}),
  });
  const assessed = await writeAssessment(runWriter.dir, suite, assessedCases, onProgress, droppedByRepair); // #390
  const unmatchedExpected = assessed.criteria.flatMap((c) => c.unmatched ?? []);

  // ADR-0024: the traceability link scenario step ↔ test.step(), read from the code that was kept.
  const stepMap = isCase ? mapSteps(caseSteps, suite) : undefined;
  if (stepMap) {
    await writeFile(join(runWriter.dir, "step-map.json"), JSON.stringify(stepMap, null, 2), "utf8");
    const missing = stepMap.filter((e) => !e.testStep).length;
    onProgress(`automate — step map: ${stepMap.length - missing}/${stepMap.length} case step(s) have a test.step()`);
  }
  // #360: what --repo offered, and whether the kept spec imports it: a spec that ignores it says so in the run output.
  const reusables = found?.map((r) => ({ file: r.file, used: suite.files.some((f) => importsFile(f.content, r.file)) }));
  const budgetReport: BudgetReport = { used: budget.spent, max: budget.max };
  // Its own name: the run dir may already hold design's decider-shadow.json.
  await writeShadowFile(runWriter.dir, decider, "decider-shadow-automate.json").catch(() =>
    onProgress("decider — could not write decider-shadow-automate.json"),
  );
  return {
    runDir: runWriter.dir,
    specFiles,
    projectTestDir: ejected.projectTestDir,
    validation,
    stoppedEarly,
    cost,
    budget: budgetReport,
    ...deciderReportKeys(decider, notRepaired, healed),
    ...(stepMap ? { stepMap } : {}),
    ...(unmatchedExpected.length ? { unmatchedExpected } : {}),
    ...(droppedByRepair ? { droppedByRepair } : {}),
    ...(reusables ? { reusables } : {}),
    ...(repairBudget ? { repairBudget } : {}),
    ...(diffReport ? { diffRepair: diffReport } : {}),
  };
}
