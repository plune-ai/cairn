/**
 * `cairn eval export` (#66): one recorded run trace in Langfuse → one item of the experiment dataset file that
 * `cairn experiment --dataset` reads. The run's root observation already carries the run's input and its result
 * (study, analysis, cases, scores, validation, Pilot — see `traceOutput`), so the item is built from it alone.
 * Read through Langfuse's public API: `GET /api/public/v2/observations` with basic auth (public key : secret key).
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { PageStudy } from "../observe/index.js";
import type { TestCase } from "../design/index.js";
import type { Score } from "./scorers.js";
import type { DatasetItem } from "./experiment.js";
import { reportableTraceUrl } from "../telemetry/index.js";

/** A dataset item made from a trace: what `experiment` reads, plus where it came from, how it went, and a label slot. */
export interface TraceDatasetItem extends DatasetItem {
  trace: { id: string; name?: string; startTime?: string; url?: string };
  /** The run's input as the trace recorded it (`{ url, runId }`). */
  input: unknown;
  /** The cases the run produced. */
  testCases: TestCase[];
  outcome: {
    scores: Score[];
    validation?: { greenRatio: number; flakyCount: number; passed: number; failed: number; flaky: number };
    pilot?: unknown;
  };
  /** A person's verdict on the run: `null` until someone labels it; then `by` and `at` say who and when. */
  human: "pass" | "fail" | null;
  by: string;
  at: string;
}

export interface LangfuseKeys {
  baseUrl: string;
  publicKey: string;
  secretKey: string;
}

/** The trace id of a bare id or of a Langfuse trace link (`…/project/<p>/traces/<id>`, query and fragment ignored). */
export function traceIdOf(arg: string): string {
  const raw = arg.trim();
  const id = URL.canParse(raw) ? /\/traces\/([^/?#]+)/.exec(new URL(raw).pathname)?.[1] : raw;
  if (!id || !/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw new Error(`--trace: not a trace id or a Langfuse trace link: ${raw}`);
  return id;
}

interface RootObservation {
  id?: string;
  name?: string;
  startTime?: string;
  parentObservationId?: string | null;
  input?: unknown;
  output?: unknown;
}

/** The run's root observation. The error names the HTTP status only: neither the keys nor the response body. */
export async function fetchRootObservation(keys: LangfuseKeys, traceId: string, fetchFn: typeof fetch = fetch): Promise<RootObservation> {
  const url = new URL("api/public/v2/observations", keys.baseUrl.replace(/\/*$/, "/"));
  url.search = new URLSearchParams({ traceId, isRootObservation: "true", fields: "core,basic,io", limit: "10" }).toString();
  const auth = Buffer.from(`${keys.publicKey}:${keys.secretKey}`).toString("base64");
  const res = await fetchFn(url, { headers: { Authorization: `Basic ${auth}`, Accept: "application/json" } });
  if (!res.ok) throw new Error(`Langfuse answered ${res.status} for trace ${traceId} (check LANGFUSE_BASE_URL and the keys)`);
  const body = (await res.json()) as { data?: RootObservation[] };
  const rows = body.data ?? [];
  const root = rows.find((o) => !o.parentObservationId) ?? rows[0];
  if (!root) throw new Error(`Langfuse has no trace ${traceId} (a new trace takes a minute to become readable)`);
  return root;
}

// The v2 API returns input/output as raw strings (its `parseIoAsJson` is deprecated).
const parsed = (v: unknown): unknown => {
  if (typeof v !== "string") return v;
  try {
    return JSON.parse(v);
  } catch {
    return v;
  }
};

/** The item for one root observation; a trace that is not an `explore`/`design` run is refused, not half-written. */
export function itemFromTrace(root: RootObservation, traceId: string, itemId: string, traceUrl?: string): TraceDatasetItem {
  const out = parsed(root.output) as {
    study?: PageStudy;
    analysis?: { pageSemantics?: string };
    testCases?: TestCase[];
    scores?: Score[];
    validation?: { greenRatio: number; flakyCount: number; results?: { status: string }[] };
    pilot?: unknown;
  } | null;
  if (!out || typeof out !== "object" || typeof out.study !== "object" || !Array.isArray(out.testCases))
    throw new Error(`trace ${traceId} is not a cairn explore or design run: its output has no study and cases`);
  const count = (s: string): number => (out.validation?.results ?? []).filter((r) => r.status === s).length;
  return {
    id: itemId,
    // The trace drops the screenshot (traceOutput); without one, design reads the ARIA snapshot only.
    study: { ...out.study, screenshotB64: out.study.screenshotB64 ?? "" },
    pageSemantics: out.analysis?.pageSemantics ?? "",
    trace: { id: traceId, name: root.name, startTime: root.startTime, ...(traceUrl ? { url: traceUrl } : {}) },
    input: parsed(root.input),
    testCases: out.testCases,
    outcome: {
      scores: out.scores ?? [],
      ...(out.validation
        ? {
            validation: {
              greenRatio: out.validation.greenRatio,
              flakyCount: out.validation.flakyCount,
              passed: count("passed"),
              failed: count("failed"),
              flaky: count("flaky"),
            },
          }
        : {}),
      ...(out.pilot !== undefined ? { pilot: out.pilot } : {}),
    },
    human: null,
    by: "",
    at: "",
  };
}

/**
 * Fetch the trace and append its item to `outFile` (`{ "items": [...] }`, created when absent). A file that is not
 * such a dataset, or one that already holds this trace, is left as it was.
 */
export async function exportTrace(
  opts: { trace: string; out: string },
  keys: LangfuseKeys,
  fetchFn: typeof fetch = fetch,
): Promise<{ item: TraceDatasetItem; total: number }> {
  const traceId = traceIdOf(opts.trace);
  let ds: { items: DatasetItem[] } = { items: [] };
  let text: string | undefined;
  try {
    text = await readFile(opts.out, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  if (text !== undefined) {
    const v = JSON.parse(text) as { items?: unknown };
    if (!Array.isArray(v?.items)) throw new Error(`${opts.out} is not a dataset file: no "items" list`);
    ds = v as { items: DatasetItem[] };
  }
  if (ds.items.some((i) => (i as Partial<TraceDatasetItem>).trace?.id === traceId))
    throw new Error(`${opts.out} already holds trace ${traceId}`);

  const root = await fetchRootObservation(keys, traceId, fetchFn);
  const link = traceId === opts.trace.trim() ? undefined : reportableTraceUrl(opts.trace.trim(), [keys.publicKey, keys.secretKey]);
  const item = itemFromTrace(root, traceId, `item-${ds.items.length + 1}`, link);
  ds.items.push(item);
  await mkdir(dirname(opts.out) || ".", { recursive: true });
  await writeFile(opts.out, `${JSON.stringify(ds, null, 2)}\n`, "utf8");
  return { item, total: ds.items.length };
}
