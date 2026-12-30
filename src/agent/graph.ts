import { capture, type PageStudy } from "../observe/index.js";
import { parseAriaSnapshot } from "../observe/parse-aria.js";
import { readScreens, screensSection } from "../observe/screens.js";
import { analyzePage, type PageAnalysis } from "../analyze/index.js";
import { designTestCases, type TestCase } from "../design/index.js";
import { critiqueCases, type CritiqueDelta } from "../design/critique.js";
import { findBetweenCriteria, type AnswerCase, type OwnerQuestion } from "../design/between.js";
import { markAnswers, settleToday } from "./today.js";
import { crawlFlow, type FlowGraph } from "../flow/crawl.js";
import { designJourneys } from "../flow/journey.js";
import { planSetup, type SetupPlan } from "../flow/setup.js";
import { buildJourneySetupSuite } from "../codegen/journey-setup.js";
import { isAutomated, type JourneyCase } from "../design/schema.js";
import { batchedGenerator, generateSuite, type GeneratedSuite } from "../codegen/index.js";
import { mailboxPromptSection, withMailboxFixture } from "../codegen/mailbox.js";
import { withUiChecks } from "../codegen/ui-checks.js";
import { mailboxNeed, type MailboxNeed } from "../mailbox/rule.js";
import type { MailboxSession } from "../mailbox/session.js";
import { probeTransitions, type Transition } from "../probe/index.js";
import { looksLikeLoginPage, expiredSessionMessage } from "../session/index.js";
import {
  fingerprintPage,
  loadUnderstanding,
  saveUnderstanding,
  buildInteractionMap,
  analysisFromMap,
  type InteractionMap,
} from "../documentarian/index.js";
import { findConsentDismiss, describeObserveError } from "./observe-guard.js";
import { runRepairLoop, withoutSnapshot, type RepairLoopResult } from "./repair-loop.js";
import { lintErrors, knownFromOverlays } from "../codegen/lint.js";
import { makeTriage, type TriageResult } from "../decider/uses/repair-triage.js";
import { makeHeal, type HealRecord } from "../decider/uses/locator-heal.js";
import type { Decider } from "../decider/types.js";
import type { ValidationReport } from "../validate/index.js";
import { greenShare } from "../validate/receipt.js";
import { brokenEnvironment } from "./failure-cause.js";
import type { RunWriter } from "../artifacts/index.js";
import type { BlockedRequest, BrowserGateway, ClickEffect, VerifiedElement } from "../browser/index.js";
import type { AmbiguousFinding } from "../browser/types.js";
import { exploreOverlays, nameOverlays } from "./overlays.js";
import { formatOverlays, type OverlayState } from "../observe/overlays.js";
import type { PromptRegistry } from "../prompts/index.js";
import type { StructuredInvoke } from "../llm/structured.js";

