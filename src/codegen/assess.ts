import type { GeneratedSuite } from "./schema.js";

/**
 * #390: what a generated spec's text says about its verdict, read before the spec is run. The errors are the forms that
 * pass whatever the page does; they go to the repair loop. The warnings and the criteria are for the reviewer (assess.json).
 * A reader of text, not a type checker: a helper that swallows an error in another file is not seen.
 */
export type AssessError = "unawaited-assertion" | "swallowed-assertion" | "after-hook-modifier";
export type AssessWarning = "nothing-after-sleep" | "conditional-skip" | "no-assertion" | "constant-assertion";

export interface AssessFinding<K extends string = AssessError | AssessWarning> {
  /** 0-based line. */
  line: number;
  kind: K;
  detail: string;
}

/** A file as `scan` reads it: strings and comments are not code; a string is its quotes, or an identifier in quotes. */
export interface CodeView {
  code: string[];
  strings: string[][];
}

/** Matchers that return a promise (Playwright 1.65), beside `toPass` and everything on `expect.poll`. */
const ASYNC_MATCHERS = new Set(
  ("toBeAttached toBeChecked toBeDisabled toBeEditable toBeEmpty toBeEnabled toBeFocused toBeHidden toBeInViewport toBeOK toBeVisible " +
    "toContainClass toContainText toHaveAccessibleDescription toHaveAccessibleErrorMessage toHaveAccessibleName toHaveAttribute toHaveCSS " +
    "toHaveClass toHaveCount toHaveId toHaveJSProperty toHaveRole toHaveScreenshot toHaveText toHaveTitle toHaveURL toHaveValue toHaveValues " +
    "toMatchAriaSnapshot toPass").split(" "),
);

/** The index just past the bracket that closes the one at `open`; the end of the text when nothing does. */
function closeOf(code: string, open: number): number {
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    if ("([{".includes(code[i]!)) depth += 1;
    else if (")]}".includes(code[i]!) && --depth === 0) return i + 1;
  }
  return code.length;
}

interface Assertion {
  at: number;
  /** Just past the matcher's call. */
  end: number;
  matcher: string;
  async: boolean;
  /** Says that something is not there: `.not`, `toBeHidden`, `toHaveCount(0)`. */
  negative: boolean;
  /** Checks a constant (`expect(true)`), so it is green whatever the page does. */
  constant: boolean;
  /** Checks a constant against itself (`expect(true).toBe(true)`), so it cannot fail. */
  alwaysTrue: boolean;
}

/**
 * The text from `expect`'s argument to the end of the matcher's call. Two texts are not compared: `scan` keeps a string
 * only as its quotes, so `'10'` and `'12'` look the same here.
 */
const ALWAYS_TRUE = /^\(\s*(?:(true|false|null|undefined|\d+)\s*(?:,[^()]*)?\)\s*\.\s*(?:toBe|toEqual|toStrictEqual)\s*\(\s*\1\s*\)|(?:true|[1-9]\d*)\s*(?:,[^()]*)?\)\s*\.\s*toBeTruthy\s*\()/;

