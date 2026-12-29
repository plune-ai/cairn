import type { TestCase } from "../design/index.js";
import { isAutomated } from "../design/schema.js";
import { CASE_ANNOTATION, type GeneratedSuite } from "../codegen/schema.js";
import type { ValidationReport } from "../validate/index.js";

export interface UnguardedCase {
  title: string;
  /** `not run`: its test is written, but nothing ran it, for example because its file had an error. */
  why: "manual" | "no test" | "not run" | "test not green";
}

const norm = (t: string): string => t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const lastPart = (t: string): string => t.split(" > ").at(-1) ?? t;

/** `test('<title>', { annotation: { type: "stableId", description: "<id>" } }`, as the generator writes it. */
const ANNOTATED = new RegExp(String.raw`(?<![\w$.])test\s*\(\s*(['"\x60])((?:\\[\s\S]|(?!\1)[^\\])*)\1\s*,\s*\{\s*annotation:\s*\{\s*type:\s*"${CASE_ANNOTATION}",\s*description:\s*"([^"]*)"`, "g");

/**
 * The designed cases no green test stands behind. "100% green" is about the tests that exist; this is about the behaviour
 * the run itself found worth checking and left open. A test belongs to a case by the id written into it, or by the very
 * same title. A partly equal title is not enough: "Search" is not guarded by a green "Search ignores letter case".
 */
export function unguardedCases(testCases: TestCase[], validation: ValidationReport | undefined, suite?: GeneratedSuite): UnguardedCase[] {
  const titlesById = new Map<string, Set<string>>();
  for (const f of suite?.files ?? [])
    for (const m of f.content.matchAll(ANNOTATED)) {
      const title = norm((m[2] ?? "").replace(/\\([\s\S])/g, "$1"));
      titlesById.set(m[3]!, (titlesById.get(m[3]!) ?? new Set()).add(title));
    }
  return testCases.flatMap((tc): UnguardedCase[] => {
    if (!isAutomated(tc)) return [{ title: tc.title, why: "manual" }];
    const written = titlesById.get(tc.stableId);
    const titles = written ?? new Set([norm(tc.title)]);
    const own = (validation?.results ?? []).filter((r) => titles.has(norm(r.test)) || titles.has(norm(lastPart(r.test))));
    if (own.length === 0) return [{ title: tc.title, why: written ? "not run" : "no test" }];
    return own.every((r) => r.status === "passed") ? [] : [{ title: tc.title, why: "test not green" }];
  });
}

/** What a person can do next, one line per reason. */
export function unguardedAdvice(cases: UnguardedCase[], o: { runDir: string; allowMutations?: boolean }): string[] {
  const n = (why: UnguardedCase["why"]): number => cases.filter((c) => c.why === why).length;
  const flag = o.allowMutations ? " --allow-mutations" : "";
  const out: string[] = [];
  if (n("manual"))
    out.push(
      o.allowMutations
        ? `${n("manual")} manual: run them by hand, or mark the ones a browser can check with \`cairn promote --run ${o.runDir} --cases <ids>\` and then \`cairn automate --run ${o.runDir} --validate${flag}\``
        : `${n("manual")} manual: most wait because tests may not change data. On an environment you can throw away, run again with --allow-mutations`,
    );
  if (n("test not green")) out.push(`${n("test not green")} with a test that is not green: read the error first, it may be a defect of the app`);
  if (n("not run")) out.push(`${n("not run")} with a test that was written and not run: the failures list names the error in its file; correct it and run the file`);
  if (n("no test")) out.push(`${n("no test")} without a test traced to them: \`cairn automate --run ${o.runDir} --validate${flag}\``);
  return out;
}
