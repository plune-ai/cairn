/**
 * C1-04 / API-9 (#146) — multi-endpoint scenario chains ("journeys" for the API modality): given the
 * {@link ApiModel}, generate ordered chains of related operations on the same resource (create → read
 * → update → read → delete → read, using whichever of those the spec actually declares), so a scenario can prove a
 * resource's identifier really flows from one response into the next request — something no
 * single-operation case (API-2/API-8) can express.
 *
 * "Related" = same resource, detected the same way REST APIs are conventionally shaped: a *collection*
 * path (`/pets`) and an *item* path templated one level deeper (`/pets/{id}`). No LLM, no new schema
 * keywords — pure structural grouping over the already-ingested model (API-1).
 *
 * A scenario step IS a normal {@link ApiCase} (from `toCase()`, API-2's exact synthesis) — nothing new
 * to learn for rendering/reporting. The only scenario-specific behaviour lives in the runner
 * (`scenario-runner.ts`): before sending a downstream step, it overwrites any of that step's params
 * whose name matches a value captured from an earlier step's response (declared `links` first, a
 * same-name field second — see `ApiCase.responseLinks`).
 *
 * #415: where the item has a GET, each write is followed by a read of the item; the runner compares it with the write.
 */
import { apiEndpointKey, toCase, type ApiCase } from "./cases.js";
import type { ApiEndpoint, ApiModel } from "./openapi.js";
import { validateAgainstSchema } from "./runner.js";

/** One step of a chain. */
export interface ApiScenarioStep extends ApiCase {
  /** #415: this step reads the item back after the write named here (see `scenario-runner.ts`). */
  readBack?: "update" | "delete";
}

export interface ApiScenario {
  /** e.g. "pets lifecycle" — derived from the resource's collection path. */
  name: string;
  /** In CRUD order (whichever of create/read/update/delete the spec actually declares). */
  steps: ApiScenarioStep[];
  /** #415: the item has no GET, so nothing reads the chain's writes back. */
  noReadBack?: true;
  technique: "state-transition"; // ISO/IEC/IEEE 29119-4: a case exercising a resource's lifecycle
  rationale: string;
}

/**
 * A path's *collection* form: the path with a trailing `{param}` segment stripped, e.g.
 * `/pets/{id}` → `/pets`. A path with no trailing template segment is already a collection path.
 */
function collectionPathOf(path: string): string {
  const segments = path.split("/");
  const last = segments[segments.length - 1];
  if (last && /^\{.+\}$/.test(last)) return segments.slice(0, -1).join("/") || "/";
  return path;
}

/** Group endpoints by their collection path — the candidate "same resource" grouping. */
function groupByResource(model: ApiModel): Map<string, ApiEndpoint[]> {
  const groups = new Map<string, ApiEndpoint[]>();
  for (const e of model.endpoints) {
    const key = collectionPathOf(e.path);
    const bucket = groups.get(key);
    if (bucket) bucket.push(e);
    else groups.set(key, [e]);
  }
  return groups;
}

const FREE_TEXT = /name|title|description|label|note|comment|text/i;
/** Fields whose value may point at another record, guard a concurrent edit, or be a secret. */
const NOT_FREE = /(?:^|[a-z_-])(?:id|uuid|key|version|rev|etag)$|pass|secret|token/i;

/**
 * #415: the update's body with one value the create did not send. Both bodies are synthesised from alike schemas, so
 * without this an update that stores nothing reads back as if it had. One field only, the one the API is likeliest to
 * take, and only when the declared schema still holds; with none the body stays and the runner says it proves nothing.
 */
function withChangedValue(step: ApiCase, schema: unknown): ApiCase {
  const body = step.body;
  if (!body || typeof body !== "object" || Array.isArray(body)) return step;
  const props = ((schema as { properties?: Record<string, { format?: string; pattern?: string; enum?: unknown; writeOnly?: boolean }> } | undefined)?.properties) ?? {};
  const candidates = Object.entries(body).flatMap(([name, value]): { name: string; value: unknown; rank: number }[] => {
    const p = props[name];
    if (NOT_FREE.test(name) || p?.format || p?.pattern || p?.enum || p?.writeOnly) return [];
    if (typeof value === "string") return value === "string" || FREE_TEXT.test(name) ? [{ name, value: `${value} updated`, rank: value === "string" ? 0 : 1 }] : [];
    if (typeof value === "number") return [{ name, value: value + 1, rank: 2 }];
    return typeof value === "boolean" ? [{ name, value: !value, rank: 3 }] : [];
  });
  for (const c of candidates.sort((a, b) => a.rank - b.rank)) {
    const changed = { ...body, [c.name]: c.value };
    try {
      if (validateAgainstSchema(changed, schema).length <= validateAgainstSchema(body, schema).length) return { ...step, body: changed };
    } catch {
      return step; // a schema ajv cannot compile: nothing says the new value is allowed
    }
  }
  return step;
}

/** #415: the item's GET again, after a write. After a delete the record must be gone, so its schema is not expected. */
function readAfter(read: ApiEndpoint, write: ApiEndpoint, kind: "update" | "delete"): ApiScenarioStep {
  const step = toCase(read);
  return {
    ...step,
    name: `${step.name} (after ${apiEndpointKey(write)})`,
    readBack: kind,
    ...(kind === "delete" ? { expectedStatus: "404 or 410", expectedSchema: undefined } : {}),
  };
}

/** Generate one lifecycle scenario per resource that has both a create op and something to chain it
 * to — a resource with only a create (nothing to read/update/delete) has no chain worth generating. */
export function generateApiScenarios(model: ApiModel): ApiScenario[] {
  const scenarios: ApiScenario[] = [];
  for (const [collectionPath, endpoints] of groupByResource(model)) {
    const itemOps = endpoints.filter((e) => e.path !== collectionPath);
    const create = endpoints.find((e) => e.path === collectionPath && e.method === "POST" && e.requestBody);
    if (!create) continue;

    const read = itemOps.find((e) => e.method === "GET");
    const update = itemOps.find((e) => e.method === "PUT" || e.method === "PATCH");
    const del = itemOps.find((e) => e.method === "DELETE");
    const downstream = [read, update, del].filter((e): e is ApiEndpoint => e !== undefined);
    if (downstream.length === 0) continue;

    const resourceName = collectionPath.replace(/^\//, "") || collectionPath;
    const steps: ApiScenarioStep[] = [toCase(create)];
    if (read) steps.push(toCase(read));
    if (update) steps.push(withChangedValue(toCase(update), update.requestBody?.schema), ...(read ? [readAfter(read, update, "update")] : []));
    if (del) steps.push(toCase(del), ...(read ? [readAfter(read, del, "delete")] : []));
    scenarios.push({
      name: `${resourceName} lifecycle`,
      steps,
      ...(read ? {} : { noReadBack: true as const }),
      technique: "state-transition",
      rationale:
        `Chains ${steps.length} related requests on ${collectionPath} (${steps.map((s) => s.name).join(" → ")}), ` +
        `threading the resource identifier captured from ${apiEndpointKey(create)}'s response into each ` +
        `downstream request (state-transition, ISO/IEC/IEEE 29119-4) — the API analogue of a multi-page journey.`,
    });
  }
  return scenarios;
}