function assertions(code: string): Assertion[] {
  const out: Assertion[] = [];
  for (const m of code.matchAll(/(?<![\w$.])expect\s*(?:\.\s*(soft|poll)\s*)?\(/g)) {
    const actual = closeOf(code, m.index + m[0].length - 1);
    const call = /^((?:\s*\.\s*(?:not|resolves|rejects))*)\s*\.\s*(\w+)\s*\(/.exec(code.slice(actual));
    if (!call) continue;
    const open = actual + call[0].length - 1;
    const end = closeOf(code, open);
    const matcher = call[2]!;
    out.push({
      at: m.index,
      end,
      matcher,
      async: m[1] === "poll" || ASYNC_MATCHERS.has(matcher) || /resolves|rejects/.test(call[1]!),
      negative: /\bnot\b/.test(call[1]!) || matcher === "toBeHidden" || (matcher === "toHaveCount" && /^\(\s*0\s*[,)]/.test(code.slice(open, end))),
      constant: /^\(\s*(?:true|false|null|undefined|\d+|''|""|``)\s*[,)]/.test(code.slice(m.index + m[0].length - 1, actual)),
      alwaysTrue: ALWAYS_TRUE.test(code.slice(m.index + m[0].length - 1, end)),
    });
  }
  return out;
}

/** The expression at `at` is a statement of its own, so the promise it makes is dropped. A value used in any way is not. */
function isStatement(code: string, at: number): boolean {
  const before = code.slice(0, at);
  const kept = before.trimEnd();
  if (kept === "") return true;
  const word = /(?<![\w$.])[A-Za-z]+$/.exec(kept)?.[0];
  if (word === "await" || word === "return" || word === "yield") return false;
  if (word === "void" || word === "else") return true;
  if (/[,([=:?&|+\-*/%<>!.^~]$/.test(kept)) return false;
  return /[;{})]$/.test(kept) || before.slice(kept.length).includes("\n");
}

/** A handler that lets the failure out: it throws, or asserts something itself. */
const LETS_OUT = /\bthrow\b|\bexpect\b|\.\s*reject\s*\(/;

const lineAt = (code: string, at: number): number => code.slice(0, at).split("\n").length - 1;

/** Forms that are green whatever the page does. */
export function assessErrors({ code: lines }: CodeView): AssessFinding<AssessError>[] {
  const code = lines.join("\n");
  const out: AssessFinding<AssessError>[] = [];
  const add = (at: number, kind: AssessError, detail: string): void => void out.push({ line: lineAt(code, at), kind, detail });
  const found = assertions(code);
  for (const a of found) {
    if (a.async && isStatement(code, a.at)) {
      add(a.at, "unawaited-assertion", `expect(...).${a.matcher}() returns a promise and nothing awaits it: the test can end before it is checked — write await expect(...)`);
    }
    const handler = /^\s*\.\s*catch\s*\(/.exec(code.slice(a.end));
    if (handler) {
      const open = a.end + handler[0].length - 1;
      if (!LETS_OUT.test(code.slice(open, closeOf(code, open)))) {
        add(a.at, "swallowed-assertion", `the .catch() after expect(...).${a.matcher}() drops its failure, so the test passes either way — remove the .catch()`);
      }
    }
  }
  for (const m of code.matchAll(/(?<![\w$.])try\s*\{/g)) {
    const bodyEnd = closeOf(code, m.index + m[0].length - 1);
    const handler = /^\s*catch\s*(?:\([^)]*\)\s*)?\{/.exec(code.slice(bodyEnd));
    if (!handler) continue;
    const open = bodyEnd + handler[0].length - 1;
    const inside = found.find((a) => a.at > m.index && a.end <= bodyEnd);
    if (inside && !LETS_OUT.test(code.slice(open, closeOf(code, open)))) {
      add(inside.at, "swallowed-assertion", `this expect() is in a try whose catch does not rethrow, so the test passes either way — take the assertion out of the try`);
    }
  }
  for (const h of afterHooks(code)) {
    const m = h.modifier.exec(code.slice(h.start, h.end));
    if (m) {
      add(h.start + m.index, "after-hook-modifier", `${m[1]}() in ${h.name} changes the verdict of a test that has already run (with fail(), a red test is reported as passed) — remove it from the hook`);
    }
  }
  return out;
}

function afterHooks(code: string): { name: string; start: number; end: number; modifier: RegExp }[] {
  return [...code.matchAll(/(?<![\w$.])([\w$]+)\s*\.\s*(afterEach|afterAll)\s*\(/g)].map((m) => {
    const start = m.index + m[0].length - 1;
    const base = m[1]!.replace(/\$/g, "\\$");
    return {
      name: m[2]!,
      start,
      end: closeOf(code, start),
      modifier: new RegExp(String.raw`(?<![\w$.])(?:${base}(?:\s*\.\s*info\s*\(\s*\))?|testInfo)\s*\.\s*(fail|skip|fixme)\s*\(`),
    };
  });
}

interface TestBlock {
  line: number;
  start: number;
  end: number;
  strings: Set<string>;
}

/** `test('title', …)`, also `.only`, `.skip`, `.fixme`, `.fail`; not `test.describe`, a hook or `test.step`. */
function testBlocks(view: CodeView, code: string): TestBlock[] {
  return [...code.matchAll(/(?<![\w$.])test\s*(?:\.\s*(?:only|skip|fixme|fail)\s*)?\(\s*(?=['"`])/g)].map((m) => {
    const end = closeOf(code, code.indexOf("(", m.index));
    const line = lineAt(code, m.index);
    return { line, start: m.index, end, strings: new Set(view.strings.slice(line, lineAt(code, end) + 1).flat()) };
  });
}

/** Not wrong by form, but worth a reviewer's look. */
export function assessWarnings(view: CodeView): AssessFinding<AssessWarning>[] {
  const code = view.code.join("\n");
  const out: AssessFinding<AssessWarning>[] = [];
  const add = (at: number, kind: AssessWarning, detail: string): void => void out.push({ line: lineAt(code, at), kind, detail });
  const found = assertions(code);
  for (const m of code.matchAll(/\bwaitForTimeout\s*\(/g)) {
    const end = closeOf(code, m.index + m[0].length - 1);
    const next = end + /^[\s;]*(?:await\s+)?/.exec(code.slice(end))![0].length;
    if (found.some((a) => a.at === next && a.negative)) {
      add(m.index, "nothing-after-sleep", "a fixed wait and then a check that nothing appeared: it passes when the thing is only slower — wait for what does happen first, then check");
    }
  }
  for (const a of found) {
    if (a.alwaysTrue) add(a.at, "constant-assertion", "this expect() compares a constant with itself, so it cannot fail — check something the page shows");
  }
  const hooks = afterHooks(code);
  for (const m of code.matchAll(/(?<![\w$.])test\s*\.\s*(skip|fixme)\s*\(\s*(?!['"`])/g)) {
    if (hooks.some((h) => m.index > h.start && m.index < h.end)) continue; // an error already
    add(m.index, "conditional-skip", `test.${m[1]}() while the test runs: on the runs it skips, nothing is checked`);
  }
  const checks = checksIn(code);
  for (const t of testBlocks(view, code)) {
    if (!checks(code.slice(t.start, t.end))) add(t.start, "no-assertion", "no expect() in this test or in the functions of this file it calls: it passes when its steps do not throw");
  }
  return out;
}

/** An assertion in the test's own text, or a call named as one (`cart.expectTotal()`), which lives in another file. */
const CHECKS = /expect|assert|verify/i;

/** Whether a piece of the file checks anything, itself or through a function declared in the same file (of any depth). */
function checksIn(code: string): (text: string) => boolean {
  const bodies = new Map<string, string>();
  for (const m of code.matchAll(/(?<![\w$.])(?:function\s+([\w$]+)|(?:const|let)\s+([\w$]+)\s*(?::[^=;]*)?=\s*(?:async\s*)?(?=\(|function\b|[\w$]+\s*=>))/g)) {
    const from = m.index + m[0].length;
    const params = code.indexOf("(", from);
    const brace = code.indexOf("{", params < 0 ? from : closeOf(code, params));
    const lineEnd = code.indexOf(";", from);
    // a body in braces, else the expression up to the semicolon
    const end = brace >= 0 && (lineEnd < 0 || brace < lineEnd) ? closeOf(code, brace) : lineEnd < 0 ? code.length : lineEnd;
    bodies.set((m[1] ?? m[2])!, code.slice(from, end));
  }
  const checking = new Set<string>();
  const checks = (text: string): boolean => CHECKS.test(text) || [...text.matchAll(/(?<![\w$.])([\w$]+)\s*\(/g)].some((c) => checking.has(c[1]!));
  for (let grew = true; grew; ) {
    grew = false;
    for (const [name, body] of bodies) {
      if (!checking.has(name) && checks(body)) {
        checking.add(name);
        grew = true;
      }
    }
  }
  return checks;
}

/** What a case promises, and whether a test of it checks anything. */
export interface CriterionEntry {
  /** The case's `stableId`. */
  caseId: string;
  title: string;
  expected: string[];
  file?: string;
  /** 1-based line of the test; absent when no test carries the case's id. */
  line?: number;
  /** `expect` calls in the test's own text; whether they check THIS result is for the reviewer. */
  assertions: number;
  /** No `expect` in the test itself, but it calls something that checks. */
  viaHelper?: true;
  /** #408, for a case whose assertions are `named`: the expected results that no assertion of its test names. */
  unmatched?: string[];
}

export interface AssessedCase {
  stableId: string;
  title: string;
  expected: string | readonly string[];
  /** #408: the codegen was told to put each expected result, verbatim, in the message of the assertion that checks it. */
  named?: true;
}

/** How a text of a case is compared with its copy in the code. */
export const normText = (s: string): string => s.toLowerCase().replace(/\s+/g, " ").trim().replace(/[.:;!]+$/, "");

/** Each case against the test that carries its annotation. */
export function mapCriteria(files: readonly (CodeView & { path: string })[], cases: readonly AssessedCase[]): CriterionEntry[] {
  const tests = files.flatMap((f) => {
    const code = f.code.join("\n");
    const checks = checksIn(code);
    const found = assertions(code);
    return testBlocks(f, code).map((t) => {
      const own = found.filter((a) => a.at >= t.start && a.at < t.end);
      const names = own.filter((a) => !a.constant).flatMap((a) => f.strings.slice(lineAt(code, a.at), lineAt(code, a.end) + 1).flat().map(normText));
      return { path: f.path, line: t.line, strings: t.strings, n: own.length, names, checks: checks(code.slice(t.start, t.end)) };
    });
  });
  return cases.map((c) => {
    const marked = tests.filter((t) => t.strings.has(c.stableId));
    // A human case is one test; the model may have left it out of the map the annotation is written from.
    const own = marked.length === 0 && c.named && cases.length === 1 ? tests : marked;
    const best = own.sort((a, b) => b.n - a.n)[0];
    const expected = typeof c.expected === "string" ? [c.expected] : [...c.expected];
    const names = new Set(own.flatMap((t) => t.names));
    return {
      caseId: c.stableId,
      title: c.title,
      expected,
      ...(best ? { file: best.path, line: best.line + 1 } : {}),
      assertions: best?.n ?? 0,
      ...(best?.n === 0 && own.some((t) => t.checks) ? { viaHelper: true as const } : {}),
      ...(c.named ? { unmatched: expected.filter((e) => !names.has(normText(e))) } : {}),
    };
  });
}

/** What a test does to the page. The ways to do one thing are one kind: `fill` turned into `pressSequentially` is not a removed action. */
const ACTIONS: Record<string, string> = {
  click: "click()", dblclick: "click()", tap: "click()",
  fill: "fill()", type: "fill()", pressSequentially: "fill()",
  press: "press()",
  check: "check()", uncheck: "check()", setChecked: "check()",
  selectOption: "selectOption()", setInputFiles: "setInputFiles()", dragTo: "dragTo()",
};
const ACTION = new RegExp(`\\.\\s*(${Object.keys(ACTIONS).join("|")})\\s*\\(`, "g");

/** #408: a kind of assertion, or of action, a repaired suite has fewer of than the suite it repaired. */
export interface DroppedChecks {
  /** The matcher, with `not ` before it when the assertion says that something is not there; for an action its name with `()`. */
  matcher: string;
  before: number;
  after: number;
  /** The assertions of this kind whose text is no longer there; with a rewritten locator among them, more than were lost. */
  gone: string[];
}

/**
 * #408: what a repair took out of the checks and the actions: a test that no longer presses the button is green too.
 * Counted by matcher over the whole suite, so an assertion with a corrected
 * locator, or one moved into a helper, is not a dropped one.
 */
export function droppedChecks(before: GeneratedSuite, after: GeneratedSuite, view: (content: string) => CodeView): DroppedChecks[] {
  const kinds = (s: GeneratedSuite): Map<string, string[]> => {
    const out = new Map<string, string[]>();
    for (const f of s.files) {
      const code = view(f.content).code.join("\n");
      const lines = f.content.split("\n");
      const add = (kind: string, at: number, end: number): void => {
        const text = lines.slice(lineAt(code, at), lineAt(code, end) + 1).join(" ").replace(/\s+/g, " ").trim();
        out.set(kind, [...(out.get(kind) ?? []), text.length > 200 ? `${text.slice(0, 200)}…` : text]);
      };
      for (const a of assertions(code)) add(`${a.negative ? "not " : ""}${a.matcher}`, a.at, a.end);
      for (const m of code.matchAll(ACTION)) add(ACTIONS[m[1]!]!, m.index, m.index);
    }
    return out;
  };
  const now = kinds(after);
  return [...kinds(before)].flatMap(([matcher, was]) => {
    const left = now.get(matcher) ?? [];
    return left.length < was.length ? [{ matcher, before: was.length, after: left.length, gone: was.filter((t) => !left.includes(t)) }] : [];
  });
}

export interface AssessReport {
  schemaVersion: 1;
  findings: { file: string; line: number; kind: AssessError | AssessWarning; level: "error" | "warning"; detail: string }[];
  criteria: CriterionEntry[];
  /** #408: checks a repair attempt removed and the kept suite still lacks; absent when there are none. */
  droppedByRepair?: (DroppedChecks & { attempt: number })[];
}

/** The whole review of a suite; `view` reads one file (lint's `scan`). */
export function assessSuite(suite: GeneratedSuite, cases: readonly AssessedCase[], view: (content: string) => CodeView): AssessReport {
  const files = suite.files.map((f) => ({ path: f.path, ...view(f.content) }));
  const level = <K extends AssessError | AssessWarning>(path: string, l: "error" | "warning", found: AssessFinding<K>[]) =>
    found.map((x) => ({ file: path, line: x.line + 1, kind: x.kind, level: l, detail: x.detail }));
  return {
    schemaVersion: 1,
    findings: files.flatMap((f) => [...level(f.path, "error", assessErrors(f)), ...level(f.path, "warning", assessWarnings(f))]),
    criteria: mapCriteria(files, cases),
  };
}
