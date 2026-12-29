import type { TestCase } from "../design/index.js";
import type { FileBlob, GeneratedSuite } from "./schema.js";
import { StructuredOutputError } from "../llm/structured.js";

/**
 * One reply of the model is capped (16,000 tokens on the 5.x tiers, thinking included). A live run with 25 cases ended in
 * the middle of a file, and the whole command failed. Above this many cases the suite is written in parts.
 */
export const CASES_PER_REPLY = 8;

type Generate = (cases: TestCase[], repairHint?: string) => Promise<GeneratedSuite>;

const chunks = <T>(xs: T[], n: number): T[][] => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, (i + 1) * n));

/** Two replies may both name a file `static-checks.spec.ts`: the later one gets a number, so neither is overwritten. */
function join(parts: FileBlob[]): GeneratedSuite {
  const taken = new Set<string>();
  return {
    files: parts.map((f) => {
      const [, stem = f.path, ext = ""] = /^(.*?)((?:\.spec|\.test)?\.[^./]+)?$/s.exec(f.path) ?? [];
      let path = f.path;
      for (let i = 2; taken.has(path); i++) path = `${stem}-${i}${ext}`;
      taken.add(path);
      return { ...f, path };
    }),
  };
}

const TITLE = /(?<![\w$.])test\s*\(\s*(['"`])((?:\\[\s\S]|(?!\1)[^\\])*)\1/g;
const titlesOf = (content: string): string[] => [...content.matchAll(TITLE)].map((m) => (m[2] ?? "").replace(/\\([\s\S])/g, "$1"));

const literal = (t: string): string => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** A hint names a test at the start of a line (`- <title>: <error>`) and a file as a whole word; a part of a longer title is another test. */
const names = (hint: string, f: FileBlob): boolean =>
  new RegExp(`(?<![\\w./-])${literal(f.path)}(?![\\w-])`).test(hint) ||
  titlesOf(f.content).some((t) => new RegExp(`^- (?:.* > )?${literal(t)}(?=:|$| \\[)`, "m").test(hint));

/**
 * Writes a suite of any size. Up to {@link CASES_PER_REPLY} cases: one reply, and a repair rewrites the suite, as before.
 * Above it: several replies, and a repair rewrites only the files that failed, so a test that passed is not touched.
 * A reply that was cut off is asked for again in halves, whatever the size. One case that cannot be written is left out
 * (the report lists it as not guarded) and does not take the other tests with it.
 */
export function batchedGenerator(cases: TestCase[], generate: Generate): (repairHint?: string) => Promise<GeneratedSuite> {
  let last: GeneratedSuite | undefined;
  let cutOff: unknown;
  const part = async (some: TestCase[], hint?: string): Promise<FileBlob[]> => {
    try {
      return (await generate(some, hint)).files;
    } catch (e) {
      if (!(e instanceof StructuredOutputError)) throw e;
      cutOff = e;
      if (some.length > 1) return write(some, hint, Math.ceil(some.length / 2));
      const id = some[0]?.stableId;
      return (last?.files ?? []).filter((f) => id && f.content.includes(id)); // a repair that failed keeps the old file
    }
  };
  const write = async (some: TestCase[], hint?: string, size = CASES_PER_REPLY): Promise<FileBlob[]> =>
    (await Promise.all(chunks(some, size).map((c) => part(c, hint)))).flat();
  return async (hint) => {
    if (cases.length === 0) return generate(cases, hint);
    const failed = hint && last && cases.length > CASES_PER_REPLY ? last.files.filter((f) => names(hint, f)) : [];
    // the case ids stand in the files as annotations; a file without one cannot be written again by itself
    const redo = cases.filter((c) => failed.some((f) => f.content.includes(c.stableId)));
    const traced = failed.length > 0 && failed.every((f) => redo.some((c) => f.content.includes(c.stableId)));
    const kept = traced ? (last?.files ?? []).filter((f) => !failed.includes(f)) : [];
    const files = [...kept, ...(await write(traced ? redo : cases, hint))];
    if (files.length === 0 && cutOff) throw cutOff;
    return (last = join(files));
  };
}