/** Graph dependencies — injected (real in runExploration, fake in tests). */
export interface ExploreDeps {
  gateway: BrowserGateway;
  prompts: PromptRegistry;
  analyzeInvoke: StructuredInvoke;
  designInvoke: StructuredInvoke;
  codegenInvoke: StructuredInvoke;
  /** #82: worker-tier invoker for the design-time self-critique pass. Absent → pass is skipped. */
  critiqueInvoke?: StructuredInvoke;
  /** #82: run the self-critique pass (prune + technique top-up). Conservative default: off. */
  critique?: boolean;
  /** #59: follow in-app navigation, build a page/flow graph, design multi-page journey cases. Opt-in. */
  flow?: boolean;
  /** #59: max pages to crawl when `flow` is on (page cap — cost guardrail). Default 1 (single page). */
  maxPages?: number;
  /** #60: plan + emit starting-state setup (fixtures / API seed) for journeys. Opt-in. */
  setup?: boolean;
  /** #60: worker-tier invoker for setup planning (precondition extraction). Absent → no setup. */
  setupInvoke?: StructuredInvoke;
  useVision: boolean;
  /** #63: pre-formatted goal directive ({@link formatGoal}) — biases observe (element pick) + design. "" → no bias. */
  goalText?: string;
  checklistText?: string;
  knowledgeText?: string;
  experienceText?: string;
  styleText?: string;
  languageText?: string;
  /** #230: the available API flows for design (`formatFlowsForPrompt`); absent → the design prompt is unchanged. */
  apiFlowsText?: string;
  /** #387: the actions a person permitted (`permitsSection`), for design and codegen; absent → both prompts are unchanged. */
  permitsText?: string;
  /** ADR-0026 (#62): add the UI-checks spec (axe, layout defects, visual diff per breakpoint) to every generated suite. */
  uiChecks?: boolean;
  runWriter: RunWriter;
  /** Runs and classifies an already-written suite (injected so the graph can be tested without a browser). */
  validate: (runDir: string) => Promise<ValidationReport>;
  maxRepair: number;
  /** Live per-node progress (for CLI/log). */
  onProgress?: (event: string) => void;
  /**
   * Called with the page study the moment `observe` succeeds (after any consent-wall dismissal) —
   * lets the caller persist study/snapshots immediately so a mid-run kill doesn't lose everything
   * (L1-04, #38). Best-effort: a throw here must not break the run.
   */
  onStudy?: (study: PageStudy) => void | Promise<void>;
  /**
   * Called with the freshly designed cases the moment `designTestCases` succeeds — mirrors onStudy
   * (#38) so an interrupt during the later codegen/validate phase doesn't lose the generated cases.
   * Best-effort: a throw here must not break the run. `studyUrl` lets the caller derive the SAME
   * suite label the final write uses, so the early and final writes produce identical files.
   */
  onTestCases?: (testCases: TestCase[], verified: VerifiedElement[], studyUrl: string) => void | Promise<void>;
  /**
   * #93: cross-run cache dir for the page-understanding artifact. When set, a run on a page whose
   * fingerprint matches a cached map REUSES it and skips the ground (analyzePage) LLM call. Undefined
   * → caching off (behavior unchanged). The dir is keyed internally by url + page fingerprint.
   */
  understandingCacheDir?: string;
  /** #93: ignore a cached understanding for this run (forces a fresh ground call). Mirrors `--fresh`. */
  fresh?: boolean;
  /**
   * #93: called with the freshly built interaction map (mirrors onStudy/onTestCases) so the caller can
   * persist it as the run's first-class artifact (page-understanding.json). Best-effort: a throw here
   * must not break the run.
   */
  onUnderstanding?: (map: InteractionMap) => void | Promise<void>;
  /** The user allowed data changes: the cases and the tests perform them. Absent → they are left to a person. */
  allowMutations?: boolean;
  /** Hides the run's secrets in page text that goes to the model. */
  maskText?: (s: string) => string;
  /** `--between`: look for what the criteria do not say. Built only when opted in. */
  betweenInvoke?: StructuredInvoke;
  /** Codeless mode: stop after designTestCases (cases only, no codegen/validate). */
  codeless?: boolean;
  /**
   * A session was supplied → we EXPECT to land on an authenticated page. If the first page
   * looks like a login screen, fail fast with re-capture guidance instead of exploring it (L1-05).
   */
  expectAuthenticated?: boolean;
  /** Session name (for the expired-session message). */
  sessionName?: string;
  /** ADR-0022: the opt-in decision layer. Absent → every use point takes today's path. */
  decider?: Decider;
  /** #225: explore dialogs, drawers, menus and wizards as states. On unless `false`. */
  overlays?: boolean;
  /**
   * ADR-0023 §4: the mailbox/TOTP steps are on. Where a signal fires (a code/OTP field, "check your email" text, a case
   * step naming the letter), the generated tests take them through the `mail` fixture. Absent → such a page is only marked.
   */
  mailbox?: Pick<MailboxSession, "totpSecretEnv" | "codeSecrets">;
}

