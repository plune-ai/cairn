import { RequestGuard } from "../../src/api/guard.js";
/** Open guard for runner tests that are not about the guardrails: mutations on, no waiting. */
const openGuard = (): RequestGuard => new RequestGuard({ allowMutations: true, sleep: async () => undefined });
import { describe, it, expect } from "vitest";
import { runApiScenarios } from "../../src/api/scenario-runner.js";
import type { ApiCase } from "../../src/api/cases.js";
import type { ApiScenario } from "../../src/api/scenarios.js";
import type { FetchLike, ResponseLike } from "../../src/api/runner.js";

/**
 * C1-04 / API-9 (#146): the scenario runner threads a captured response value into a downstream
 * step, aborts (and marks "skipped") the rest of a scenario when a step fails, and prefers a declared
 * `links` expression over the name-match fallback when both would apply.
 */

function fakeFetch(handler: (url: string, init: RequestInit) => ResponseLike): { fetch: FetchLike; calls: { url: string; init: RequestInit }[] } {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url, init });
    return handler(url, init);
  };
  return { fetch, calls };
}

function res(status: number, body: unknown = ""): ResponseLike {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return { status, headers: { get: () => null }, text: async () => text };
}

function step(over: Partial<ApiCase>): ApiCase {
  return {
    name: "step",
    method: "GET",
    path: "/x",
    params: { path: {}, query: {}, header: {}, cookie: {} },
    expectedStatus: "200",
    type: "Positive",
    technique: "state-transition",
    rationale: "test",
    ...over,
  } as ApiCase;
}

function scenarioOf(steps: ApiCase[]): ApiScenario {
  return { name: "test lifecycle", steps, technique: "state-transition", rationale: "test" };
}

describe("runApiScenarios — capture + thread + abort (API-9, #146)", () => {
  it("captures a response field by name and threads it into a later step's path param (fallback heuristic)", async () => {
    const create = step({ name: "create", method: "POST", path: "/items", expectedStatus: "201" });
    const read = step({ name: "read", method: "GET", path: "/items/{id}", params: { path: { id: "PLACEHOLDER" }, query: {}, header: {}, cookie: {} } });
    const { fetch, calls } = fakeFetch((url) => (url.endsWith("/items") ? res(201, { id: "42", name: "widget" }) : res(200, { id: "42" })));

    const [result] = await runApiScenarios([scenarioOf([create, read])], { baseUrl: "https://api.test", guard: openGuard(), fetch });

    expect(calls[1]!.url).toBe("https://api.test/items/42"); // captured id, not "PLACEHOLDER"
    expect(result!.passed).toBe(true);
    expect(result!.steps.map((s) => s.passed)).toEqual([true, true]);
  });

  it("prefers a declared `links` expression over the same-name-field fallback", async () => {
    const create = step({
      name: "create",
      method: "POST",
      path: "/items",
      expectedStatus: "201",
      responseLinks: { GetItem: { operationId: "getItem", parameters: { id: "$response.body#/realId" } } },
    });
    const read = step({
      name: "read",
      method: "GET",
      path: "/items/{id}",
      operationId: "getItem",
      params: { path: { id: "PLACEHOLDER" }, query: {}, header: {}, cookie: {} },
    });
    // Response has both a decoy top-level "id" and the link-targeted "realId" — the link must win.
    const { fetch, calls } = fakeFetch((url) => (url.endsWith("/items") ? res(201, { id: "decoy", realId: "99" }) : res(200, {})));

    await runApiScenarios([scenarioOf([create, read])], { baseUrl: "https://api.test", guard: openGuard(), fetch });

    expect(calls[1]!.url).toBe("https://api.test/items/99");
  });

  it("aborts the rest of the scenario when a step fails, marking later steps skipped", async () => {
    const create = step({ name: "create", method: "POST", path: "/items", expectedStatus: "201" });
    const read = step({ name: "read", method: "GET", path: "/items/{id}", params: { path: { id: "x" }, query: {}, header: {}, cookie: {} } });
    const del = step({ name: "delete", method: "DELETE", path: "/items/{id}", expectedStatus: "204", params: { path: { id: "x" }, query: {}, header: {}, cookie: {} } });
    // create fails its status assertion (500, not the declared 201) — read/delete must never fire.
    const { fetch, calls } = fakeFetch(() => res(500, { error: "boom" }));

    const [result] = await runApiScenarios([scenarioOf([create, read, del])], { baseUrl: "https://api.test", guard: openGuard(), fetch, retries: 0 });

    expect(calls).toHaveLength(1); // only the failing create step actually made a request
    expect(result!.passed).toBe(false);
    expect(result!.steps[0]!.passed).toBe(false);
    expect(result!.steps[1]!.error).toMatch(/^skipped/);
    expect(result!.steps[1]!.passed).toBe(false);
    expect(result!.steps[2]!.error).toMatch(/^skipped/);
  });

  it("a fully-passing scenario is passed=true; every step reused the normal runner (auth/redaction apply)", async () => {
    const create = step({ name: "create", method: "POST", path: "/items", expectedStatus: "201" });
    const { fetch } = fakeFetch(() => res(201, { id: "1" }));

    const [result] = await runApiScenarios([scenarioOf([create])], {
      baseUrl: "https://api.test", guard: openGuard(),
      fetch,
      auth: { headers: { Authorization: "Bearer secret" } },
    });

    expect(result!.passed).toBe(true);
    expect(result!.steps[0]!.request.headers["Authorization"]).toBe("***"); // same redaction as runApiCases
  });
});

