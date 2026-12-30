import type { GeneratedSuite } from "../codegen/index.js";
import type { ValidationReport } from "../validate/index.js";
import { locatorErrorKind, type TriageResult } from "../decider/uses/repair-triage.js";
import { caseOnlyHeal, type HealRecord } from "../decider/uses/locator-heal.js";
import { droppedChecks, type AssessReport } from "../codegen/assess.js";
import { scan, type LintFinding } from "../codegen/lint.js";
import { progressSnapshot, madeProgress } from "./progress.js";
import { UI_CHECKS_PREFIX } from "../codegen/ui-checks.js";
import { testBody } from "./diff-repair.js";
import { parseAriaSnapshot } from "../observe/parse-aria.js";

/** ADR-0026: a failing UI check (axe, layout, visual diff) is a finding about the page, not code to repair. */
const isUiCheck = (r: ValidationReport["results"][number]): boolean => r.test.startsWith(UI_CHECKS_PREFIX);

export const withoutSnapshot = (r: ValidationReport["results"][number]): ValidationReport["results"][number] => {
  const out = { ...r };
  delete out.pageSnapshot;
  delete out.steps; // #386: for repair.json's evidence, which is taken from the first validation
  return out;
};

/** Code without comments, written one way: a model may quote and break lines as it likes. */
const plainCode = (code: string): string =>
  code
    .replace(/(['"`])(?:\\.|(?!\1)[^\\])*\1|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (m, quote?: string) => (quote ? m : ""))
    .replace(/\\/g, "")
    .replace(/["`]/g, "'")
    .replace(/(?<![\p{L}\p{N}])\s+|\s+(?![\p{L}\p{N}])/gu, "")
    .replace(/,(?=[)}])/g, "");

/**
 * A heal is a proposal the repair may ignore, so a green test alone proves nothing about it. Its result counts only when
 * the test's own code gained `to` and lost `from`; a pass does not count when the test also lost a check.
 * ponytail: a locator kept in a helper or a page object is not followed; the field is then absent.
 */
function withRerun(h: HealRecord, before: GeneratedSuite, after: GeneratedSuite, v: ValidationReport): HealRecord {
  const result = v.results.find((r) => r.test === h.test);
  if (!result || result.incomplete) return h;
  const [was, now] = [testBody(before, h.test), testBody(after, h.test)];
  const count = (code: string, locator: string): number => plainCode(code).split(plainCode(locator)).length - 1;
  if (count(now, h.from) > 0 || count(now, h.to) <= count(was, h.to)) return h;
  const rerunPassed = result.status === "passed";
  const asSuite = (content: string): GeneratedSuite => ({ files: [{ path: "test", content }] });
  if (rerunPassed && droppedChecks(asSuite(was), asSuite(now), scan).length > 0) return h;
  return { ...h, rerunPassed };
}

/** Clip a failure message so the repair hint stays compact (the cause is in the first lines). */
const clip = (s: string, n = 500): string => (s.length > n ? `${s.slice(0, n)}…` : s);

/** A test that opens an address nothing listens at took it from a text (a README's port), not from the page of this run. */
function deadAddress(error: string | undefined): string {
  const url = /net::ERR_(?:CONNECTION_REFUSED|NAME_NOT_RESOLVED) at (https?:\/\/[^\s/]+)/.exec(error ?? "")?.[1];
  return url ? `\n  → nothing answers at ${url}. If it is not the origin of the page under test, it came from a text: open the same path on the origin of the page under test` : "";
}

/** How many lines of a page go into the hint, and how many alike ("Select A", "Select B", …) are enough to show the pattern. */
const PAGE_CONTROLS = 40;
const PAGE_TEXTS = 12;
const ALIKE = 3;
/** Text of the page is data about a user too: an address and what looks like a key say nothing about a locator. */
const PERSONAL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+|\b(?:sk|pk|ghp|gho|xox[a-z]|AKIA|eyJ)[-_A-Za-z0-9]{8,}[\w.-]*|\b(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{32,}\b/g;

/** At most ALIKE lines that start with the same word, and how many were left out: the model must not take the list for a full one. */
function short(lines: { word: string; line: string }[], max: number): string[] {
  const groups = new Map<string, string[]>();
  for (const { word, line } of lines) groups.set(word, [...new Set([...(groups.get(word) ?? []), line])]);
  const out = [...groups].flatMap(([word, all]) => (all.length > ALIKE ? [...all.slice(0, ALIKE), `and ${all.length - ALIKE} more ${word}…`] : all));
  return out.length > max ? [...out.slice(0, max), `and ${out.length - max} more not shown`] : out;
}

/**
 * The page a test failed on, for the repair: its controls and its short texts. Without it the model only knows the start
 * page and guesses the names on every other screen (a link taken for a button), and does not see the message that explains
 * the failure.
 */
export function pageAtFailure(snapshot: string | undefined): string {
  if (!snapshot) return "";
  const clean = (s: string, n: number): string => clip(s.replace(PERSONAL, "[masked]"), n);
  const first = (s: string): string => s.split(/\s+/)[0] ?? "";
  const controls = parseAriaSnapshot(snapshot).flatMap((e) => (e.interactive && e.name ? [{ word: `${e.role} "${first(clean(e.name, 80))}`, line: `${e.role} "${clean(e.name, 80)}"` }] : []));
  const texts = [...snapshot.matchAll(/^\s*- (?:(?:text|paragraph|status|alert|heading|generic|strong|emphasis)\b[^:"\n]*: *(\S.*)|heading "([^"\n]+)".*)$/gm)].map((m) => {
    const text = clean((m[1] ?? m[2] ?? "").trim(), 120);
    return { word: `text "${first(text)}`, line: `text "${text}"` };
  });
  const lines = [...short(controls, PAGE_CONTROLS), ...short(texts, PAGE_TEXTS)];
  return lines.length ? `\n  → on the page when it failed (from its snapshot): ${lines.join(" · ")}` : "";
}

/**
 * Build the repair hint from the failing tests: each name + WHY it failed (the Playwright error —
 * e.g. a strict-mode "resolved to N elements"). Feeding the cause, not just the name, is what lets
 * codegen actually fix it (add exact:true/.first()). Shared by the automate loop and the explore graph.
 */
export function failedTestsHint(
  results: ValidationReport["results"],
  triage?: ReadonlyMap<string, TriageResult>,
  heals?: ReadonlyMap<string, HealRecord>,
): string {
  return results
    .filter((r) => r.status !== "passed" && !isUiCheck(r) && !triage?.get(r.test)?.exclude)
    .map((r) => {
      // ADR-0022: a confident triage category travels with the test as a hint; absent → today's line.
      const t = triage?.get(r.test);
      const name = t ? `${r.test} [triage: ${t.category}]` : r.test;
      const line = r.error ? `- ${name}: ${clip(r.error.trim())}` : `- ${name}`;
      const locator = locatorErrorKind(r.error);
      const tagged = locator ? `${line}\n  → ${locator.hint}` : line;
      // locator-heal: a proposal, not a patch — the repair still writes the code, and the next validation judges it.
      const h = heals?.get(r.test);
      const healed = h ? `${tagged}\n  → replace ${h.from} with ${h.to} (verified: 1 match)` : tagged;
      const answer = r.ofAnswer ? "\n  → a test of one possible answer: mend the steps that broke, never the check of the answer. If the app does something else, this test is right to be red" : "";
      return `${healed}${answer}${deadAddress(r.error)}${pageAtFailure(r.pageSnapshot)}`;
    })
    .join("\n");
}

export interface RepairLoopDeps {
  /** Produce AND write a suite (so `validate` can run it). `repairHint` = failing test names on a repair pass. */
  generate: (repairHint?: string) => Promise<GeneratedSuite>;
  /** Run the written suite and classify it. */
  validate: () => Promise<ValidationReport>;
  /** Optional: put a suite on disk, so that the files without an error can be run when repair could not mend the others. */
  write?: (suite: GeneratedSuite) => Promise<unknown>;
  /** Max repair attempts after the initial generation. */
  maxRepair: number;
  onProgress?: (event: string) => void;
  /**
   * Optional (#226): errors in the generated code that are found before it is run (`lintErrors`). A suite with any is
   * not run: each error is a failed result named after its kind and file, so it goes through the loop like a failing
   * test (hint, no-progress stop, keep-best). Absent → every suite is run.
   */
  errors?: (suite: GeneratedSuite) => LintFinding[];
  /** Optional: extra repair guidance from linting the FAILED suite (flaky-hardening, #57). Absent → no-op. */
  lint?: (suite: GeneratedSuite) => string;
  /**
   * Optional (ADR-0022 repair-triage): classify failing tests. A confident app-bug / env-or-session answer
   * keeps the test out of the hint while it keeps failing that way; absent → the loop is exactly what it was.
   */
  triage?: (failed: ValidationReport["results"]) => Promise<TriageResult[]>;
  /**
   * Optional (ADR-0022 locator-heal): a replacement for the locator a failure triage called a locator failure,
   * verified on the page. Asked once per failure, one failure at a time (one browser page); absent → no change.
   */
  heal?: (failure: ValidationReport["results"][number], verdict: TriageResult) => Promise<HealRecord | undefined>;
  /**
   * Optional (#405): the attempt got somewhere the results do not show, a dialog no attempt had opened before. Asked only
   * when they show no progress; `maxRepair` still bounds the loop.
   */
  moved?: (v: ValidationReport) => boolean;
  /** Optional (K2, ADR-0025): start from a suite already written and validated (a delivered spec); `generate` then only repairs. */
  initial?: { suite: GeneratedSuite; validation: ValidationReport };
}

export interface RepairLoopResult {
  bestSuite: GeneratedSuite;
  bestValidation: ValidationReport;
  /** Repair attempts actually run (0 = green on the first try, or maxRepair=0). */
  attempts: number;
  /** Stopped before maxRepair because an attempt made no progress (Box 2). */
  stoppedEarly: boolean;
  /** Tests triage kept out of repair (likely an app bug or a broken environment). Absent when none. */
  notRepaired?: TriageResult[];
  /** Locator replacements proposed in the hint the kept suite was generated from. Absent when none. */
  healed?: HealRecord[];
  /** #408: checks a repair attempt removed and the kept suite still lacks. Absent when none. */
  droppedByRepair?: NonNullable<AssessReport["droppedByRepair"]>;
}

/**
 * Shared validate ⇄ repair ⇄ keep-best loop with no-progress early-stop (L1-04, #40). The same
 * convergence logic the explore graph uses, factored so the decoupled `automate` flow repairs too.
 * Pure orchestration over injected `generate`/`validate` — unit-testable without a browser or LLM.
 */
export async function runRepairLoop(deps: RepairLoopDeps): Promise<RepairLoopResult> {
  let neverRan = true;
  /** Run the suite, unless it has errors in its code: then those are its validation (all failed, none run). */
  const check = async (s: GeneratedSuite): Promise<ValidationReport> => {
    const errors = deps.errors?.(s) ?? [];
    if (errors.length === 0) {
      neverRan = false;
      return deps.validate();
    }
    deps.onProgress?.(`validate — not run: ${errors.length} error(s) in the generated code go to repair first`);
    return {
      results: errors.map((e) => ({ test: `${e.kind} in ${e.file}`, status: "failed" as const, error: e.detail })),
      greenRatio: 0,
      flakyCount: 0,
    };
  };
  let suite = deps.initial?.suite ?? (await deps.generate());
  let validation = deps.initial?.validation ?? (await check(suite));

  const written: GeneratedSuite[] = [suite];

  // keep-best: only accept a regeneration that is BETTER and not broken (≥1 test).
  let bestSuite = suite;
  let bestValidation = validation;
  /** #406: a suite that did not load is worth less than one that ran, however red. */
  const score = (v: ValidationReport): number => {
    if (!v.results.some((r) => !r.notLoaded)) return -1;
    // The tests of possible answers (`--between`) are meant to be red but for one, so they do not decide between two attempts…
    const counted = v.results.filter((r) => !r.ofAnswer);
    if (counted.length === v.results.length) return v.greenRatio;
    return counted.length ? counted.filter((r) => r.status === "passed").length / counted.length : 1;
  };
  /** …unless all else is equal: then fewer of them open is better. A settled question has none left but the passed one. */
  const openAnswers = (v: ValidationReport): number => v.results.filter((r) => r.ofAnswer && r.status !== "passed").length;
  let bestGreen = score(validation);
  let bestOpen = openAnswers(validation);
  let forAnswers = 0;
  let prevSnapshot = progressSnapshot(validation);
  let attempts = 0;
  let bestAttempt = 0;
  const repairs: { attempt: number; before: GeneratedSuite; after: GeneratedSuite }[] = [];
  let stoppedEarly = false;
  // ADR-0022: a verdict holds while the test fails THE SAME WAY. Every repair regenerates the whole suite, so a
  // test can pass, or fail for another reason — then it is asked about again. Keyed by test + error, and each
  // failure is asked ONCE whatever came back: a confident verdict is kept, a doubt or a fallback leaves it to repair.
  const asked = new Set<string>();
  const verdicts = new Map<string, TriageResult>();
  const excludedTests = new Set<string>();
  const failure = (r: ValidationReport["results"][number]): string => `${r.test}\n${r.error ?? ""}`;
  const failingIn = (v: ValidationReport): ValidationReport["results"] => v.results.filter((r) => r.status !== "passed");
  const verdictsFor = (failing: ValidationReport["results"]): TriageResult[] => failing.flatMap((r) => verdicts.get(failure(r)) ?? []);
  // locator-heal: one proposal per failure, asked once like a verdict (undefined = asked, nothing proposed). Every
  // repair regenerates the whole suite from its own hint, so only the kept suite's hint says what it was offered.
  const proposals = new Map<string, HealRecord | undefined>();
  let bestHealed: HealRecord[] = [];
  /** Ask about the failures not asked yet and remember the confident verdicts; returns the new exclusions. */
  const ask = async (failing: ValidationReport["results"]): Promise<TriageResult[]> => {
    const fresh = failing.filter((r) => !asked.has(failure(r)));
    if (!deps.triage || fresh.length === 0) return [];
    for (const r of fresh) asked.add(failure(r));
    const answered = await deps.triage(fresh);
    for (const t of answered) {
      const r = fresh.find((f) => f.test === t.test);
      if (r) verdicts.set(failure(r), t);
      if (t.exclude) excludedTests.add(t.test);
    }
    return answered.filter((t) => t.exclude);
  };

  // One attempt at most when nothing but the tests of possible answers is red.
  while ((bestGreen < 1 || (bestOpen > 0 && forAnswers < 1)) && attempts < deps.maxRepair) {
    if (bestGreen === 1) forAnswers += 1;
    const failingNow = failingIn(validation);
    if (failingNow.length > 0 && failingNow.every(isUiCheck)) {
      deps.onProgress?.(`repair — skipped: the only failing tests are ${failingNow.length} UI check(s) — findings about the page, not code to repair.`);
      break;
    }
    let triage: Map<string, TriageResult> | undefined;
    let heals: Map<string, HealRecord> | undefined;
    if (deps.triage) {
      const failing = failingIn(validation);
      const newlyExcluded = await ask(failing);
      if (newlyExcluded.length > 0) {
        const names = newlyExcluded.map((t) => `${t.test} (${t.category})`).join(", ");
        deps.onProgress?.(`repair — triage: left out of repair as a likely app bug / broken environment: ${names}`);
      }
      const known = verdictsFor(failing);
      if (failing.length > 0 && known.filter((t) => t.exclude).length === failing.length) {
        deps.onProgress?.(`repair — skipped: all ${failing.length} failing test(s) look like an app bug or a broken environment.`);
        break; // before attempts += 1: nothing is left that repairing the code could fix
      }
      triage = new Map(known.map((t) => [t.test, t] as const));
      if (deps.heal) {
        heals = new Map();
        for (const r of failing) {
          const t = verdicts.get(failure(r));
          if (!t) continue;
          if (!proposals.has(failure(r))) proposals.set(failure(r), await deps.heal(r, t)); // one at a time: one page
          const h = proposals.get(failure(r));
          if (h) heals.set(r.test, h);
        }
        if (heals.size > 0) deps.onProgress?.(`repair — locator-heal: a verified replacement for ${heals.size} test(s) goes into the hint`);
      }
    }
    // #354: a name that differs from the page only by case is healed by code, with or without a decider.
    const byCase = failingIn(validation).flatMap((r) => (heals?.has(r.test) || triage?.get(r.test)?.exclude ? [] : (caseOnlyHeal(r) ?? [])));
    if (byCase.length > 0) {
      heals ??= new Map();
      for (const h of byCase) heals.set(h.test, h);
      deps.onProgress?.(`repair — locator-heal: ${byCase.length} name(s) differ from the page only by case; the page's name goes into the hint`);
    }
    attempts += 1;
    const failed = failedTestsHint(validation.results, triage, heals);
    const lintFindings = deps.lint?.(suite) ?? ""; // lint the suite that produced this failing validation
    const hint = [failed, lintFindings].filter(Boolean).join("\n");
    deps.onProgress?.(`repair — attempt ${attempts}`);
    const before = suite;
    suite = await deps.generate(hint);
    written.push(suite);
    repairs.push({ attempt: attempts, before, after: suite });
    for (const d of droppedChecks(before, suite, scan)) {
      deps.onProgress?.(`repair — attempt ${attempts} has fewer ${d.matcher.endsWith("()") ? "actions" : "checks"}: ${d.matcher} ${d.before} → ${d.after}; gone: ${d.gone.join(" | ")}`);
    }
    validation = await check(suite);

    if (score(validation) > bestGreen || (score(validation) === bestGreen && openAnswers(validation) < bestOpen)) {
      bestSuite = suite;
      bestValidation = validation;
      bestGreen = score(validation);
      bestOpen = openAnswers(validation);
      bestAttempt = attempts;
      bestHealed = [...(heals?.values() ?? [])].map((h) => withRerun(h, before, suite, validation));
    }

    // No-progress detection (Box 2): same green ratio AND the same failing tests → bail early.
    const snap = progressSnapshot(validation);
    if (!madeProgress(prevSnapshot, snap) && !deps.moved?.(validation)) {
      stoppedEarly = true;
      deps.onProgress?.("repair — stopped early: no progress vs the previous attempt (same failing tests).");
      break;
    }
    prevSnapshot = snap;
  }

  // Repair is over and errors in some files kept every suite from running. The other files have a right to run: one bad file
  // would otherwise report every good test as failed. The suite with the fewest bad files is written without them.
  if (deps.write && bestGreen === 0 && neverRan) {
    const left = written.map((s) => ({ s, errors: deps.errors?.(s) ?? [] }));
    const badFiles = (errors: LintFinding[]): Set<string> => new Set(errors.map((e) => e.file));
    const pick = left.reduce((a, b) => (badFiles(b.errors).size < badFiles(a.errors).size ? b : a));
    const bad = badFiles(pick.errors);
    const good = pick.s.files.filter((f) => !bad.has(f.path));
    if (good.some((f) => /(?<![\w$.])test\s*\(/.test(f.content))) {
      deps.onProgress?.(`validate — ${bad.size} file(s) still have errors in their code; the other ${good.length} are run without them`);
      await deps.write({ files: good });
      const v = await deps.validate();
      const results = [...v.results, ...pick.errors.map((e) => ({ test: `${e.kind} in ${e.file}`, status: "failed" as const, error: e.detail }))];
      bestSuite = pick.s;
      bestValidation = { ...v, results, greenRatio: results.filter((r) => r.status === "passed").length / results.length };
      bestAttempt = written.indexOf(pick.s);
    }
  }

  // The kept suite can be the last validation, which no loop head triaged: a test excluded earlier that still fails
  // there — its error reworded by the regenerated suite — is asked once more, so it does not drop out of the report.
  // A failure asked before is never asked again: a test that went into repair on a doubt is not reported as excluded.
  await ask(failingIn(bestValidation).filter((r) => excludedTests.has(r.test)));
  // Not repaired = the KEPT suite's failures that a confident triage excluded — a test that passed is not listed.
  const notRepaired = verdictsFor(failingIn(bestValidation)).filter((t) => t.exclude);
  // A check a later attempt put back is not missing from the kept suite.
  const droppedByRepair = repairs
    .filter((r) => r.attempt <= bestAttempt)
    .flatMap((r) => {
      const missing = new Set(droppedChecks(r.before, bestSuite, scan).map((d) => d.matcher));
      return droppedChecks(r.before, r.after, scan).filter((d) => missing.has(d.matcher)).map((d) => ({ attempt: r.attempt, ...d }));
    });
  return {
    bestSuite,
    // #354: a page snapshot is for the heal only; it holds what a test typed, and report.json keeps the validation
    bestValidation: { ...bestValidation, results: bestValidation.results.map(withoutSnapshot) },
    attempts,
    stoppedEarly,
    ...(notRepaired.length ? { notRepaired } : {}),
    ...(bestHealed.length ? { healed: bestHealed } : {}),
    ...(droppedByRepair.length ? { droppedByRepair } : {}),
  };
}
