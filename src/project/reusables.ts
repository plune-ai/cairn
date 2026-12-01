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
  classes: { name: string; methods: string[] }[];
  exports: string[];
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
const METHOD = /^\s+(?:(?:public|static|readonly|async)\s+)*(\w+)\s*(?:\([^;{]*(?:\{|$)|=\s*(?:async\s*)?\([^)]*\)\s*(?::[^=;]*)?=>)/gm;
const CLASS = /export\s+(?:default\s+)?(?:abstract\s+)?class\s+(\w+)/g;
const EXPORT = /export\s+(?:async\s+function|function|const|let)\s+(\w+)/g;
const STEP = /\b(Given|When|Then)\(\s*('(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`[^`]*`|\/(?:[^/\\\n]|\\.)+\/)/g;

/** What one file offers (classes with public methods, exports, step definitions). */
export function scanSource(text: string): Omit<Reusable, "file"> {
  const starts = [...text.matchAll(CLASS)];
  const classes = starts.map((m, i) => {
    const body = text.slice(m.index! + m[0].length, starts[i + 1]?.index ?? text.length);
    const methods = [...new Set([...body.matchAll(METHOD)].map((x) => x[1]!).filter((n) => !KEYWORDS.has(n)))];
    return { name: m[1]!, methods };
  });
  return {
    classes,
    exports: [...text.matchAll(EXPORT)].map((m) => m[1]!),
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

/** One line per file, paths relative to the folder the spec is written to (imports resolve from there). */
export function formatReusables(found: readonly Reusable[], at: { repoDir: string; specDir: string }): string {
  const lines: string[] = [];
  let size = 0;
  for (const r of found) {
    const path = importPath(at.specDir, join(at.repoDir, r.file));
    const parts = [
      ...r.classes.map((c) => `class ${c.name} { ${c.methods.join(", ")} }`),
      ...(r.exports.length ? [`exports ${r.exports.join(", ")}`] : []),
      ...(r.steps.length ? [`steps ${r.steps.slice(0, 20).join("; ")}`] : []),
    ];
    const line = `${path} — ${parts.join(" · ")}`;
    if (size + line.length > MAX_TEXT) break;
    size += line.length + 1;
    lines.push(line);
  }
  return lines.join("\n");
}