export interface ExploreOutcome {
  study: PageStudy;
  analysis: PageAnalysis;
  verified: VerifiedElement[];
  transitions: Transition[];
  testCases: TestCase[];
  suite?: GeneratedSuite;
  validation?: ValidationReport;
  bestSuite?: GeneratedSuite;
  bestValidation?: ValidationReport;
  stoppedEarly: boolean;
  /** Repair attempts actually run (0 = green on the first try, or maxRepair=0 or codeless). */
  attempts: number;
  /** #82: before/after delta of the self-critique pass (undefined when the pass didn't run). */
  critique?: CritiqueDelta;
  /** `--between`: questions only the product's owner can answer (absent when the pass did not run). */
  questions?: OwnerQuestion[];
  /** #59: the page/flow graph crawled when `flow` is on (undefined for single-page runs). */
  flowGraph?: FlowGraph;
  /** #59: multi-page journey cases designed from the graph (undefined for single-page runs). */
  journeys?: JourneyCase[];
  /** #60: per-journey structured setup plans (undefined unless `setup` ran). */
  setupPlans?: SetupPlan[];
  /** ADR-0022: failures repair-triage kept out of repair (absent unless something was). */
  notRepaired?: TriageResult[];
  /** ADR-0022: locator replacements proposed in the kept suite's repair hint (absent unless one was). */
  healed?: HealRecord[];
  /** #408: checks a repair attempt removed and the kept suite still lacks. */
  droppedByRepair?: RepairLoopResult["droppedByRepair"];
  /** #224: what every click of this exploration did, in order (empty on the cli backend, which records none). */
  clicks: ClickEffect[];
  /** #226: elements nothing told apart from others like it (same role and name in their scope): not clicked. `[]` when none. */
  ambiguous?: AmbiguousFinding[];
  /** #225: the overlays found as states (absent when the step did not run or failed; `[]` when it ran and found none). */
  overlays?: OverlayState[];
  /** #225: controls exploration left alone (destructive, completing a form, over the limit), and toast texts seen. */
  overlaySkipped?: { role: string; name?: string; reason: string }[];
  overlayToasts?: string[];
  /**
   * #225 review 3: whether the write guard was on while overlays were explored (`none`: nothing was pressed, and
   * `note` says why), and the writes it stopped, each with the element pressed before it.
   */
  overlayGuard?: { guard: "network" | "none"; blocked: BlockedRequest[]; note?: string };
  /** ADR-0023 §4: the page or its cases need e-mail/TOTP (absent when no signal fired); `steps` only when they were on. */
  mailbox?: MailboxNeed;
}

/** #224: the same gateway, keeping the effect of every click made through it. */
function recordingClicks(gateway: BrowserGateway, clicks: ClickEffect[], ambiguous: AmbiguousFinding[]): BrowserGateway {
  let page = "";
  /** #226: once per page, role, name and scope: the same element is met again by every revisit. */
  const note = (found: Omit<AmbiguousFinding, "page">): void => {
    const key = (f: Omit<AmbiguousFinding, "page">, p: string): string => `${p}\u0000${f.role}\u0000${f.name ?? ""}\u0000${f.scope?.role ?? ""}\u0000${f.scope?.name ?? ""}`;
    if (!ambiguous.some((a) => key(a, a.page) === key(found, page))) ambiguous.push({ page, ...found });
  };
  return {
    observe: async (opts) => {
      const obs = await gateway.observe(opts);
      page = obs.url;
      return obs;
    },
    act: async (action) => {
      const result = await gateway.act(action);
      if (result.effect) clicks.push(result.effect);
      if (result.ambiguous) note(result.ambiguous);
      return result;
    },
    verify: async (elements) => {
      const verified = await gateway.verify(elements);
      for (const v of verified) {
        if (v.ambiguous && v.interactive) note({ role: v.role, ...(v.name !== undefined ? { name: v.name } : {}), count: v.count, ...(v.scope ? { scope: v.scope } : {}) });
      }
      return verified;
    },
    getState: async (element) => {
      const state = await gateway.getState(element);
      // #252: an overlay's buttons are only read, never verified: one nothing tells apart is a finding all the same
      if (state.ambiguous !== undefined && element.interactive) {
        note({ role: element.role, ...(element.name !== undefined ? { name: element.name } : {}), count: state.ambiguous, ...(element.scope ? { scope: element.scope } : {}) });
      }
      return state;
    },
    // #225 review 3: the network guard passes through, or exploreOverlays would think the backend has none
    ...(gateway.guardWrites ? { guardWrites: () => gateway.guardWrites!() } : {}),
    session: () => gateway.session(),
    runTests: (globs) => gateway.runTests(globs),
    close: () => gateway.close(),
  };
}

