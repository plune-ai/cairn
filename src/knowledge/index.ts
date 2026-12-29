import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { answersSection, loadQuestions, questionsFileIn } from "./questions.js";

/** A knowledge file's scope (BORROW-03, #92): which run kind it applies to. */
export type KnowledgeScope = "web" | "api" | "all";

/** Run scope — a web run injects web+all, an api run injects api+all. */
export type RunScope = "web" | "api";

/** What a knowledge run is looking for: its kind + the target it matches file keys against. */
export interface KnowledgeQuery {
  /** Run scope. Default "web" (back-compat — existing `url:` files stay web-scoped). */
  scope?: RunScope;
  /** Web run target (page URL) — matched against a file's url/path/endpoint key. */
  url?: string;
  /** API run target (endpoint/path) — matched the same way for api-scoped files. #22 wires this. */
  endpoint?: string;
}

/** Parsed front-matter we care about: an explicit scope, the match key, and api auth headers. */
interface Frontmatter {
  scope?: KnowledgeScope;
  /** First present of `url:` / `path:` / `endpoint:` — the pattern matched against the run target. */
  pattern?: string;
  /** `header.<Name>:` keys — request headers the API runner (#133) applies. `${ENV}` is resolved. */
  headers: Record<string, string>;
}

function parseFrontmatter(raw: string): Frontmatter {
  const fm = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!fm?.[1]) return { headers: {} };
  const lines = fm[1].split(/\r?\n/).map((l) => l.trim());
  const value = (key: string): string | undefined => {
    const line = lines.find((l) => new RegExp(`^${key}:`).test(l));
    return line ? line.replace(new RegExp(`^${key}:\\s*`), "").trim() : undefined;
  };
  const rawScope = value("scope")?.toLowerCase();
  // Only a recognized value counts; an empty/unknown scope falls back to the directory default.
  const scope = rawScope === "web" || rawScope === "api" || rawScope === "all" ? rawScope : undefined;
  // Key precedence: url || path || endpoint (a single file declares one of them).
  const pattern = value("url") ?? value("path") ?? value("endpoint");

  // `header.<Name>: <value>` — collect auth/headers; resolve `${ENV}` so secrets stay out of the file.
  const headers: Record<string, string> = {};
  for (const l of lines) {
    const m = l.match(/^header\.([^:]+):\s*(.*)$/);
    if (m) headers[m[1]!.trim()] = expandEnv(m[2]!.trim());
  }
  return { scope, pattern, headers };
}

/** Replace `${VAR}` with `process.env.VAR` (empty if unset) so credentials live in env, not files. */
function expandEnv(v: string): string {
  return v.replace(/\$\{([^}]+)\}/g, (_, name) => process.env[name] ?? "");
}

function stripFrontmatter(raw: string): string {
  return raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "").trim();
}

/** List `*.md` under `dir` (non-recursive); missing dir → []. */
async function mdFiles(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir)).filter((f) => f.endsWith(".md"));
  } catch {
    return [];
  }
}

/**
 * Load domain knowledge (.md with credentials/validation rules/notes), scope- and key-matched
 * (idea from explorbot's `KnowledgeTracker`, #92). Directory convention: `dir/` = web (keyed by
 * `url:`), `dir/api/` = api (keyed by `path:`/`endpoint:`); an explicit `scope:` front-matter
 * (web | api | all) overrides the directory default. `scope: all` (e.g. shared credentials) is
 * available to BOTH web and api runs.
 *
 * A file is injected when its scope matches the run (`run scope` or `all`) AND its key pattern is
 * contained in the run target (web → url, api → endpoint); a file with no key is global within its
 * scope. Back-compat: a base-dir file without `scope:` is web — existing `url:` files behave exactly
 * as before. Injected into the design prompt → the bot knows facts not visible in the snapshot. #388: the questions a
 * person answered (`questions.json` in the same folder) come last.
 */
export async function loadKnowledge(dir: string, query: KnowledgeQuery = {}): Promise<string> {
  const parts: string[] = [];
  for (const { raw } of await matchingFiles(dir, query)) {
    const body = stripFrontmatter(raw);
    if (body.length > 0) parts.push(body);
  }
  const answers = answersSection(await loadQuestions(questionsFileIn(dir)));
  if (answers) parts.push(answers);
  return parts.join("\n\n");
}

/**
 * Auth/headers for an API run, gathered from matching api/all-scope knowledge (#92) — the runner (#133)
 * merges these under the user's config headers (config wins). `${ENV}` placeholders in a file resolve
 * from `process.env`, so the credential itself lives in the environment, never in the committed file.
 */
export async function loadApiCreds(dir: string, query: KnowledgeQuery = {}): Promise<Record<string, string>> {
  const headers: Record<string, string> = {};
  for (const { fm } of await matchingFiles(dir, { ...query, scope: "api" })) {
    Object.assign(headers, fm.headers); // later files override earlier — deterministic dir order
  }
  return headers;
}

