/**
 * C1-04 / API-9 (#146) — execute a generated {@link ApiScenario} step by step, threading captured
 * response values into downstream requests.
 *
 * Each step reuses `runApiCases` (API-3) verbatim — a resolved step IS a normal `ApiCase`, so all of
 * the runner's auth/retry/redaction/schema-assertion behaviour applies unchanged. The only new
 * behaviour here: (a) before sending a step, overwrite any of its params whose name matches a value
 * captured earlier; (b) after a step succeeds, capture values for steps still to come — preferring a
 * declared `links` expression (`ApiCase.responseLinks`) over the fallback heuristic (a response-body
 * field with the same name as the needed param); (c) a failed step aborts the rest of the scenario —
 * continuing with an unresolved captured value (e.g. a missing id after a failed create) would just
 * cascade one real failure into several meaningless ones. (d) #415: a step that reads an item back after a write
 * compares it with the write. What differs is a warning: a server may normalise a value or keep a deleted record. Such a
 * step aborts nothing, since no later step takes a value from it and the chain's DELETE still has to clean up.
 */
import { runApiCases, wasNotSent, type ApiCaseResult, type RunnerOptions } from "./runner.js";
import type { ApiCase, ApiCaseParams } from "./cases.js";
import type { ApiScenario, ApiScenarioStep } from "./scenarios.js";

/** #415: said of a chain whose item has no GET. */
export const NO_READ_BACK = "the writes were not read back: the item has no GET";

export interface ApiScenarioResult {
  name: string;
  steps: ApiCaseResult[];
  passed: boolean;
  /** #196: the guardrails kept at least one step off the wire and no step actually failed — not a test failure. */
  skipped?: boolean;
  /** #415: the item has no GET, so the writes this chain sent were not read back. */
  noReadBack?: true;
}

export async function runApiScenarios(scenarios: ApiScenario[], opts: RunnerOptions): Promise<ApiScenarioResult[]> {
  const results: ApiScenarioResult[] = [];
  for (const scenario of scenarios) results.push(await runOneScenario(scenario, opts));
  return results;
}

async function runOneScenario(scenario: ApiScenario, opts: RunnerOptions): Promise<ApiScenarioResult> {
  const captured: Record<string, string> = {};
  const steps: ApiCaseResult[] = [];
  let aborted = false;
  let notSent: ApiCaseResult | undefined; // #196: the step the guardrails kept off the wire
  let update: ApiCaseResult | undefined; // #415: the write a read is compared with, and the item as last read before it
  let before: unknown;

  for (let i = 0; i < scenario.steps.length; i++) {
    const step = scenario.steps[i]!;
    if (aborted) {
      steps.push(notSent ? { ...skippedResult(step), skipped: notSent.skipped, blocked: notSent.blocked } : skippedResult(step));
      continue;
    }

    const [result] = await runApiCases([resolveParams(step, captured)], opts);
    steps.push(result!);
    if (step.readBack) {
      checkReadBack(step, result!, update, before);
      continue;
    }
    if (step.method === "GET") before = result!.response?.json;
    else update = result;
    if (!result!.passed) {
      aborted = true;
      if (wasNotSent(result!)) notSent = result; // an earlier step in the chain failed — later steps have nothing valid to run on
      continue;
    }
    captureValues(step, result!, scenario.steps.slice(i + 1), captured);
  }

  const passed = steps.every((s) => s.passed);
  // Guard-skipped steps are not failures: a scenario is "skipped" when nothing in it actually failed.
  const skipped = !passed && steps.some(wasNotSent) && steps.every((s) => s.passed || wasNotSent(s));
  return { name: scenario.name, steps, passed, ...(skipped ? { skipped } : {}), ...(scenario.noReadBack && !skipped ? { noReadBack: true as const } : {}) };
}

/** #415: put on a read after a write what it says about the write. Names fields, never their values. */
function checkReadBack(step: ApiScenarioStep, read: ApiCaseResult, update: ApiCaseResult | undefined, before: unknown): void {
  const status = read.response?.status ?? 0;
  if (step.readBack === "delete") {
    if (status < 200 || status > 299) return;
    read.passed = true;
    read.warnings = [`the record still answers ${status} after the delete (a soft delete, or nothing was deleted)`];
    return;
  }
  if (!read.passed) return;
  const sent = update?.request.body;
  const now = compareSent(sent, read.response?.json);
  const then = compareSent(sent, before);
  const list = (paths: string[]): string => paths.map((p) => JSON.stringify(p)).join(", ");
  const warnings: string[] = [];
  if (now.differ.length) warnings.push(`the update sent a value the read does not show: ${list(now.differ)}`);
  if (now.absent.length) warnings.push(`not in the answer, so not compared: ${list(now.absent)}`);
  if (!warnings.length && !now.same.length) warnings.push("the update sent no field that can be compared");
  if (!now.differ.length && now.same.length && now.same.every((p) => then.same.includes(p))) {
    warnings.push("the update sent only values the record already had, so this read does not prove it was stored");
  }
  if (warnings.length) read.warnings = warnings;
}

