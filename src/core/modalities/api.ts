/**
 * C1-04 — the `api` modality.
 *
 * API-1 (#22): register the command and ingest an OpenAPI v3 spec into the internal model.
 * API-2 (#132): from that model, generate one nominal happy-path case per operation and print them.
 * API-3 (#133): with `--base-url`, execute those cases (auth from config + api-scope knowledge),
 *   assert status + response-schema per case, and capture request/response evidence to disk.
 * API-8 (#145): with `--negative`, also generate/run one negative-schema (contract-violation) case
 *   per operation, alongside the happy-path case — same pipeline, distinct `type: "Negative"`.
 * API-9 (#146): with `--scenarios`, also generate/run multi-endpoint chains on the same resource
 *   (e.g. create → read → delete → read), threading a captured response value through each step.
 * BORROW-07 (#95): with `--adversarial`, also generate/run cases in one or more named styles —
 *   normal/curious/psycho/hacker (`src/api/adversarial.ts`) — alongside the existing cases.
 * #227: without `--spec`, look for a spec the `--base-url` server serves (`src/api/discover.ts`).
 * #228: `--spec` also takes a Postman collection or a HAR file; it is converted to OpenAPI 3.x
 *   (`src/api/collection.ts`), saved as `openapi.derived.json` in the run's directory and read from there.
 */
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { ingestOpenApi, type ApiModel } from "../../api/openapi.js";
import { discoverSpec, readSpecFromUrl } from "../../api/discover.js";
import { deriveSpec, type DerivedSpec } from "../../api/collection.js";
import { DERIVED_KEY, writeDerivedSpec } from "../../api/derived.js";
import { generateApiCases, generateNegativeCases, type ApiCase } from "../../api/cases.js";
import { generateAdversarialCases, ADVERSARIAL_STYLES, type AdversarialStyle } from "../../api/adversarial.js";
import { runApiCases, wasNotSent, type ApiCaseResult, type RunnerOptions } from "../../api/runner.js";
import {
  RequestGuard,
  BUDGET_EXIT_CODE,
  NOTHING_SENT_EXIT_CODE,
  MIN_RPS,
  parseBaseUrl,
  tooShortSecrets,
  DEFAULT_MAX_REQUESTS,
  DEFAULT_RPS,
  collectSecrets,
  maskSecrets,
  parseList,
  parsePositiveInt,
  parsePositiveNumber,
  renderGuardrails,
  type GuardrailReport,
} from "../../api/guard.js";
import { generateApiScenarios, type ApiScenario } from "../../api/scenarios.js";
import { NO_READ_BACK, runApiScenarios, type ApiScenarioResult } from "../../api/scenario-runner.js";
import { buildApiTestCaseDocs } from "../../api/testcase-docs.js";
import {
  FLOW_FIXTURE_FILE,
  flowChangesData,
  flowsFromScenarios,
  formatFlowsForPrompt,
  loadApiFlows,
  mergeApiFlows,
  renderFlowFixture,
  type ApiFlowFile,
} from "../../api/flows.js";
import { actorHeaders, loadTwoActorPlan, renderTwoActorReport, runTwoActorChecks, twoActorAnswered, twoActorFailed, type TwoActorPlan } from "../../api/two-actor.js";
import {
  computeApiCoverage,
  evaluateCoverageGate,
  renderCoverageGate,
  parseMinCoverage,
  COVERAGE_GATE_EXIT_CODE,
  type ApiCoverageReport,
  type CoverageGateResult,
} from "../../api/coverage.js";
import { loadApiCreds } from "../../knowledge/index.js";
import { defaultRunsBaseDir } from "../../fs/run-dir.js";
import { ARTIFACT_SCHEMA_VERSION, stableCaseId } from "../../artifacts/contract.js";
import { renderRunSummary, displayPath } from "../../agent/summary.js";
import { renderApiReportMd } from "../../artifacts/report.js";
import type { Modality, ModalityContext } from "../modality.js";

/** Parsed flags for `cairn api` (mirrors the command's option definitions). */
interface ApiFlags {
  spec?: string;
  /** API-3: configured base URL to run cases against. Absent → ingest + generate only (API-1/2). */
  baseUrl?: string;
  /** API-3: extra request headers `Name: Value` (repeatable); override knowledge-supplied headers. */
  header?: string[];
  /** API-3: where to write run evidence (default runs/api-<id>/). */
  out?: string;
  /** API-3: knowledge dir for api-scope auth/headers (#92). Default `knowledge`. */
  knowledgeDir?: string;
  /** API-8: also generate/run one negative-schema (contract-violation) case per operation. */
  negative?: boolean;
  /** API-9: also generate/run multi-endpoint scenario chains (e.g. create → read → delete). */
  scenarios?: boolean;
  /** BORROW-07 (#95): also generate/run adversarial-style cases. `true` (bare flag) = all four
   * styles; a comma-separated string picks specific ones. */
  adversarial?: boolean | string;
  /** #197: fail (exit 3) when the share of covered operations is below this percentage (0..100). */
  minCoverage?: string;
  /** #197: with --min-coverage, count `partial` operations as covered. */
  countPartial?: boolean;
  /** #196: allow POST/PUT/PATCH/DELETE (and the psycho/hacker styles) to run against --base-url. */
  allowMutations?: boolean;
  /** #196: comma-separated method allow-list. */
  allowedMethods?: string;
  /** #196: comma-separated path masks (`*` within a segment, `**` across). */
  allowedPaths?: string;
  /** #196: request budget for the whole run, retries included (default 300). */
  maxRequests?: string;
  /** #196: requests per second for the whole run (default 5). */
  rps?: string;
  /** #230: with --scenarios, save each chain that deletes what it creates as an API flow in this file. */
  saveFlows?: string;
  /** #230: write the Playwright fixture for the API flows in this file (no request is sent). */
  flows?: string;
  /** #233: run the two-actor IDOR / privilege-escalation check described in this file. */
  actors?: string;
}

