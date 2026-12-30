/**
 * C1-01 — the `explore` modality: the first REAL modality consuming the shared core.
 *
 * It wraps {@link runExploration} plus the shared render/cost/summary helpers (resolveConfig +
 * printCost + renderRunSummary). The CLI `explore` command is now a thin delegate to this `run`,
 * so its output is identical to the pre-extraction inline action (locked by the C1-02 parity test).
 */
import { readInputFile } from "../../fs/run-dir.js";
import { environmentForRun } from "../../environment/index.js";
import { runExploration } from "../../agent/index.js";
import { mailboxForConfig } from "../../mailbox/session.js";
import { resolveStyleText } from "../../design/style.js";
import { renderRunSummary, displayPath } from "../../agent/summary.js";
import { strictExitCode } from "../../validate/receipt.js";
import { resolveConfig } from "../config.js";
import { printCost } from "../reporting.js";
import { makeCliProgress } from "../progress.js";
import { unguardedAdvice } from "../../eval/unguarded.js";
import { dirGlyph } from "../../eval/legend.js";
import type { Modality, ModalityContext } from "../modality.js";

/** Parsed flags for `cairn explore` (mirrors the command's option definitions). */
interface ExploreFlags {
  url?: string;
  envFile?: string;
  backend?: string;
  channel?: string;
  session?: string;
  sessionFile?: string;
  headed?: boolean;
  checklist?: string;
  goal?: string;
  style?: string;
  routing?: string;
  fresh?: boolean;
  critique?: boolean;
  /** What the checklist does not say: more cases, and questions for the owner. */
  between?: boolean;
  flow?: boolean;
  maxPages?: string;
  setup?: boolean;
  gaps?: boolean;
  /** #229: origins besides --url's whose API requests go into openapi.derived.json. */
  apiOrigin?: string;
  /** #285: validation may send writes to the target. */
  allowMutations?: boolean;
  /** #387: the permits file, instead of plune/permits.json. */
  permits?: string;
  intoProject?: boolean | string;
  screencast?: boolean;
  decider?: string;
  deciderShadow?: boolean;
  /** #350: the mailbox/TOTP steps (ADR-0023). */
  mailbox?: boolean;
  /** #62: the UI-checks spec (ADR-0026). */
  uiChecks?: boolean;
  /** #389: the exit code says what the validation proved. */
  strictExit?: boolean;
}

