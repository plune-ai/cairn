/**
 * ADR-0024 §4 — what a target repository already has for a generated spec to reuse: page objects (exported classes and
 * their public methods), helpers and fixtures (exported functions / consts), Cucumber step definitions.
 *
 * Read-only and best-effort, like `parseConfigConventions`: text regexes over files that sit in a reusable place
 * (`pages/`, `page-objects/`, `steps/`, `fixtures/`, `support/`, `*.page.ts`, `*.steps.ts`, `fixtures.ts`), never an
 * import or an evaluation of the repo's code.
 */
import { readdir, readFile, stat } from "node:fs/promises";
import { isAbsolute, join, relative, sep, win32 } from "node:path";

export interface Reusable {
  /** Path relative to the repo, with `/`. */
  file: string;
  /**
   * `does[i]`: the statements of `methods[i]` on one line, capped ("" when it has none). `signs[i]`: how it is called,
   * `static startRun(name: string)`, `get total`. `takes`: the parameters of the constructor; `fields`: its public locators.
   */
  classes: { name: string; methods: string[]; does: string[]; signs?: string[]; takes?: string; fields?: string[] }[];
  exports: string[];
  /** `exports[i]` with its parameters when it is a function. */
  exportSigns?: string[];
  steps: string[];
}

const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", "out", "coverage", "runs", "playwright-report", "test-results", ".next", ".cairn-cache"]);
const REUSE_DIR = /^(pages?|page-?objects?|pageobjects|pom|steps?|step-?definitions|support|fixtures?|helpers)$/i;
const REUSE_FILE = /(?:\.(?:page|po|steps?|fixtures?)|^(?:fixtures?|steps?))\.[cm]?[jt]sx?$/i;
const CODE_FILE = /\.[cm]?[jt]sx?$/i;
const NOT_REUSABLE = /\.(?:spec|test)\.[cm]?[jt]sx?$|\.d\.ts$/i;
// ponytail: fixed caps keep a huge monorepo from stalling the run; raise them when a real repo misses its page objects.
const MAX_ENTRIES = 5000;
const MAX_FILES = 200;
const MAX_FILE_BYTES = 64 * 1024;
const MAX_TEXT = 6000;

