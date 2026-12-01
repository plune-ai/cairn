import { describe, it, expect, vi } from "vitest";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportTrace, traceIdOf } from "../../src/eval/export-trace.js";

// A `GET /api/public/v2/observations` answer in the documented shape (io as raw strings); made-up data, no secrets.
const fixture = await readFile(new URL("../fixtures/langfuse/v2-observations-root.json", import.meta.url), "utf8");
const TRACE = "0af7651916cd43dd8448eb211c80319c";
const keys = { baseUrl: "https://langfuse.example.com/", publicKey: "pk-lf-test", secretKey: "sk-lf-test" };
const ok = () => vi.fn(async () => new Response(fixture, { status: 200 })) as unknown as typeof fetch & ReturnType<typeof vi.fn>;
const tmp = () => mkdtemp(join(tmpdir(), "cairn-eval-export-"));

describe("cairn eval export (#66)", () => {
  it("takes the id from a bare id or a trace link", () => {
    expect(traceIdOf(TRACE)).toBe(TRACE);
    expect(traceIdOf(`https://langfuse.example.com/project/p1/traces/${TRACE}?peek=1`)).toBe(TRACE);
    expect(() => traceIdOf("https://langfuse.example.com/project/p1")).toThrow(/not a trace id/);
  });

  it("asks for the root observation with basic auth and appends an experiment item", async () => {
    const dir = await tmp();
    const out = join(dir, "evals", "set.json");
    const fetchFn = ok();
    const { item, total } = await exportTrace({ trace: `https://langfuse.example.com/project/p1/traces/${TRACE}`, out }, keys, fetchFn);

    const [url, init] = fetchFn.mock.calls[0] as [URL, RequestInit];
    expect(url.origin + url.pathname).toBe("https://langfuse.example.com/api/public/v2/observations");
    expect(url.searchParams.get("traceId")).toBe(TRACE);
    expect(url.searchParams.get("isRootObservation")).toBe("true");
    expect(url.searchParams.get("fields")).toBe("core,basic,io");
    expect((init.headers as Record<string, string>).Authorization).toBe(`Basic ${Buffer.from("pk-lf-test:sk-lf-test").toString("base64")}`);

    expect(total).toBe(1);
    const ds = JSON.parse(await readFile(out, "utf8"));
    expect(ds.items[0]).toEqual(item);
    expect(item).toMatchObject({
      id: "item-1",
      pageSemantics: "A login form",
      trace: { id: TRACE, name: "exploration", url: `https://langfuse.example.com/project/p1/traces/${TRACE}` },
      input: { url: "https://app.example.com/login", runId: "r1" },
      outcome: { scores: [{ name: "grounding", value: 0.9 }], validation: { greenRatio: 0.5, passed: 1, failed: 1, flaky: 0 }, pilot: { verdict: "needs-work" } },
      human: null,
      by: "",
      at: "",
    });
    expect(item.study.screenshotB64).toBe("");
    expect(item.study.elements).toHaveLength(1);
    expect(item.testCases[0].id).toBe("TC-1");
  });

  it("appends to an existing dataset and refuses the same trace twice", async () => {
    const out = join(await tmp(), "set.json");
    await writeFile(out, JSON.stringify({ items: [{ id: "item-1", study: {}, pageSemantics: "" }] }));
    const { item } = await exportTrace({ trace: TRACE, out }, keys, ok());
    expect(item.id).toBe("item-2");
    expect(item.trace.url).toBeUndefined();
    await expect(exportTrace({ trace: TRACE, out }, keys, ok())).rejects.toThrow(/already holds trace/);
    expect(JSON.parse(await readFile(out, "utf8")).items).toHaveLength(2);
  });

  it("leaves a file that is not a dataset alone", async () => {
    const out = join(await tmp(), "set.json");
    await writeFile(out, "[]");
    await expect(exportTrace({ trace: TRACE, out }, keys, ok())).rejects.toThrow(/not a dataset file/);
    expect(await readFile(out, "utf8")).toBe("[]");
  });

  it("names the status, not the keys, when Langfuse refuses; and refuses a trace that is not a run", async () => {
    const out = join(await tmp(), "set.json");
    const denied = vi.fn(async () => new Response("bad key sk-lf-test", { status: 401 })) as unknown as typeof fetch;
    const err = await exportTrace({ trace: TRACE, out }, keys, denied).catch((e: Error) => e);
    expect(String(err)).toMatch(/answered 401/);
    expect(String(err)).not.toMatch(/sk-lf|pk-lf/);

    const other = vi.fn(async () => new Response(JSON.stringify({ data: [{ id: "o", name: "chat", output: '"hi"' }], meta: {} }))) as unknown as typeof fetch;
    await expect(exportTrace({ trace: TRACE, out }, keys, other)).rejects.toThrow(/not a cairn explore or design run/);

    const none = vi.fn(async () => new Response(JSON.stringify({ data: [], meta: {} }))) as unknown as typeof fetch;
    await expect(exportTrace({ trace: TRACE, out }, keys, none)).rejects.toThrow(/has no trace/);
  });
});