/** Scan base (web) + api subdir, return the files whose scope + key match this run, with parsed front-matter. */
async function matchingFiles(
  dir: string,
  query: KnowledgeQuery,
): Promise<{ raw: string; fm: Frontmatter }[]> {
  const runScope: RunScope = query.scope ?? "web";
  const target = (runScope === "api" ? query.endpoint : query.url) ?? "";

  // Candidates from the base dir (default web) and the api subdir (default api); scope: front-matter overrides.
  const candidates: { dir: string; file: string; dirDefault: KnowledgeScope }[] = [
    ...(await mdFiles(dir)).map((file) => ({ dir, file, dirDefault: "web" as const })),
    ...(await mdFiles(join(dir, "api"))).map((file) => ({ dir: join(dir, "api"), file, dirDefault: "api" as const })),
  ];

  const out: { raw: string; fm: Frontmatter }[] = [];
  for (const c of candidates) {
    const raw = await readFile(join(c.dir, c.file), "utf8");
    const fm = parseFrontmatter(raw);
    const fileScope = fm.scope ?? c.dirDefault;
    if (fileScope !== "all" && fileScope !== runScope) continue; // wrong scope for this run
    if (fm.pattern && !target.includes(fm.pattern)) continue; // keyed file: target must contain the pattern
    out.push({ raw, fm });
  }
  return out;
}

/** Where the project's memory file sits in the target repo (ADR-0021 §4); the platform exports it under this path. */
export const MEMORY_RULES_FILE = "plune/memory/rules.md";

/** The project's memory as read from the target repo: the rules, whether the files exist, and the prompt section. */
export interface ProjectMemory {
  /** `plune/memory/rules.md` exists (it may still hold no rules). */
  found: boolean;
  rules: string[];
  /** `CAIRN.md` at the repo root exists and is not empty. */
  cairnMd: boolean;
  /** #388: how many answered questions `knowledge/questions.json` of the repo holds; absent for none. */
  answers?: number;
  /** Prompt section for the codegen; "" when there is nothing to say. */
  section: string;
}

/**
 * The rules of a `rules.md` as the platform exports it: a `## <id>` heading per rule, the rule's words quoted line by line
 * (`> line`, a blank line as a bare `>`), then a `Source: …` line. Everything outside the quotes (title, intro, source
 * lines, "No rules yet.") is metadata, not a rule.
 */
export function parseMemoryRules(md: string): string[] {
  return md
    .split(/^## /m)
    .slice(1)
    .map((section) =>
      section
        .split(/\r\n|[\n\r\u2028\u2029]/)
        .filter((l) => l.startsWith(">"))
        .map((l) => l.replace(/^> ?/, ""))
        .join("\n")
        .trim(),
    )
    .filter(Boolean);
}

/** Read `plune/memory/rules.md`, `CAIRN.md` and the answered questions (#388) from `repoDir` (ADR-0021 §4: an input, never written). Missing files → empty. */
export async function loadProjectMemory(repoDir: string): Promise<ProjectMemory> {
  const read = (p: string): Promise<string | undefined> => readFile(join(repoDir, p), "utf8").catch(() => undefined);
  const rulesMd = await read(MEMORY_RULES_FILE);
  const notes = (await read("CAIRN.md"))?.trim() ?? "";
  const rules = rulesMd === undefined ? [] : parseMemoryRules(rulesMd);
  const parts: string[] = [];
  if (rules.length > 0) {
    parts.push(
      `PROJECT MEMORY — rules a person accepted for this project (${MEMORY_RULES_FILE}). Follow each one where it applies to these tests:\n` +
        rules.map((r) => `- ${r.replace(/\n/g, "\n  ")}`).join("\n"),
    );
  }
  // CAIRN.md is free-form, so it goes in as written, capped like a seed spec.
  if (notes) parts.push(`PROJECT NOTES (CAIRN.md in the repo) — conventions for these tests:\n${notes.slice(0, 8000)}`);
  const questions = await loadQuestions(questionsFileIn(join(repoDir, "knowledge")));
  const answers = questions.filter((q) => q.state === "answered").length;
  if (answers) parts.push(answersSection(questions));
  return { found: rulesMd !== undefined, rules, cairnMd: notes.length > 0, ...(answers ? { answers } : {}), section: parts.join("\n\n") };
}

/** The one run-output line saying what memory was loaded. */
export function memoryProgressLine(m: ProjectMemory): string {
  const rules = m.found ? `${m.rules.length} rule(s) from ${MEMORY_RULES_FILE}` : `no ${MEMORY_RULES_FILE}`;
  return `project memory: ${rules}${m.cairnMd ? " + CAIRN.md" : ""}${m.answers ? ` + ${m.answers} answered question(s)` : ""}`;
}