/** A small store behind `fetch`; `saves` and `deletes` say whether it does what it answers. */
function store(over: { saves?: boolean; deletes?: boolean; gone?: number; item?: (r: Record<string, unknown>) => unknown } = {}): FetchLike {
  let row: Record<string, unknown> | undefined;
  return async (_url, init) => {
    const body = init.body ? (JSON.parse(init.body as string) as Record<string, unknown>) : {};
    if (init.method === "POST") return res(201, (row = { id: "1", ...body }));
    if (init.method === "PUT") {
      if (over.saves !== false) row = { ...row, ...body };
      return res(200, { ...row, ...body });
    }
    if (init.method === "DELETE") {
      if (over.deletes !== false) row = undefined;
      return res(204);
    }
    return row ? res(200, over.item ? over.item(row) : row) : res(over.gone ?? 404);
  };
}

describe("runApiScenarios — read after each write (#415)", () => {
  const id = { path: { id: "x" }, query: {}, header: {}, cookie: {} };
  const chain = (update: Record<string, unknown> = { name: "new" }): ApiScenario =>
    scenarioOf([
      step({ name: "create", method: "POST", path: "/items", expectedStatus: "201", body: { name: "old" } }),
      step({ name: "read", path: "/items/{id}", params: id }),
      step({ name: "update", method: "PUT", path: "/items/{id}", params: id, body: update }),
      step({ name: "read (after update)", path: "/items/{id}", params: id, readBack: "update" } as Partial<ApiCase>),
      step({ name: "delete", method: "DELETE", path: "/items/{id}", params: id, expectedStatus: "204" }),
      step({ name: "read (after delete)", path: "/items/{id}", params: id, expectedStatus: "404 or 410", readBack: "delete" } as Partial<ApiCase>),
    ]);
  const run = async (fetch: FetchLike, scenario = chain()) =>
    (await runApiScenarios([scenario], { baseUrl: "https://api.test", guard: openGuard(), fetch, retries: 0 }))[0]!;

  it.each([404, 410])("a server that saves and deletes gives no warning (gone: %i)", async (gone) => {
    const r = await run(store({ gone }));
    expect(r.passed).toBe(true);
    expect(r.steps.flatMap((s) => s.warnings ?? [])).toEqual([]);
  });

  it("an update that answers 200 and stores nothing is a warning that names the field, not a failure", async () => {
    const r = await run(store({ saves: false }));
    expect(r.passed).toBe(true);
    expect(r.steps[3]!.warnings).toEqual([expect.stringContaining('"name"')]);
    expect(JSON.stringify(r.steps[3]!.warnings)).not.toMatch(/new|old/); // the name only: a value may be private
  });

  it("a record that is still there after the delete is a warning, not a failure", async () => {
    const r = await run(store({ deletes: false }));
    expect(r.passed).toBe(true);
    expect(r.steps[5]!.warnings).toEqual([expect.stringContaining("200")]);
  });

  it("any other answer after the delete fails the chain", async () => {
    const r = await run(store({ gone: 403 }));
    expect(r.passed).toBe(false);
    expect(r.steps[5]).toMatchObject({ passed: false, response: { status: 403 } });
  });

  it("nested fields are compared by what was sent; a field the server adds is no difference", async () => {
    const sent = { a: { b: 1, c: [{ d: 1 }] }, pw: "x" };
    const more = await run(store({ item: (r) => ({ ...r, pw: undefined, a: r.a ? { b: 1, z: 9, c: [{ d: 1, id: 7 }] } : undefined }) }), chain(sent));
    expect(more.steps[3]!.warnings).toEqual([expect.stringMatching(/not in the answer.*"pw"/)]);
    const other = await run(store({ item: (r) => ({ ...r, a: r.a ? { b: 1, c: [{ d: 2 }] } : undefined }) }), chain(sent));
    expect(other.steps[3]!.warnings).toEqual([expect.stringContaining('"a.c.0.d"')]);
  });

  it("an update that sends what the record already had proves nothing, and says so", async () => {
    const r = await run(store({ saves: false }), chain({ name: "old" }));
    expect(r.steps[3]!.warnings).toEqual([expect.stringContaining("already had")]);
  });

  it("a failed read after the update fails the chain, and the delete still cleans up", async () => {
    let gets = 0;
    const inner = store();
    const r = await run(async (url, init) => (init.method === "GET" && ++gets === 2 ? res(400) : inner(url, init)));
    expect(r.passed).toBe(false);
    expect(r.steps.map((s) => s.passed)).toEqual([true, true, true, false, true, true]);
  });

  it("a chain with no GET on the item says its writes were not read back; one that sent nothing does not", async () => {
    const bare = { ...scenarioOf(chain().steps.filter((s) => s.method !== "GET")), noReadBack: true as const };
    expect((await run(store(), bare)).noReadBack).toBe(true);
    const [off] = await runApiScenarios([bare], { baseUrl: "https://api.test", guard: new RequestGuard({}), fetch: store() });
    expect(off).toMatchObject({ skipped: true });
    expect(off!.noReadBack).toBeUndefined();
  });
});