/** Sprint 3: observe → identify → design → generateCode → validate ⇄ repair (bounded by maxRepair). */
export async function runExploreGraph(
  deps: ExploreDeps,
  init: { url: string; runId: string },
): Promise<ExploreOutcome> {
  const { url } = init;
  const clicks: ClickEffect[] = [];
  const ambiguous: AmbiguousFinding[] = [];
  deps = { ...deps, gateway: recordingClicks(deps.gateway, clicks, ambiguous) }; // every node below clicks through it

  // ── observe ──────────────────────────────────────────────────────────────
  deps.onProgress?.("observe — opening browser + navigating…");
  let study: PageStudy;
  try {
    study = await capture(deps.gateway, url);
  } catch (e) {
    // can't proceed: navigation/observe failed → a readable one-liner, never a raw stack (Box 1).
    const line = describeObserveError(e, url);
    deps.onProgress?.(`observe — ${line}`);
    throw new Error(line);
  }
  // best-effort: decline an obvious cookie/consent wall BEFORE studying the page (privacy-
  // preserving default — Box 1). A failed dismissal is non-fatal: keep the original study.
  const consent = findConsentDismiss(study.elements);
  if (consent) {
    try {
      deps.onProgress?.(`observe — dismissing consent wall ("${consent.name ?? consent.ref}")`);
      const clicked = await deps.gateway.act({ kind: "click", ref: consent.ref });
      if (clicked.ok) study = await capture(deps.gateway, ""); // re-observe (no re-navigation)
    } catch {
      // consent dismissal is best-effort — continue with what we already have.
    }
  }
  // #38: persist the study/snapshots NOW (best-effort) so a later kill still leaves them on disk.
  try {
    await deps.onStudy?.(study);
  } catch {
    // durability is best-effort — never let it break the run.
  }
  deps.onProgress?.(`observe — done: ${study.elements.length} elements, screenshot taken`);

  // ── documentarian: reuse cached page-understanding when the page is unchanged (#93) ──────────
  // The fingerprint is the ARIA hash → an identical page reuses its cached map and SKIPS the ground
  // (analyzePage) LLM call; a changed page misses and re-grounds (deliberate invalidation).
  const fingerprint = fingerprintPage(study);
  const cached =
    deps.understandingCacheDir && !deps.fresh
      ? await loadUnderstanding(deps.understandingCacheDir, study.url, fingerprint)
      : undefined;

  // ── identifyElements ──────────────────────────────────────────────────────
  let analysis: PageAnalysis;
  if (cached) {
    analysis = analysisFromMap(cached, new Set(study.elements.map((e) => e.ref)));
    deps.onProgress?.("documentarian — cache HIT: reusing page understanding (skipped ground LLM call)");
  } else {
    deps.onProgress?.("identifyElements — page analysis (LLM)…");
    analysis = await analyzePage(study, {
      invoke: deps.analyzeInvoke,
      prompts: deps.prompts,
      vision: deps.useVision,
      goalText: deps.goalText,
    });
  }
  // L1-05: a session was supplied but the first page looks like a login screen → the session
  // is likely expired. Fail fast with re-capture guidance BEFORE the expensive design/codegen
  // steps, instead of silently exploring the sign-in page.
  if (
    deps.expectAuthenticated &&
    looksLikeLoginPage(
      analysis.pageSemantics,
      study.elements.map((e) => e.name ?? ""),
    )
  ) {
    deps.onProgress?.("⚠ first page looks like LOGIN — session likely expired; failing fast.");
    throw new Error(expiredSessionMessage(deps.sessionName));
  }
  deps.onProgress?.(`identifyElements — ${analysis.primaryRefs.length} key elements`);

  // ── verifyLocators ────────────────────────────────────────────────────────
  deps.onProgress?.(`verifyLocators — checking ${study.elements.length} locators…`);
  let verified: VerifiedElement[];
  try {
    verified = await deps.gateway.verify(study.elements);
  } catch (e) {
    // degrade (Box 1): verification failed → continue with unverified locators instead of crashing.
    const msg = e instanceof Error ? e.message.split("\n")[0] : String(e);
    deps.onProgress?.(`verifyLocators — skipped (verification failed: ${msg})`);
    verified = study.elements.map((el) => ({ ...el, count: -1, verified: false }));
  }
  deps.onProgress?.(
    `verifyLocators — usable ${verified.filter((v) => v.verified).length}/${verified.length}`,
  );

  // ── exploreStates ─────────────────────────────────────────────────────────
  if (analysis.viewSwitchers.length > 0) {
    const byRef = new Map(study.elements.map((e) => [e.ref, e]));
    const seen = new Set(verified.map((v) => `${v.role} ${v.name ?? ""}`));
    const merged: VerifiedElement[] = [...verified];
    let added = 0;
    for (const sw of analysis.viewSwitchers.slice(0, 4)) {
      const swEl = byRef.get(sw);
      if (!swEl) continue;
      try {
        deps.onProgress?.(`exploreStates — view: ${swEl.name ?? sw}`);
        await deps.gateway.observe({ url }); // reset to state-0 (refs valid again)
        const clicked = await deps.gateway.act({ kind: "click", ref: sw });
        if (!clicked.ok) continue;
        const obs = await deps.gateway.observe({}); // state after switching
        const fresh = parseAriaSnapshot(obs.ariaSnapshot).filter(
          (e) => e.interactive && !seen.has(`${e.role} ${e.name ?? ""}`),
        );
        const verifiedFresh = await deps.gateway.verify(fresh);
        for (const v of verifiedFresh) {
          if (v.count >= 1) {
            seen.add(`${v.role} ${v.name ?? ""}`);
            merged.push({ ...v, viaSwitcher: { role: swEl.role, name: swEl.name } });
            added += 1;
          }
        }
      } catch {
        // the switcher didn't work — skip it (additive, without breaking the base flow)
      }
    }
    await deps.gateway.observe({ url }).catch(() => undefined); // return to state-0
    deps.onProgress?.(
      `exploreStates — added ${added} elements from ${analysis.viewSwitchers.length} views`,
    );
    verified = merged;
  }

  // ── exploreOverlays (#225) ────────────────────────────────────────────────
  // Dialogs, drawers, menus and wizards as states: what opens them, what is in them, how they close. Best effort: a
  // failure keeps the page-level run intact.
  let overlays: OverlayState[] | undefined;
  let overlaySkipped: ExploreOutcome["overlaySkipped"];
  let overlayToasts: string[] | undefined;
  let overlayGuard: ExploreOutcome["overlayGuard"];
  if (deps.overlays !== false) {
    deps.onProgress?.("exploreOverlays — opening dialogs, drawers and menus…");
    try {
      const found = await exploreOverlays({ gateway: deps.gateway, url, study, onProgress: deps.onProgress });
      overlays = await nameOverlays(
        found.states,
        { pageSemantics: analysis.pageSemantics, language: deps.languageText },
        { invoke: deps.analyzeInvoke, prompts: deps.prompts },
      );
      overlaySkipped = found.skipped;
      overlayToasts = found.toasts;
      overlayGuard = { guard: found.guard, blocked: found.blocked, ...(found.note ? { note: found.note } : {}) };
    } catch (e) {
      const msg = e instanceof Error ? e.message.split("\n")[0] : String(e);
      deps.onProgress?.(`exploreOverlays — skipped (${msg})`);
    }
    // back to state-0. #252: also a new document for the crawler: up to Playwright 1.61, reading the session for the
    // write guard (storageState with IndexedDB) left Playwright's database connections open in the old one, where they
    // would block an upgrade the app makes. 1.65 closes them; the load stays, since it is the way back to state-0 anyway.
    await deps.gateway.observe({ url }).catch(() => undefined);
  }
  const overlayText = formatOverlays(overlays ?? []);

  // ── probeInteractions ─────────────────────────────────────────────────────
  deps.onProgress?.("probeInteractions — act→observe of safe elements…");
  const transitions = await probeTransitions(
    deps.gateway,
    verified.filter((v) => v.verified),
    deps.onProgress ? { onProgress: deps.onProgress } : {},
  );
  deps.onProgress?.(`probeInteractions — transitions observed: ${transitions.length}`);

  // ── documentarian: build + cache + persist the reusable interaction map (#93) ─────────────────
  // Deterministic assembly from this run's observe/ground/verify/probe outputs — no extra LLM call.
  // Always refreshed (even on a cache hit) so a re-run keeps the artifact current.
  const interactionMap = buildInteractionMap(study, analysis, verified, transitions, fingerprint);
  if (deps.understandingCacheDir) await saveUnderstanding(deps.understandingCacheDir, interactionMap);
  try {
    await deps.onUnderstanding?.(interactionMap);
  } catch {
    // persisting the artifact is best-effort — never let it break the run.
  }
  deps.onProgress?.(
    `documentarian — interaction map: ${interactionMap.elements.length} elements (${cached ? "reused" : "fresh"} understanding)`,
  );

  // ── the other screens ─────────────────────────────────────────────────────
  // Tests that may change data leave the start page: they fill the form of one screen and read the result on another.
  // Without a look at those screens their names and options are guesses. Best effort, no model call.
  let screens = "";
  if (deps.allowMutations) {
    try {
      const read = await readScreens(deps.gateway, { url: study.url, aria: study.ariaYaml }, { onProgress: deps.onProgress });
      screens = screensSection(read, deps.maskText);
    } catch (e) {
      deps.onProgress?.(`screens — skipped (${e instanceof Error ? e.message.split("\n")[0] : String(e)})`);
    }
    await deps.gateway.observe({ url }).catch(() => undefined); // back to the start page
  }

  // ── designTestCases ───────────────────────────────────────────────────────
  deps.onProgress?.("designTestCases — designing cases (LLM reasoning, may take ~a minute)…");
  let testCases = await designTestCases(
    {
      study,
      pageSemantics: analysis.pageSemantics,
      checklistText: deps.checklistText,
      goalText: deps.goalText,
      elements: verified.filter((v) => v.count >= 1),
      transitions,
      overlays: overlayText,
      knowledge: deps.knowledgeText,
      experience: deps.experienceText,
      style: deps.styleText,
      language: deps.languageText,
      apiFlows: deps.apiFlowsText,
      permits: deps.permitsText,
      allowMutations: deps.allowMutations,
      screens,
    },
    { invoke: deps.designInvoke, prompts: deps.prompts },
  );
  deps.onProgress?.(`designTestCases — generated ${testCases.length} cases`);

  // ── critique (opt-in, #82) ────────────────────────────────────────────────
  // One cheap worker-tier pass that prunes weak cases + tops up under-represented techniques.
  // Best-effort: a critique failure must never sink a run that already has a valid design set.
  let critique: CritiqueDelta | undefined;
  if (deps.critique && deps.critiqueInvoke && testCases.length > 0) {
    deps.onProgress?.("critique — pruning weak cases + topping up technique gaps (worker)…");
    try {
      const out = await critiqueCases(
        {
          testCases,
          pageSemantics: analysis.pageSemantics,
          knownRefs: verified.filter((v) => v.count >= 1).map((v) => v.ref),
          language: deps.languageText,
          allowMutations: deps.allowMutations,
        },
        { invoke: deps.critiqueInvoke, prompts: deps.prompts },
      );
      testCases = out.cases;
      critique = out.delta;
      deps.onProgress?.(
        `critique — pruned ${critique.pruned}, topped up ${critique.toppedUp}; ` +
          `technique coverage ${critique.techniqueCoverageBefore.toFixed(2)}→${critique.techniqueCoverageAfter.toFixed(2)}`,
      );
    } catch {
      // critique is best-effort — keep the original design set on any failure.
    }
  }
  // ── between the criteria (opt-in) ─────────────────────────────────────────
  // A finding with a known answer becomes a case; one without becomes a question to the owner. Best-effort like critique.
  let questions: OwnerQuestion[] | undefined;
  let answers: AnswerCase[] = [];
  if (deps.betweenInvoke) {
    deps.onProgress?.("between — looking for what the criteria do not say (LLM reasoning)…");
    try {
      const out = await findBetweenCriteria(
        {
          testCases,
          pageSemantics: analysis.pageSemantics,
          checklistText: deps.checklistText,
          elements: verified.filter((v) => v.count >= 1),
          language: deps.languageText,
          allowMutations: deps.allowMutations,
          screens,
        },
        { invoke: deps.betweenInvoke, prompts: deps.prompts },
      );
      testCases = out.cases;
      questions = out.questions;
      answers = out.answers;
      deps.onProgress?.(`between — ${out.added} case(s) added, ${out.questions.length} question(s) for the owner`);
    } catch (e) {
      deps.onProgress?.(`between — skipped (${e instanceof Error ? e.message.split("\n")[0] : String(e)})`);
    }
  }
  // Durability: persist the cases NOW (best-effort), mirroring onStudy (#38) — a kill during the later
  // codegen/validate phase (minutes for explore) must not lose what we already designed.
  try {
    await deps.onTestCases?.(testCases, verified, study.url);
  } catch {
    // durability is best-effort — never let it break the run.
  }

  // ── flow exploration (opt-in, #59) ────────────────────────────────────────
  // Crawl in-app navigation → page/flow graph → multi-page journey cases. Runs AFTER per-page design
  // so single-page output is unchanged; best-effort so a crawl failure can't sink the per-page cases.
  let flowGraph: FlowGraph | undefined;
  let journeys: JourneyCase[] | undefined;
  let setupPlans: SetupPlan[] | undefined;
  if (deps.flow && (deps.maxPages ?? 1) > 1) {
    deps.onProgress?.(`flow — crawling up to ${deps.maxPages} pages (reusing the session)…`);
    try {
      const startNode = { url: study.url, study, verified: verified.filter((v) => v.count >= 1), transitions };
      flowGraph = await crawlFlow(startNode, { gateway: deps.gateway, onProgress: deps.onProgress }, { maxPages: deps.maxPages ?? 1 });
      deps.onProgress?.(`flow — graph: ${flowGraph.nodes.length} pages, ${flowGraph.edges.length} transitions`);
      journeys = await designJourneys(
        { graph: flowGraph, language: deps.languageText },
        { invoke: deps.designInvoke, prompts: deps.prompts },
      );
      deps.onProgress?.(`flow — ${journeys.length} journey case(s) spanning ≥2 pages`);

      // #60: plan the starting-state setup per journey + emit runnable journey specs (fixtures / seed).
      if (deps.setup && deps.setupInvoke && journeys.length > 0) {
        deps.onProgress?.("flow — planning starting-state setup for journeys (worker)…");
        setupPlans = [];
        for (const j of journeys) {
          try {
            setupPlans.push(
              await planSetup({ journey: j, pageSemantics: analysis.pageSemantics }, { invoke: deps.setupInvoke, prompts: deps.prompts }),
            );
          } catch {
            setupPlans.push({ preconditions: [] }); // a planning failure → an empty (no-precondition) spec
          }
        }
        try {
          const suite = buildJourneySetupSuite(journeys, setupPlans, flowGraph, study.url);
          const written = await deps.runWriter.writeJourneySpecs(suite.files);
          deps.onProgress?.(`flow — wrote ${written.length} journey spec(s) with setup → journeys/`);
        } catch {
          // best-effort: a write failure must not sink the run
        }
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message.split("\n")[0] : String(e);
      deps.onProgress?.(`flow — skipped (${msg})`); // best-effort: keep the per-page cases
    }
  }

  // ── mailbox/TOTP (ADR-0023 §4): a rule over the page's fields and text and the cases' steps, not an LLM verdict ──
  const mail = mailboxNeed(
    { fields: verified, text: study.ariaYaml, steps: testCases.flatMap((t) => t.steps) },
    { enabled: deps.mailbox !== undefined, totpSecretEnv: deps.mailbox?.totpSecretEnv },
  );
  if (mail) {
    deps.onProgress?.(
      mail.steps
        ? `mailbox — ${mail.reason}: the tests take the steps ${mail.steps.map((s) => s.action).join(" → ")}`
        : `mailbox — ${mail.reason}: this needs e-mail/OTP, and the mailbox steps are off (no MailboxSession), so none is added`,
    );
  }

  const overlayKeys = (): Pick<ExploreOutcome, "overlays" | "overlaySkipped" | "overlayToasts" | "overlayGuard" | "mailbox" | "questions"> => ({
    ...(questions ? { questions } : {}),
    ...(mail ? { mailbox: mail } : {}),
    ...(overlays ? { overlays } : {}),
    ...(overlaySkipped ? { overlaySkipped } : {}),
    ...(overlayToasts ? { overlayToasts } : {}),
    ...(overlayGuard ? { overlayGuard } : {}),
  });

  // ── codeless short-circuit ────────────────────────────────────────────────
  if (deps.codeless) {
    return { study, analysis, verified, transitions, testCases, stoppedEarly: false, attempts: 0, critique, flowGraph, journeys, setupPlans, clicks, ambiguous, ...overlayKeys() };
  }

  // Nothing automated (every case is manual): no codegen, so the model cannot invent tests that would run on the target.
  if (answers.length === 0 && !testCases.some(isAutomated)) {
    deps.onProgress?.("generateCode — nothing to automate: every designed case is manual (MTC); no code generated, no tests run");
    return { study, analysis, verified, transitions, testCases, stoppedEarly: false, attempts: 0, critique, flowGraph, journeys, setupPlans, clicks, ambiguous, ...overlayKeys() };
  }

  // ── generate → validate → repair (reuse runRepairLoop) ───────────────────
  const generate = batchedGenerator([...testCases.filter(isAutomated), ...answers], (cases, repairHint) =>
    generateSuite(
      {
        study,
        pageSemantics: analysis.pageSemantics,
        testCases: cases,
        repairHint,
        elements: verified.filter((v) => v.count >= 1),
        transitions,
        overlays: overlayText,
        ...(mail?.steps ? { mailbox: mailboxPromptSection(mail) } : {}),
        permits: deps.permitsText,
        allowMutations: deps.allowMutations,
        screens,
      },
      { invoke: deps.codegenInvoke, prompts: deps.prompts },
    ),
  );
  const genAndWrite = async (repairHint?: string): Promise<GeneratedSuite> => {
    const suite = await generate(repairHint);
    const withMail = mail?.steps && deps.mailbox ? withMailboxFixture(suite, deps.mailbox.codeSecrets) : suite;
    const out = deps.uiChecks ? withUiChecks(withMail, study.url) : withMail;
    await deps.runWriter.writeSuite(out);
    return out;
  };

  // locator-heal re-observes the start page on the run's own browser; nothing reads the page after this loop.
  const heal = deps.decider?.uses.has("locator-heal") ? makeHeal({ decider: deps.decider, gateway: deps.gateway, url }) : undefined;
  let written: GeneratedSuite = { files: [] };
  /** The whole validation behind each one the loop was given: a settled question is judged on all of its tests. */
  const whole = new Map<GeneratedSuite, ValidationReport>();
  const { bestSuite: repaired, bestValidation: validated, stoppedEarly, attempts, notRepaired, healed, droppedByRepair } = await runRepairLoop({
    generate: async (hint) => {
      const suite = await genAndWrite(hint);
      written = suite;
      deps.onProgress?.(`generateCode — ${suite.files.length} spec files written`);
      return suite;
    },
    validate: async (suite) => {
      deps.onProgress?.("validate — running the generated tests (playwright)…");
      const all = await deps.validate(deps.runWriter.dir);
      whole.set(suite, all);
      const v = markAnswers(answers, written, all);
      deps.onProgress?.(`validate — ${greenShare(v)} out of ${v.results.length} tests`);
      return v;
    },
    write: (s) => {
      written = s;
      return deps.runWriter.writeSuite(s);
    },
    maxRepair: deps.maxRepair,
    onProgress: deps.onProgress,
    errors: (s) => lintErrors(s, [...verified, ...knownFromOverlays(overlays ?? []), ...(flowGraph?.nodes.flatMap((n) => n.verified) ?? [])], { dataChanges: deps.allowMutations }), // #226: pointer clicks, forced clicks and blind positions; #279: locators that are not one visible element; repaired before the run
    broken: (error) => brokenEnvironment(error, study.url),
    triage: deps.decider?.uses.has("repair-triage") ? makeTriage(deps.decider, heal) : undefined,
    heal,
  });
  // The questions the run itself could settle: the test of today's answer stays, the tests of the other answers go.
  let bestSuite: GeneratedSuite | undefined = repaired;
  let bestValidation: ValidationReport | undefined = validated;
  if (answers.length > 0) {
    // files left out for an error were never run: then the loop's own report is the whole one
    const all = whole.get(repaired);
    const s = settleToday(answers, questions ?? [], repaired, all ? { ...all, results: all.results.map(withoutSnapshot) } : validated);
    questions = s.questions;
    testCases = [...testCases, ...s.kept.map((c, i) => ({ ...c, id: `tc-${testCases.length + i + 1}` }))];
    await deps.runWriter.writeSuite(s.suite);
    // only tests of answers, and none stayed: nothing was validated, which is not "0% green"
    [bestSuite, bestValidation] = s.suite.files.length ? [s.suite, s.validation] : [undefined, undefined];
    const asked = new Set(answers.map((a) => a.question)).size;
    deps.onProgress?.(`between — ${s.kept.length} of ${asked} question(s) guarded by a test of what the app does today`);
    for (const q of questions) if (q.notSettled) deps.onProgress?.(`between — not guarded, ${q.notSettled}: ${q.question}`);
  }
  const reported = (test: string): boolean => answers.length === 0 || (bestValidation?.results.some((r) => r.test === test) ?? false);
  const left = notRepaired?.filter((t) => reported(t.test));
  const mended = healed?.filter((h) => reported(h.test));

  return {
    study,
    analysis,
    verified,
    transitions,
    testCases,
    suite: bestSuite,
    validation: bestValidation,
    bestSuite,
    bestValidation,
    stoppedEarly,
    attempts,
    critique,
    flowGraph,
    journeys,
    setupPlans,
    ...(left?.length ? { notRepaired: left } : {}),
    ...(mended?.length ? { healed: mended } : {}),
    ...(droppedByRepair ? { droppedByRepair } : {}),
    clicks,
    ambiguous,
    ...overlayKeys(),
  };
}