/**
 * Parse `--adversarial` into the requested style list. A bare flag means all four; a comma-separated
 * value picks specific styles. Unrecognised names are dropped, NOT a signal to fall back to "all" —
 * a typo should generate fewer cases than intended, never silently more.
 */
function parseAdversarialFlag(flag: boolean | string | undefined): AdversarialStyle[] {
  if (!flag) return [];
  if (flag === true) return [...ADVERSARIAL_STYLES];
  return flag
    .split(",")
    .map((s) => s.trim())
    .filter((s): s is AdversarialStyle => (ADVERSARIAL_STYLES as readonly string[]).includes(s));
}

/** Parse repeated `--header "Name: Value"` flags into a header map (config auth). */
function parseHeaderFlags(flags: string[] | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const h of flags ?? []) {
    const i = h.indexOf(":");
    if (i > 0) out[h.slice(0, i).trim()] = h.slice(i + 1).trim();
  }
  return out;
}

/**
 * Render the runner's per-case verdicts — the verifiable artifact of API-3. The aggregate
 * pass/fail + coverage + evidence-path footer is API-4's `renderRunSummary` (shared with web runs).
 */
export function renderApiRun(results: ApiCaseResult[]): string[] {
  const sent = results.filter((r) => !wasNotSent(r));
  const passed = sent.filter((r) => r.passed).length;
  const notSent = results.length - sent.length;
  const lines = [
    "",
    "=== Run results (status + schema asserts) ===",
    `${passed}/${sent.length} case(s) passed${notSent ? ` · ${notSent} not sent (see Guardrails)` : ""}`,
  ];
  for (const r of results) {
    if (wasNotSent(r)) {
      lines.push(`  ⊘ ${r.name} → ${r.skipped ? `skipped: ${r.skipped}` : `blocked: ${r.blocked}`}`);
      continue;
    }
    const mark = r.passed ? "✓" : "✗";
    const got = r.error ? `error: ${r.error}` : `${r.response?.status ?? "—"} (want ${r.expectedStatus})`;
    const retries = r.attempts > 1 ? ` ·${r.attempts} attempts` : "";
    lines.push(`  ${mark} ${r.name} → ${got}${retries}`);
    if (!r.statusOk && !r.error) lines.push(`      status mismatch`);
    for (const e of r.schemaErrors) lines.push(`      schema: ${e}`);
  }
  return lines;
}

/** Is this a remote spec we hand to swagger-parser as-is, vs a local file path we resolve? */
function isUrl(spec: string): boolean {
  return /^https?:\/\//i.test(spec);
}

/** ATC id suite for this run's cases — mirrors web's `suiteFromUrl` (`agent/index.ts`). */
function suiteFromApi(model: ApiModel, source: string): string {
  const base = model.title ?? basename(source).replace(/\.[^.]+$/, "");
  return `${base.replace(/[^a-z0-9]+/gi, "-").toUpperCase()}-API`;
}

/** Drop `expectedSchema` — a raw (possibly cyclic) pointer into the dereferenced spec, not JSON-safe. */
function omitExpectedSchema(c: ApiCase): Omit<ApiCase, "expectedSchema"> {
  const rest: Partial<ApiCase> = { ...c };
  delete rest.expectedSchema;
  return rest as Omit<ApiCase, "expectedSchema">;
}

/**
 * `JSON.stringify` replacer (API-10, #150): a `format: binary` property synthesises to a real
 * `Buffer` (so the runner can send actual file bytes) — but a raw byte-array dump is noise in a
 * rendered/persisted artifact (CLI preview, `api-evidence.json`, `report.json`). `Buffer` already
 * ran through its own `toJSON()` (`{ type: "Buffer", data: [...] }`) by the time a replacer sees it,
 * which is the shape this recognises and swaps for a short marker.
 */
function jsonSafe(_key: string, value: unknown): unknown {
  if (value && typeof value === "object" && (value as { type?: unknown }).type === "Buffer" && Array.isArray((value as { data?: unknown }).data)) {
    return `<binary ${(value as { data: unknown[] }).data.length}b>`;
  }
  return value;
}