export const exploreModality: Modality = {
  name: "explore",
  gated: false,
  summary: "Explore a page and generate methodology-based UI test cases (validate ⇄ repair)",
  async run(ctx: ModalityContext): Promise<void> {
    // commander hands the action untyped options; the command's option defs guarantee this shape.
    const opts = ctx.flags as unknown as ExploreFlags;
    const config = resolveConfig({
      backend: opts.backend,
      routing: opts.routing,
      channel: opts.channel,
      decider: opts.decider,
      deciderShadow: opts.deciderShadow,
      mailbox: opts.mailbox,
      uiChecks: opts.uiChecks,
    });
    const mailbox = mailboxForConfig(config);
    const checklistText = opts.checklist ? await readInputFile(opts.checklist, "Checklist") : undefined;
    // #80: --style resolves to a house-style pack (prompts/styles/<v>.md or a path) → {{style}} slot,
    // else the built-in inline hint. Methodology / assertion-safety are never touched.
    const styleText = await resolveStyleText(opts.style);
    const { url, environment } = await environmentForRun({ url: opts.url, envFile: opts.envFile });
    ctx.err(
      `▸ Exploring ${url}${opts.session ? ` (session: ${opts.session})` : ""}${opts.checklist ? ` (checklist: ${opts.checklist})` : ""}${opts.goal ? ` (goal: "${opts.goal}")` : ""}…\n`,
    );
    if (mailbox) ctx.err("▸ Mailbox/TOTP steps on (Mailsac; key from MAILSAC_API_KEY)\n");
    // Progress UX: animate the current step in a TTY (long LLM steps emit no events for ~a minute, so the
    // CLI looked frozen). In a pipe/CI this falls back to one plain `  ▸ <event>` line per event.
    const progress = makeCliProgress({ write: ctx.err, isTTY: Boolean(ctx.isTTY), now: Date.now });
    const result = await runExploration({
      url,
      environment,
      config,
      sessionName: opts.session,
      sessionFile: opts.sessionFile,
      headed: opts.headed,
      checklistText,
      goal: opts.goal,
      style: opts.style,
      styleText,
      fresh: opts.fresh,
      critique: opts.critique,
      between: opts.between,
      flow: opts.flow,
      maxPages: opts.flow ? Number(opts.maxPages) || 3 : undefined,
      apiOrigins: opts.apiOrigin,
      allowMutations: opts.allowMutations,
      permitsFile: opts.permits,
      setup: opts.setup,
      gaps: opts.gaps,
      intoProject: opts.intoProject !== undefined && opts.intoProject !== false,
      projectDir: typeof opts.intoProject === "string" ? opts.intoProject : undefined,
      screencast: opts.screencast,
      ...(mailbox ? { mailbox } : {}),
      onProgress: progress.event,
    }).finally(() => progress.stop());

    ctx.out(`\n=== Exploration of ${result.study.url} (run ${result.runId}) ===\n`);
    ctx.out(`Purpose: ${result.analysis.pageSemantics}\n`);
    ctx.out(`LLM profile: ${config.llmProfile} · test cases: ${result.testCases.length}\n\n`);
    for (const tc of result.testCases) {
      ctx.out(`[${tc.id}] (${tc.priority} · ${tc.technique}) ${tc.title}\n`);
      for (const step of tc.steps) ctx.out(`    - ${step}\n`);
      ctx.out(`    ⇒ ${tc.expected}\n`);
      if (tc.elementRefs.length) ctx.out(`    refs: ${tc.elementRefs.join(", ")}\n`);
      ctx.out("\n");
    }

    if (result.validation) {
      const v = result.validation;
      ctx.out(`=== Validation: ${Math.round(v.greenRatio * 100)}% green (flaky: ${v.flakyCount}) ===\n`);
      for (const r of v.results) {
        const mark = r.status === "passed" ? "✓" : r.status === "flaky" ? "~" : "✗";
        ctx.out(`  ${mark} ${r.test}\n`);
      }
    }
    if (result.scores.length > 0) {
      ctx.out("\n=== Metrics ===  (↑ higher is better · ↓ lower is better)\n");
      for (const s of result.scores) {
        const g = dirGlyph(s.name);
        ctx.out(`  ${s.name}${g ? ` ${g}` : ""}: ${s.value.toFixed(2)}${s.comment ? ` — ${s.comment}` : ""}\n`);
      }
    }
    if (result.pilot) {
      ctx.out(
        `\n=== Pilot: ${result.pilot.verdict.toUpperCase()} ===\n  ${result.pilot.reason}\n  → ${result.pilot.guidance}\n`,
      );
    }
    printCost(result.cost, ctx.out);
    // L1-04 (Box 4): one unambiguous footer — pass/fail · cost+tokens · budget used · artifact path.
    ctx.out("\n");
    for (const line of renderRunSummary({
      runDir: result.runDir,
      validation: result.validation,
      cost: result.cost,
      budget: result.budget,
      testCaseCount: result.testCases.length,
      observations: result.observations,
      stoppedEarly: result.stoppedEarly,
    })) {
      ctx.out(`${line}\n`);
    }
    if (result.unguarded.length > 0) {
      ctx.out(`  Not guarded: ${result.unguarded.length} of ${result.testCases.length} designed cases have no green test\n`);
      for (const a of unguardedAdvice(result.unguarded, { runDir: displayPath(result.runDir), allowMutations: opts.allowMutations })) ctx.out(`    → ${a}\n`);
    }
    if (result.questions?.length) {
      ctx.out(`  Questions for the owner (${result.questions.length}):\n`);
      for (const q of result.questions) ctx.out(`    ? ${q.question}\n${q.today ? `      today: ${q.today} (guarded by a test, not confirmed)\n` : q.notSettled ? `      no test guards this: ${q.notSettled}\n` : ""}`);
    }
    // #39: explore now also writes ATC/MTC cases, and points at the review-first flow for next time.
    if (result.testCaseFiles.length > 0) {
      ctx.out(`  Cases (ATC/MTC .md): ${displayPath(result.runDir)}/testcases/\n`);
    }
    // #51: when ejected into an existing Playwright project, show WHERE the runnable specs landed.
    if (result.projectTestDir && result.projectSpecFiles?.length) {
      ctx.out(
        `  Specs → project: ${result.projectSpecFiles.length} file(s) in ${displayPath(result.projectTestDir)} (run with your project's \`npx playwright test\`)\n`,
      );
    }
    ctx.out(
      "\nTip: to review cases BEFORE generating code, run `cairn design` then `cairn automate`.\n",
    );
    if (opts.strictExit) process.exitCode = strictExitCode(result.validation);
  },
};