/**
 * The fields of a sent body, as dotted paths, by how they stand in an answer. Only what was sent is looked at. Values are
 * compared as text when their types differ only by that (a form field is always text); a file is not compared.
 */
function compareSent(sent: unknown, got: unknown): { same: string[]; differ: string[]; absent: string[] } {
  const out = { same: [] as string[], differ: [] as string[], absent: [] as string[] };
  const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Buffer.isBuffer(v);
  const walk = (s: unknown, g: unknown, path: string): void => {
    if (s === undefined || Buffer.isBuffer(s)) return;
    if (g === undefined) out.absent.push(path);
    else if (isObject(s) && isObject(g)) {
      if (Array.isArray(s) && (!Array.isArray(g) || s.length !== g.length)) out.differ.push(path);
      else for (const [k, v] of Object.entries(s)) walk(v, g[k], path ? `${path}.${k}` : k);
    } else (isObject(s) || isObject(g) || String(s) !== String(g) ? out.differ : out.same).push(path);
  };
  if (isObject(sent)) walk(sent, isObject(got) ? got : {}, "");
  return out;
}

function skippedResult(step: ApiCase): ApiCaseResult {
  return {
    name: step.name,
    method: step.method,
    url: "",
    request: { headers: {} },
    attempts: 0,
    expectedStatus: step.expectedStatus,
    statusOk: false,
    schemaOk: false,
    schemaErrors: [],
    passed: false,
    error: "skipped — an earlier step in this scenario failed",
  };
}

/** Overwrite any param whose name matches a value captured from an earlier step. */
function resolveParams(step: ApiCase, captured: Record<string, string>): ApiCase {
  if (Object.keys(captured).length === 0) return step;
  const apply = (bucket: Record<string, unknown>): Record<string, unknown> => {
    const out = { ...bucket };
    for (const k of Object.keys(out)) if (k in captured) out[k] = captured[k];
    return out;
  };
  const params: ApiCaseParams = {
    path: apply(step.params.path),
    query: apply(step.params.query),
    header: apply(step.params.header),
    cookie: apply(step.params.cookie),
  };
  return { ...step, params };
}

/** After a step succeeds, capture whatever later steps' params need — links first, name-match second. */
function captureValues(step: ApiCase, result: ApiCaseResult, laterSteps: ApiCase[], captured: Record<string, string>): void {
  const neededNames = new Set(
    laterSteps.flatMap((s) => [
      ...Object.keys(s.params.path),
      ...Object.keys(s.params.query),
      ...Object.keys(s.params.header),
      ...Object.keys(s.params.cookie),
    ]),
  );
  if (neededNames.size === 0) return;

  const body = result.response?.json;
  const bodyObj = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : undefined;

  for (const name of neededNames) {
    const viaLink = evalLinkFor(step, name, laterSteps, body);
    if (viaLink !== undefined) {
      captured[name] = viaLink;
      continue;
    }
    if (bodyObj && name in bodyObj) captured[name] = String(bodyObj[name]);
  }
}

/** A declared `links` expression targeting one of the later steps, for the given param name. */
function evalLinkFor(step: ApiCase, paramName: string, laterSteps: ApiCase[], body: unknown): string | undefined {
  if (!step.responseLinks) return undefined;
  const laterOpIds = new Set(laterSteps.map((s) => s.operationId).filter((id): id is string => !!id));
  for (const link of Object.values(step.responseLinks)) {
    if (!link.operationId || !laterOpIds.has(link.operationId)) continue;
    const expr = link.parameters[paramName];
    if (!expr) continue;
    const val = evalResponseBodyPointer(body, expr);
    if (val !== undefined) return String(val);
  }
  return undefined;
}

/**
 * ponytail: supports only the `$response.body#/<json-pointer>` runtime-expression form (OpenAPI's
 * `links` grammar also allows `$request.*`/`$url`/etc.) — the one shape that actually matters for
 * threading a created resource's id into the next request; add more forms if a real spec needs them.
 */
function evalResponseBodyPointer(body: unknown, expr: string): unknown {
  const m = /^\$response\.body#(\/.*)$/.exec(expr);
  if (!m) return undefined;
  let cur: unknown = body;
  for (const raw of m[1]!.split("/").slice(1)) {
    const key = raw.replace(/~1/g, "/").replace(/~0/g, "~");
    if (cur === null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur;
}