/** Print the parsed-model summary — the verifiable artifact of this slice. */
export function renderApiSummary(model: ApiModel, source: string): string[] {
  const lines = [
    `=== API spec: ${model.title ?? "(untitled)"}${model.version ? ` v${model.version}` : ""} (OpenAPI ${model.openapiVersion}) ===`,
    `Source: ${source}`,
    `${model.endpoints.length} endpoint(s) across ${model.tags.length} tag(s)` +
      (model.securitySchemes.length ? ` · ${model.securitySchemes.length} security scheme(s)` : ""),
  ];
  if (model.tags.length) lines.push(`Tags: ${model.tags.join(", ")}`);
  for (const e of model.endpoints) {
    const op = e.operationId ? ` (${e.operationId})` : "";
    const tag = e.tags.length ? ` [${e.tags.join(", ")}]` : "";
    lines.push(`  ${e.method.padEnd(6)} ${e.path}${op}${tag}`);
  }
  return lines;
}

/** Render the generated cases — the verifiable artifact of API-2 (+ API-8 negative cases, if requested). */
export function renderApiCases(cases: ApiCase[]): string[] {
  const negative = cases.filter((c) => c.type === "Negative").length;
  // "normal"-tagged cases ARE the baseline happy path (tagged in place, not additional) — only
  // curious/psycho/hacker are genuinely extra cases worth calling out in the summary count.
  const adversarial = cases.filter((c) => c.adversarialStyle && c.adversarialStyle !== "normal").length;
  const lines = [
    "",
    "=== Baseline cases (happy-path · 1 per operation) ===",
    `${cases.length} case(s) generated${negative ? ` (${negative} negative-schema)` : ""}${adversarial ? ` (${adversarial} adversarial)` : ""}`,
  ];
  for (const c of cases) {
    const style = c.adversarialStyle ? `[${c.adversarialStyle}${c.wstgId ? ` ${c.wstgId}` : ""}] ` : "";
    lines.push(`  ▸ ${c.name} ${style}[${c.type}] → ${c.expectedStatus}`);
    lines.push(`      [${c.technique}] ${c.rationale}`);
    const sent: Record<string, unknown> = {};
    for (const [where, vals] of Object.entries(c.params)) {
      if (Object.keys(vals as object).length) sent[where] = vals;
    }
    if (c.body !== undefined) sent.body = c.body;
    if (Object.keys(sent).length) lines.push(`      ${JSON.stringify(sent, jsonSafe)}`);
  }
  lines.push("");
  return lines;
}

/** Render the generated scenario chains (API-9, #146) — a cases-only preview when there's no run yet. */
export function renderApiScenarios(scenarios: ApiScenario[]): string[] {
  if (scenarios.length === 0) return [];
  const lines = ["", `=== Scenarios (${scenarios.length} chain(s) generated) ===`];
  for (const s of scenarios) {
    lines.push(`  ▸ ${s.name} (${s.steps.map((c) => c.name).join(" → ")})`);
    lines.push(`      [${s.technique}] ${s.rationale}`);
  }
  lines.push("");
  return lines;
}

/** Render scenario run results — per-scenario pass/fail + per-step breakdown (API-9 DoD). */
export function renderApiScenarioRun(results: ApiScenarioResult[]): string[] {
  if (results.length === 0) return [];
  const skipped = results.filter((r) => r.skipped).length;
  const ran = results.filter((r) => !r.skipped);
  const passed = ran.filter((r) => r.passed).length;
  const lines = ["", "=== Scenario results ===", `${passed}/${ran.length} scenario(s) passed${skipped ? ` · ${skipped} not run (see Guardrails)` : ""}`];
  for (const r of results) {
    lines.push(`  ${r.skipped ? "⊘" : r.passed ? "✓" : "✗"} ${r.name}`);
    for (const step of r.steps) {
      const mark = step.passed ? "✓" : wasNotSent(step) || step.error?.startsWith("skipped") ? "⊘" : "✗";
      const got = step.skipped ? `skipped: ${step.skipped}` : step.blocked ? `blocked: ${step.blocked}` : step.error ? `${step.error}` : `${step.response?.status ?? "—"} (want ${step.expectedStatus})`;
      lines.push(`      ${mark} ${step.name} → ${got}`);
      for (const w of step.warnings ?? []) lines.push(`        ⚠ ${w}`);
    }
    if (r.noReadBack) lines.push(`      ⚠ ${NO_READ_BACK}`);
  }
  return lines;
}

/**
 * Render the spec-vs-tested coverage report (API-6, #136, `playswag`-style) — a summary line plus
 * gaps only (uncovered/partial); fully-covered operations need no per-row listing.
 */
export function renderApiCoverage(coverage: ApiCoverageReport): string[] {
  const lines = [
    "",
    `=== Coverage (${coverage.coveredCount}/${coverage.endpointCount} endpoint(s) — ${Math.round(coverage.ratio * 100)}%) ===`,
  ];
  if (coverage.partialCount) lines.push(`  ${coverage.partialCount} partially covered`);
  if (coverage.uncoveredCount) lines.push(`  ${coverage.uncoveredCount} uncovered`);
  for (const e of coverage.endpoints) {
    if (e.status === "covered") continue;
    const mark = e.status === "partial" ? "⚠" : "✗";
    const op = e.operationId ? ` (${e.operationId})` : "";
    const dep = e.deprecated ? " [deprecated]" : "";
    const tested = e.testedStatuses.length ? e.testedStatuses.join(", ") : "—";
    const missing = e.declaredStatuses.filter((s) => !e.testedStatuses.includes(s)).join(", ");
    lines.push(
      `  ${mark} ${e.status.padEnd(9)} ${e.method.padEnd(6)} ${e.path}${op}${dep} — tested: ${tested}${missing ? ` · missing: ${missing}` : ""}`,
    );
  }
  return lines;
}