const KEYWORDS = new Set(["constructor", "if", "for", "while", "switch", "catch", "function", "return", "await"]);
// A member declaration: `name(…) {` (or a parameter list that goes on to the next line), or an arrow property
// `name = async (…) =>`. A call statement (`expect(x).toBe(y);`) reaches its `;` first and is skipped.
// ponytail: a call that takes a callback (`helper(() => {`) still reads as a method; a TS parser if that noise matters.
const METHOD = /^\s+(?:(?:public|static|readonly|async|get)\s+)*(\w+)\s*(?:\([^;{]*(?:\{|$)|=\s*(?:async\s*)?\([^)]*\)\s*(?::[^=;]*)?=>)/gm;
const CLASS = /export\s+(?:default\s+)?(?:abstract\s+)?class\s+(\w+)/g;
const EXPORT = /export\s+(?:async\s+function|function|const|let)\s+(\w+)/g;
const STEP = /\b(Given|When|Then)\(\s*('(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`[^`]*`|\/(?:[^/\\\n]|\\.)+\/)/g;

// The end of a member's parameter list: `)`, an optional return type, then `{` or `=>`.
const BODY_START = /\)\s*(?::[^{;=]*)?(\{|=>\s*\{?)/g;
const MAX_DOES = 240;
const MAX_PARAMS = 160;
/** A public locator of a page object: `readonly save: Locator;` or `readonly rows = page.getByRole(…)`. */
const FIELD = /^\s+(?:public\s+)?(?:readonly\s+)?(\w+)\s*(?::\s*Locator\b|=\s*(?:this\.)?page\.(?:getBy|locator))/gm;

/** The parameter list that opens at or after `at`, on one line: `name: string, opts = {}`; "" when it is empty. */
function paramsAt(body: string, at: number): string {
  const from = body.indexOf("(", at);
  if (from < 0) return "";
  let to = from + 1;
  for (let depth = 1; to < body.length && depth > 0; to++) depth += body[to] === "(" ? 1 : body[to] === ")" ? -1 : 0;
  const text = body
    .slice(from + 1, to - 1)
    .replace(/\b(?:private|protected|public|readonly)\s+/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/,$/, "");
  return text.length > MAX_PARAMS ? `${text.slice(0, MAX_PARAMS - 1)}…` : text;
}

/**
 * #370: what a method does, as its statements on one line (`page.getByLabel("Name").fill(name); page.getByRole(…).click()`),
 * so the model sees that `register()` also submits and does not repeat that step. Braces are counted without parsing
 * strings, capped at {@link MAX_DOES} characters.
 */
function actionsOf(body: string, at: number): string {
  BODY_START.lastIndex = at;
  const head = BODY_START.exec(body);
  if (!head) return "";
  const from = head.index + head[0].length;
  let to: number;
  if (head[0].endsWith("{")) {
    let depth = 1;
    for (to = from; to < body.length && depth > 0; to++) depth += body[to] === "{" ? 1 : body[to] === "}" ? -1 : 0;
    to--;
  } else {
    to = body.slice(from).search(/[;\n]/);
    to = to < 0 ? body.length : from + to;
  }
  const text = body
    .slice(from, to)
    .replace(/\s+/g, " ")
    .replace(/ \./g, ".")
    .split(";")
    .map((s) => s.replace(/^[\s{}]+|[\s{}]+$/g, "").replace(/\bawait /g, "").replace(/\bthis\.page\./g, "page."))
    .filter(Boolean)
    .join("; ");
  return text.length > MAX_DOES ? `${text.slice(0, MAX_DOES - 1)}…` : text;
}

/** What one file offers (classes with public methods, exports, step definitions). */
export function scanSource(text: string): Omit<Reusable, "file"> {
  const starts = [...text.matchAll(CLASS)];
  const classes = starts.map((m, i) => {
    const body = text.slice(m.index! + m[0].length, starts[i + 1]?.index ?? text.length);
    const methods: string[] = [];
    const does: string[] = [];
    const signs: string[] = [];
    let takes: string | undefined;
    for (const x of body.matchAll(METHOD)) {
      if (x[1] === "constructor") takes = paramsAt(body, x.index!);
      if (KEYWORDS.has(x[1]!)) continue;
      if (methods.includes(x[1]!)) continue;
      methods.push(x[1]!);
      does.push(actionsOf(body, x.index!));
      const before = x[0].slice(0, x[0].indexOf(x[1]!));
      signs.push(/\bget\s+$/.test(before) ? `get ${x[1]}` : `${/\bstatic\b/.test(before) ? "static " : ""}${x[1]}(${paramsAt(body, x.index!)})`);
    }
    const fields = [...new Set([...body.matchAll(FIELD)].map((x) => x[1]!))];
    return { name: m[1]!, methods, does, signs, ...(takes ? { takes } : {}), ...(fields.length ? { fields } : {}) };
  });
  const exported = [...text.matchAll(EXPORT)];
  return {
    classes,
    exports: exported.map((m) => m[1]!),
    exportSigns: exported.map((m) => (/\bfunction\s/.test(m[0]) ? `${m[1]}(${paramsAt(text, m.index!)})` : m[1]!)),
    steps: [...text.matchAll(STEP)].map((m) => `${m[1]} ${m[2]}`),
  };
}

/** Walk the repo and return every reusable file that offers something. */
export async function findReusables(repoDir: string): Promise<Reusable[]> {
  const out: Reusable[] = [];
  let seen = 0;
  let read = 0;
  const walk = async (dir: string, inReuseDir: boolean): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if (++seen > MAX_ENTRIES || read >= MAX_FILES) return;
      const full = join(dir, e.name);
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name) && !e.name.startsWith(".")) await walk(full, inReuseDir || REUSE_DIR.test(e.name));
        continue;
      }
      if (!e.isFile() || !CODE_FILE.test(e.name) || NOT_REUSABLE.test(e.name)) continue;
      if (!inReuseDir && !REUSE_FILE.test(e.name)) continue;
      if ((await stat(full)).size > MAX_FILE_BYTES) continue;
      read++;
      const found = scanSource(await readFile(full, "utf8"));
      if (found.classes.length || found.exports.length || found.steps.length) {
        out.push({ file: relative(repoDir, full).split(sep).join("/"), ...found });
      }
    }
  };
  await walk(repoDir, false);
  return out;
}

/**
 * How a file in `fromDir` imports `target`: `./x` or `../x`, with `/`. Across Windows drives there is no relative path,
 * so the absolute one is given (with `/`) instead of a broken `./D:/…`.
 */
export function importPath(fromDir: string, target: string): string {
  const rel = relative(fromDir, target).split(sep).join("/");
  if (isAbsolute(rel) || win32.isAbsolute(rel)) return rel;
  return rel.startsWith(".") ? rel : `./${rel}`;
}

/**
 * One line per file, paths relative to the folder the spec is written to (imports resolve from there). Each method shows
 * how it is called and what it does (`register(name: string) → page.getByLabel(…).fill(name); page.getByRole(…).click()`,
 * #370); a file whose line would not fit the budget keeps the calls only, then the names only.
 */
export function formatReusables(found: readonly Reusable[], at: { repoDir: string; specDir: string }): string {
  const lines: string[] = [];
  let size = 0;
  for (const r of found) {
    const path = importPath(at.specDir, join(at.repoDir, r.file));
    const format = (level: "does" | "signs" | "names"): string => {
      const withDoes = level === "does";
      const full = level !== "names";
      const parts = [
        ...r.classes.map((c) => {
          const methods = c.methods.map((m, i) => {
            const call = (full && c.signs?.[i]) || m;
            return withDoes && c.does[i] ? `${call} → ${c.does[i]}` : call;
          });
          const fields = full && c.fields?.length ? [`locators ${c.fields.join(", ")}`] : [];
          return `class ${c.name}${full && c.takes ? ` (new ${c.name}(${c.takes}))` : ""} { ${[...methods, ...fields].join(withDoes || (full && c.signs) ? " | " : ", ")} }`;
        }),
        ...(r.exports.length ? [`exports ${((full && r.exportSigns) || r.exports).join(", ")}`] : []),
        ...(r.steps.length ? [`steps ${r.steps.slice(0, 20).join("; ")}`] : []),
      ];
      return `${path} — ${parts.join(" · ")}`;
    };
    let line = format("does");
    if (size + line.length > MAX_TEXT) line = format("signs");
    if (size + line.length > MAX_TEXT) line = format("names");
    if (size + line.length > MAX_TEXT) break;
    size += line.length + 1;
    lines.push(line);
  }
  return lines.join("\n");
}