/**
 * #230: save the chains that delete what they create as API flows, merged into `file` (flows already there are
 * kept; one with the same name is replaced). Writes the file only; nothing is sent.
 */
async function saveFlows(file: string, scenarios: ApiScenario[], ctx: ModalityContext): Promise<void> {
  const path = resolve(file);
  const { flows, notSaved } = flowsFromScenarios(scenarios);
  let existing: ApiFlowFile = { version: 1, flows: [] };
  try {
    existing = await loadApiFlows(path);
  } catch (e) {
    if ((e as Error).message.startsWith("Cannot read")) existing = { version: 1, flows: [] }; // a new file
    else throw e; // never overwrite a file that is there but is not a valid flow file
  }
  const merged = mergeApiFlows(existing, flows);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(merged, null, 2)}\n`, "utf8");
  ctx.out(`✓ Saved ${flows.length} API flow(s) to ${path}${flows.length ? `: ${flows.map((f) => f.name).join(", ")}` : ""}\n`);
  for (const n of notSaved) ctx.out(`  ⊘ ${n.name} not saved — ${n.reason}\n`);
}

/**
 * #230: `cairn api --flows <file>` — write the Playwright fixture for the flows in `file` into `--out` (default
 * runs/api-<id>/). No request is sent. A flow that changes data may run only against the `--base-url` origin, and
 * only with `--allow-mutations`; otherwise its tests are skipped until CAIRN_ALLOW_MUTATIONS names the address.
 */
async function writeFlowFixture(opts: ApiFlags, ctx: ModalityContext): Promise<void> {
  if (opts.spec !== undefined || opts.scenarios || opts.saveFlows !== undefined) {
    throw new Error("--flows writes the fixture from a saved flow file: run it without --spec, --scenarios and --save-flows.");
  }
  const base = opts.baseUrl === undefined ? undefined : parseBaseUrl(opts.baseUrl);
  const source = resolve(opts.flows!);
  let file: ApiFlowFile;
  try {
    file = await loadApiFlows(source);
  } catch (e) {
    ctx.err(`✗ ${(e as Error).message}\n`);
    process.exitCode = 1;
    return;
  }
  if (opts.allowMutations && !base) ctx.err("⚠ --allow-mutations has no effect with --flows without --base-url: it allows that address only.\n");
  const allowFor = opts.allowMutations && base ? base.baseUrl : undefined;
  const outDir = opts.out ? resolve(opts.out) : join(defaultRunsBaseDir(), `api-${randomUUID()}`);
  await mkdir(outDir, { recursive: true });
  const target = join(outDir, FLOW_FIXTURE_FILE);
  await writeFile(target, renderFlowFixture(file, { baseUrl: base?.baseUrl, allowMutationsFor: allowFor, source: basename(source) }), "utf8");

  ctx.out(`=== API flows (${file.flows.length}) from ${source} ===\n${formatFlowsForPrompt(file)}\n`);
  const changing = file.flows.filter(flowChangesData).map((f) => f.name);
  if (changing.length && allowFor) ctx.out(`Flows that change data may run against ${new URL(allowFor).origin} (--allow-mutations).\n`);
  else if (changing.length) {
    ctx.out(
      `⚠ ${changing.join(", ")} change data: their tests are skipped until an address is allowed ` +
        "(--base-url <url> --allow-mutations here, or CAIRN_ALLOW_MUTATIONS=<origin> when the tests run).\n",
    );
  }
  ctx.out(`✓ Fixture → ${target}\n  Use it in a spec: import { test, expect } from './${FLOW_FIXTURE_FILE.replace(/\.ts$/, "")}';\n`);
}

/**
 * #233: `cairn api --base-url <url> --actors <file> --allow-mutations` — the two-actor check (`src/api/two-actor.ts`).
 * Every request goes through the same {@link RequestGuard} as the rest of `cairn api`: without `--allow-mutations`
 * nothing is sent, and `--allowed-methods` / `--allowed-paths` / `--max-requests` / `--rps` hold as for any case.
 */
async function runActorsCheck(opts: ApiFlags, ctx: ModalityContext): Promise<void> {
  if (opts.spec !== undefined || opts.scenarios || opts.saveFlows !== undefined || opts.flows !== undefined || opts.adversarial || opts.negative) {
    throw new Error("--actors runs the two-actor check from its own file: run it without --spec, --scenarios, --save-flows, --flows, --negative and --adversarial.");
  }
  if (opts.baseUrl === undefined) throw new Error("--actors needs --base-url <url>: the staging address the check may create data on.");
  const maxRequests = opts.maxRequests === undefined ? DEFAULT_MAX_REQUESTS : parsePositiveInt("--max-requests", opts.maxRequests);
  const rps = opts.rps === undefined ? DEFAULT_RPS : parsePositiveNumber("--rps", opts.rps, MIN_RPS);
  const allowedMethods = opts.allowedMethods === undefined ? undefined : parseList(opts.allowedMethods);
  const allowedPaths = opts.allowedPaths === undefined ? undefined : parseList(opts.allowedPaths);
  if (allowedMethods && allowedMethods.length === 0) throw new Error("--allowed-methods needs at least one method (e.g. GET,HEAD).");
  if (allowedPaths && allowedPaths.length === 0) throw new Error("--allowed-paths needs at least one path mask (e.g. /pets/*).");
  const base = parseBaseUrl(opts.baseUrl);
  const secrets: string[] = [...base.secrets];
  const out = (s: string): void => ctx.out(maskSecrets(s, secrets));
  const err = (s: string): void => ctx.err(maskSecrets(s, secrets));
  const guard = new RequestGuard({ allowMutations: opts.allowMutations, allowedMethods, allowedPaths, maxRequests, rps });

  let plan: TwoActorPlan;
  let owner: Record<string, string>;
  let other: Record<string, string>;
  try {
    plan = await loadTwoActorPlan(resolve(opts.actors!));
    owner = await actorHeaders(plan.file.actors.owner, plan, base.baseUrl);
    other = await actorHeaders(plan.file.actors.other, plan, base.baseUrl);
  } catch (e) {
    err(`✗ ${(e as Error).message}\n`);
    process.exitCode = 1;
    return;
  }
  for (const h of [owner, other]) {
    if (base.basicAuth && !Object.keys(h).some((k) => k.toLowerCase() === "authorization")) h["Authorization"] = base.basicAuth;
    secrets.push(...collectSecrets(h));
  }
  if (!opts.allowMutations) {
    err("⚠ The two-actor check creates data with the owner's flow: it needs --allow-mutations, for a staging address only. Nothing is sent.\n");
  }
  err(`▸ Two-actor check: ${plan.file.checks.length} check(s) against ${base.baseUrl}…\n`);
  const report = await runTwoActorChecks(plan, { baseUrl: base.baseUrl, guard, owner, other, role: plan.file.actors.other.role });
  const guardrails = guard.report();

  const outDir = opts.out ? resolve(opts.out) : join(defaultRunsBaseDir(), `api-${randomUUID()}`);
  await mkdir(outDir, { recursive: true });
  const reportPath = join(outDir, "two-actor.json");
  await writeFile(reportPath, maskSecrets(JSON.stringify({ schemaVersion: ARTIFACT_SCHEMA_VERSION, mode: "api-two-actor", ...report, guardrails }, null, 2), secrets), "utf8");

  for (const line of renderTwoActorReport(report)) out(`${line}\n`);
  for (const line of renderGuardrails(guardrails)) out(`${line}\n`);
  out(`  Report: ${displayPath(reportPath)}\n`);
  // Same exit codes and order as the rest of `cairn api`: 1 a finding (or a check that could not finish) > 4 a check the
  // budget could not cover > 5 no probe answered, whatever the owner's own requests got.
  if (twoActorFailed(report)) process.exitCode = 1;
  else if (guardrails.budgetExhausted) process.exitCode = BUDGET_EXIT_CODE;
  else if (!twoActorAnswered(report)) {
    err("✗ No probe got an answer from the other actor (see the checks and Guardrails above), so nothing was tested.\n");
    process.exitCode = NOTHING_SENT_EXIT_CODE;
  }
}

export const apiModality: Modality = {
  name: "api",
  gated: false,
  summary: "Generate API / contract tests from an OpenAPI spec",
  async run(rawCtx: ModalityContext): Promise<void> {
    const opts = rawCtx.flags as ApiFlags;
    // #230: --flows is its own mode — it writes the fixture and sends nothing.
    // #233: --actors is its own mode — the two-actor check, through the same guardrails.
    if (opts.actors !== undefined) return runActorsCheck(opts, rawCtx);
    if (opts.flows !== undefined) return writeFlowFixture(opts, rawCtx);
    if (opts.saveFlows !== undefined && !opts.scenarios) {
      throw new Error("--save-flows saves the chains --scenarios makes: add --scenarios.");
    }
    // #196: every line the run prints passes through the secret scrubber (the list is filled once the headers are known).
    const secrets: string[] = [];
    const ctx: ModalityContext = {
      ...rawCtx,
      out: (s) => rawCtx.out(maskSecrets(s, secrets)),
      err: (s) => rawCtx.err(maskSecrets(s, secrets)),
    };
    // Validate the guardrail flags before any work: a typo must not silently fall back to a default.
    const maxRequests = opts.maxRequests === undefined ? DEFAULT_MAX_REQUESTS : parsePositiveInt("--max-requests", opts.maxRequests);
    const rps = opts.rps === undefined ? DEFAULT_RPS : parsePositiveNumber("--rps", opts.rps, MIN_RPS);
    const allowedMethods = opts.allowedMethods === undefined ? undefined : parseList(opts.allowedMethods);
    const allowedPaths = opts.allowedPaths === undefined ? undefined : parseList(opts.allowedPaths);
    if (allowedMethods && allowedMethods.length === 0) throw new Error("--allowed-methods needs at least one method (e.g. GET,HEAD).");
    // --base-url must be an absolute http(s) URL; credentials in it are moved to a Basic header and masked.
    const base = opts.baseUrl === undefined ? undefined : parseBaseUrl(opts.baseUrl);
    if (base) secrets.push(...base.secrets);
    if (allowedPaths && allowedPaths.length === 0) throw new Error("--allowed-paths needs at least one path mask (e.g. /pets/*).");
    const spec = opts.spec;
    if (!spec && !base) {
      throw new Error(
        "`cairn api` needs --spec <path|url> (an OpenAPI 3.x JSON/YAML spec) or --base-url <url> (to look for a spec the server serves).",
      );
    }
    // Validate before any work: a bad threshold must not look like a passing run.
    const minCoverage = opts.minCoverage === undefined ? undefined : parseMinCoverage(opts.minCoverage);
    if (opts.countPartial && minCoverage === undefined) {
      ctx.err("⚠ --count-partial has no effect without --min-coverage.\n");
    }
    const evalGate = (coverage: ApiCoverageReport): CoverageGateResult | undefined =>
      minCoverage === undefined ? undefined : evaluateCoverageGate(coverage, minCoverage, Boolean(opts.countPartial));
    const emitGate = (gate: CoverageGateResult | undefined): void => {
      if (!gate) return;
      for (const line of renderCoverageGate(gate)) ctx.out(`${line}\n`);
      // A failed test (exit 1) is reported first; the gate only sets its own code when nothing else did.
      if (!gate.passed && !process.exitCode) process.exitCode = COVERAGE_GATE_EXIT_CODE;
    };
    // Auth/headers: api-scope knowledge (#92) as the base, config --header flags on top (config wins).
    // Built before the spec is read: a spec looked up on the base URL (#227) may sit behind the same sign-in.
    const headers: Record<string, string> = {};
    if (!base) {
      // #234: --header also reaches a spec read from a URL when there is no --base-url
      Object.assign(headers, parseHeaderFlags(opts.header));
      secrets.push(...collectSecrets(headers));
    }
    if (base) {
      const knowledgeDir = resolve(opts.knowledgeDir ?? "knowledge");
      Object.assign(headers, await loadApiCreds(knowledgeDir, { scope: "api", endpoint: base.baseUrl }), parseHeaderFlags(opts.header));
      if (base.basicAuth && !Object.keys(headers).some((h) => h.toLowerCase() === "authorization")) {
        headers["Authorization"] = base.basicAuth;
      }
      const weak = tooShortSecrets(headers);
      if (weak.length) {
        ctx.err(`⚠ The secret in ${weak.join(", ")} is shorter than 4 characters and will NOT be masked in the output.\n`);
      }
      secrets.push(...collectSecrets(headers));
    }
    // One guard for the whole run: the spec lookup's tries and the cases share its budget and rate limit.
    const guard = new RequestGuard({ allowMutations: opts.allowMutations, allowedMethods, allowedPaths, maxRequests, rps });

    const outDir = opts.out ? resolve(opts.out) : join(defaultRunsBaseDir(), `api-${randomUUID()}`);
    let source: string;
    let model: ApiModel;
    let specLookup: GuardrailReport["specLookup"]; // #227: what the lookup on the server did, for the guardrails report
    if (spec) {
      source = isUrl(spec) ? spec : resolve(spec);
      let ingestFrom = source;
      // #228: a local Postman collection or HAR becomes an OpenAPI spec in the run's directory, read from there.
      const text = isUrl(spec) ? undefined : await readFile(source, "utf8").catch(() => undefined);
      let derived: DerivedSpec | undefined;
      try {
        derived = text === undefined ? undefined : deriveSpec(text, secrets);
      } catch (e) {
        ctx.err(`✗ Could not read ${source}: ${(e as Error).message}\n`);
        process.exitCode = 1;
        return;
      }
      if (derived) {
        ctx.err(`▸ ${derived.format === "har" ? "HAR file" : "Postman collection"} detected: converting it to OpenAPI 3.x…\n`);
        for (const note of derived.notes) ctx.err(`  ${note}\n`);
        secrets.push(...derived.secrets);
        ingestFrom = await writeDerivedSpec(outDir, derived.doc, secrets);
        ctx.out(`✓ Derived OpenAPI spec saved to ${ingestFrom} — operations and schemas inferred from examples (${DERIVED_KEY})\n`);
      }
      ctx.err(`▸ Ingesting OpenAPI spec from ${ingestFrom}…\n`);
      try {
        if (isUrl(spec)) {
          // #234: read the text like the lookup does (GET, no redirect, deadline, run headers, shared guard), so a
          // local or private address works and a refusal says what happened. The parser gets the text, not the address.
          const unreadable = (why: string): Error => new Error(`Could not read OpenAPI spec "${source}": ${why}`);
          if (!guard.allowsMethod("GET")) throw unreadable("--allowed-methods does not include GET, the only method the read sends.");
          if (!(await guard.acquire())) throw unreadable(`the request budget ran out (--max-requests ${guard.maxRequests}).`);
          // The run's credentials (api-scope knowledge, Basic auth from --base-url, --header) belong to the target:
          // they go with the read only when the spec sits on the --base-url origin, or when there is no --base-url.
          const specOrigin = new URL(source).origin;
          const credsGo = !base || new URL(base.baseUrl).origin === specOrigin;
          const specHeaders = credsGo ? headers : {};
          const withheld = credsGo
            ? ""
            : ` The run's credentials are not sent to ${specOrigin}, because it is not the --base-url origin; download the spec and pass it as a file.`;
          const got = await readSpecFromUrl(source, specHeaders);
          if (!got.ok) throw unreadable(`${got.message}${withheld}`);
          // A $ref on the spec's origin is read the same way (one more request of the budget); any other is refused.
          const readRef = async (url: string): Promise<string> => {
            if (!(await guard.acquire())) throw new Error(`the request budget ran out (--max-requests ${guard.maxRequests}) reading ${url}.`);
            const ref = await readSpecFromUrl(url, specHeaders);
            if (!ref.ok) throw new Error(`could not read $ref ${url}: ${ref.message}`);
            return ref.text;
          };
          model = await ingestOpenApi(source, got.text, { readRef });
        } else {
          model = await ingestOpenApi(ingestFrom);
        }
      } catch (e) {
        // Clean, non-crashing failure (acceptance): clear message, exit non-zero.
        ctx.err(`✗ ${(e as Error).message}\n`);
        process.exitCode = 1;
        return;
      }
    } else {
      // #227: no --spec — try the addresses frameworks serve their spec at, then go on as if that spec had been given.
      const baseUrl = base!.baseUrl; // no --spec means --base-url was given (checked above)
      ctx.err(`▸ No --spec given: looking for an OpenAPI spec served at ${baseUrl}…\n`);
      const found = await discoverSpec({ baseUrl, headers, guard });
      if (!found.found) {
        const lines = [`✗ No OpenAPI 3.x spec found at ${baseUrl}.`];
        if (found.tried.length) lines.push("  Tried (GET):", ...found.tried.map((t) => `    ${t.url} — ${t.outcome}`));
        if (found.skipped.length) lines.push("  Skipped (not requested):", ...found.skipped.map((t) => `    ${t.url} — ${t.outcome}`));
        if (found.stopped) lines.push(`  Stopped: ${found.stopped}.`);
        lines.push("  Give the spec instead: --spec <path|url> (an OpenAPI 3.x JSON/YAML file or URL).");
        ctx.err(`${lines.join("\n")}\n`);
        // A budget spent on the lookup is the same outcome as one spent on the cases.
        process.exitCode = guard.budgetExhausted ? BUDGET_EXIT_CODE : 1;
        return;
      }
      source = found.url;
      model = found.model;
      specLookup = { requests: found.tried.length + 1, foundAt: found.url, tried: found.tried, skipped: found.skipped };
      ctx.out(`✓ OpenAPI spec found at ${source}\n`);
    }
    for (const line of renderApiSummary(model, source)) ctx.out(`${line}\n`);
    // BORROW-07 (#95): "normal" style is the always-generated happy path itself — tag in place rather
    // than re-emitting duplicate cases when both are on (e.g. bare `--adversarial`).
    const adversarialStyles = parseAdversarialFlag(opts.adversarial);
    const baseCases = generateApiCases(model);
    const taggedBaseCases = adversarialStyles.includes("normal")
      ? baseCases.map((c): ApiCase => ({ ...c, adversarialStyle: "normal" }))
      : baseCases;
    const cases = [
      ...taggedBaseCases,
      ...(opts.negative ? generateNegativeCases(model) : []),
      ...generateAdversarialCases(model, adversarialStyles),
    ].map(
      (c): ApiCase => ({
        ...c,
        // One stamp covering every generator, rather than one per generator — a new case kind cannot
        // forget to carry an identity. Keyed on what distinguishes cases OF THE SAME operation from
        // each other (kind, technique, adversarial style), not on the synthesised request values,
        // which can differ between runs without the case being a different case.
        stableId: stableCaseId([c.method, c.path, c.name, c.type, c.technique, c.adversarialStyle]),
      }),
    );
    for (const line of renderApiCases(cases)) ctx.out(`${line}\n`);
    const scenarios = opts.scenarios ? generateApiScenarios(model) : [];
    for (const line of renderApiScenarios(scenarios)) ctx.out(`${line}\n`);
    if (opts.saveFlows !== undefined) await saveFlows(opts.saveFlows, scenarios, ctx);

    // API-3: without --base-url we stop at the generated cases (API-1/2 behaviour, unchanged).
    if (!base) {
      // API-6 (#136): coverage is meaningful even without a run — it's spec-vs-generated-cases.
      const casesOnly = computeApiCoverage(model, cases);
      for (const line of renderApiCoverage(casesOnly)) ctx.out(`${line}\n`);
      emitGate(evalGate(casesOnly));
      ctx.out("Note: cases only. Pass --base-url <url> to execute them and assert responses (API-3).\n");
      return;
    }

    const adversarialNeedsMutations = adversarialStyles.some((s) => s === "psycho" || s === "hacker");
    if (adversarialNeedsMutations && !opts.allowMutations) {
      ctx.err("⚠ The psycho/hacker styles need --allow-mutations; their cases are listed but will not be sent.\n");
    }
    const runnerOpts: RunnerOptions = { baseUrl: base.baseUrl, auth: { headers }, guard, secrets };
    ctx.err(`▸ Running ${cases.length} case(s) against ${base.baseUrl}…\n`);
    const results = await runApiCases(cases, runnerOpts);
    // API-6 (#136): spec-vs-tested coverage, overlaid with this run's pass/fail per operation.
    const coverage = computeApiCoverage(model, cases, results);
    const coverageGate = evalGate(coverage); // evaluated before the report files so they carry the verdict

    // API-9 (#146): scenario chains run after the per-operation cases — independent of them.
    const scenarioResults = scenarios.length ? await runApiScenarios(scenarios, runnerOpts) : [];

    await mkdir(outDir, { recursive: true });
    const evidencePath = join(outDir, "api-evidence.json");
    // #196: nothing reaches disk with a secret in it, whatever field it ended up in.
    const write = (path: string, text: string): Promise<void> => writeFile(path, maskSecrets(text, secrets), "utf8");
    await write(evidencePath, JSON.stringify(results, jsonSafe, 2));

    // API-4 (#134): report.json/report.md in the same shape/location the run summary and the TUI's
    // past-run browser already read for web runs — no parallel reporting layer.
    const sent = results.filter((r) => !wasNotSent(r));
    const passed = sent.filter((r) => r.passed).length;
    const guardrails: GuardrailReport = specLookup ? { ...guard.report(), specLookup } : guard.report();
    const runId = basename(outDir);
    await write(
      join(outDir, "report.json"),
      JSON.stringify(
        {
          schemaVersion: ARTIFACT_SCHEMA_VERSION,
          runId,
          url: base.baseUrl,
          mode: "api",
          api: { passed, total: sent.length, endpointCount: model.endpoints.length },
          // #196: what the guardrails did — executed / skipped by reason / blocked, budget used.
          guardrails,
          // API-5 (#135): methodology-tagged cases (technique + rationale) — the Plune-record payload.
          // `expectedSchema` is dropped: it's a raw pointer into the (possibly cyclic, e.g. `Pet.friends:
          // Pet[]`) dereferenced spec schema, not serialisable — the case's own contract is enough here.
          cases: cases.map((c) => omitExpectedSchema(c)),
          // API-6 (#136): spec-vs-tested coverage (playswag-style) — which operations/statuses are gaps.
          coverage,
          ...(coverageGate ? { coverageGate } : {}),
          // API-9 (#146): per-scenario pass/fail alongside the per-operation results — opt-in, so the
          // key is only present when --scenarios generated something to report.
          ...(scenarioResults.length ? { scenarios: scenarioResults } : {}),
        },
        jsonSafe,
        2,
      ),
    );
    await write(
      join(outDir, "report.md"),
      renderApiReportMd({
        runId,
        baseUrl: base.baseUrl,
        source,
        results,
        endpointCount: model.endpoints.length,
        evidencePath,
        coverage,
        coverageGate,
        scenarios: scenarioResults,
        guardrails,
      }),
    );

    // API-5 (#135): emit the same ATC artifact boundary web runs write (`testcases/<id>.md`) so Plune
    // ingests API cases identically — each doc carries the technique/rationale tag and a
    // provenance-checked status (only "Passed" when a matching, positively-asserted result exists).
    const suite = suiteFromApi(model, source);
    const caseDocs = buildApiTestCaseDocs(cases, results, suite);
    const testCasesDir = join(outDir, "testcases");
    await mkdir(testCasesDir, { recursive: true });
    for (const d of caseDocs.docs) await write(join(testCasesDir, `${d.id}.md`), d.md);

    for (const line of renderApiRun(results)) ctx.out(`${line}\n`);
    for (const line of renderApiScenarioRun(scenarioResults)) ctx.out(`${line}\n`);
    for (const line of renderApiCoverage(coverage)) ctx.out(`${line}\n`);
    for (const line of renderGuardrails(guardrails)) ctx.out(`${line}\n`);
    for (const line of renderRunSummary({
      runDir: outDir,
      api: { passed, total: sent.length, endpointCount: model.endpoints.length, evidencePath },
    })) {
      ctx.out(`${line}\n`);
    }
    ctx.out(`  Cases (ATC .md): ${displayPath(testCasesDir)}/\n`);
    // Any failed assertion (per-operation case or scenario step) → non-zero exit.
    if (sent.some((r) => !r.passed) || scenarioResults.some((r) => !r.passed && !r.skipped)) process.exitCode = 1;
    // Exit-code order when several things went wrong: 1 (failed test) > 3 (coverage gate) > 4 (budget) > 5 (nothing sent).
    emitGate(coverageGate);
    // #196: a spent request budget is its own outcome (cases were left unsent); a failed test keeps code 1.
    if (guardrails.budgetExhausted && !process.exitCode) process.exitCode = BUDGET_EXIT_CODE;
    // #196: guardrails that kept EVERY case off the wire leave nothing tested - never a green run.
    const notSent = Object.values(guardrails.skipped).reduce((a, b) => a + (b ?? 0), 0) + guardrails.blocked.length;
    if (guardrails.executed === 0 && notSent > 0) {
      ctx.err(
        `✗ No request was sent: all ${notSent} case(s) were skipped or blocked by the guardrails (see Guardrails above), so nothing was tested.
`,
      );
      if (!process.exitCode) process.exitCode = NOTHING_SENT_EXIT_CODE;
    }
  },
};
