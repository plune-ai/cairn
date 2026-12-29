import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { readInputFile } from "../fs/run-dir.js";

/**
 * #387: a permit is a person's word that one named action may change data on one host. The write guard sees a browser
 * request's method, address and frame, not the step that caused it, so the permit names the exact requests: a method and
 * a path. The same request sent by another step, tab or timer takes a use too; `uses` bounds them all together.
 */

/** Beside the memory file in the target repo: an input, never written. */
export const PERMITS_FILE = "plune/permits.json";

/** `https://shop.example.com`: no path, no user, no wildcard. Undefined for anything else. */
function bareOrigin(value: string): string | undefined {
  try {
    const u = new URL(value);
    return /^https?:$/.test(u.protocol) && u.href === `${u.origin}/` && !u.hostname.includes("*") ? u.origin : undefined;
  } catch {
    return undefined;
  }
}

/**
 * `POST /orders`, the path as a browser sends it (`new URL().pathname`). Undefined for anything that is not one exact
 * request: a host, a query, a wildcard or `{id}`, a dot segment, an encoded dot or slash (servers read those two ways).
 */
function exactRequest(value: string): string | undefined {
  const m = /^(POST|PUT|PATCH|DELETE) (\/[^\s?#*{}\\]*)$/i.exec(value.trim());
  if (!m || /%(?:2e|2f|5c)|\/\.{1,2}(?:\/|$)/i.test(m[2]!)) return undefined;
  return `${m[1]!.toUpperCase()} ${new URL(`http://localhost${m[2]}`).pathname}`;
}

const PermitSchema = z.object({
  id: z.string().trim().min(1),
  /** What the action is, in a person's words. */
  action: z.string().trim().min(1),
  /** The only origin the permit is for. */
  host: z.string().transform((value, ctx) => {
    const origin = bareOrigin(value);
    if (origin !== undefined) return origin;
    ctx.addIssue({ code: "custom", message: "must be an origin such as https://shop.example.com, with no path and no wildcard" });
    return z.NEVER;
  }),
  /** The exact requests the action sends, `POST /orders`; any other stays blocked. */
  requests: z
    .array(
      z.string().transform((value, ctx) => {
        const request = exactRequest(value);
        if (request !== undefined) return request;
        ctx.addIssue({ code: "custom", message: "must be a method that changes data and one exact path, such as POST /orders: no host, query, wildcard or dot segment" });
        return z.NEVER;
      }),
    )
    .min(1),
  /** The test data the action may type, in a person's words; empty when it types none. */
  data: z.string(),
  uses: z.number().int().min(0),
  /** With a zone (`Z` or `+02:00`): without one the hour would depend on the machine. */
  expiresAt: z.iso.datetime({ offset: true }),
});

export type Permit = z.output<typeof PermitSchema> & {
  /** Uses that earlier runs took in the run folder (`permitsForRun`); never read from the file. */
  takenBefore?: number;
};

const PermitsFileSchema = z.object({ permits: z.array(PermitSchema) }).superRefine(({ permits }, ctx) => {
  // uses are counted by id, so two permits of one id would share a count
  permits.forEach((p, i) => {
    if (permits.findIndex((x) => x.id === p.id) < i) ctx.addIssue({ code: "custom", path: ["permits", i, "id"], message: `"${p.id}" is the id of an earlier permit` });
  });
});

/** `permits[0].uses` */
const fieldPath = (path: readonly PropertyKey[]): string =>
  path.reduce<string>((out, key) => (typeof key === "number" ? `${out}[${key}]` : `${out}${out ? "." : ""}${String(key)}`), "") || "the file";

/**
 * The permits of `repoDir`, or of `file` when one is named. No file in the repo means no permits; a named file that is
 * missing, and a file that does not read, are errors.
 */
export async function loadPermits(repoDir: string, file?: string): Promise<Permit[]> {
  const name = file ?? PERMITS_FILE;
  const text =
    file !== undefined
      ? await readInputFile(file, "Permits file")
      : await readFile(join(repoDir, PERMITS_FILE), "utf8").catch((e: NodeJS.ErrnoException) => {
          if (e.code === "ENOENT") return undefined;
          throw e;
        });
  if (text === undefined) return [];
  let json: unknown;
  try {
    json = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    throw new Error(`${name} is not valid JSON.`); // the parser's own message quotes the file
  }
  const parsed = PermitsFileSchema.safeParse(json);
  if (parsed.success) return parsed.data.permits;
  throw new Error(`Invalid ${name}: ${parsed.error.issues.map((i) => `${fieldPath(i.path)}: ${i.message}`).join("; ")}`);
}

/** Why the permit does not apply to a run against `origin` at `now` (ms) with `used` uses spent; undefined when it does. */
export function permitRefusal(permit: Permit, run: { origin: string; now: number; used: number }): string | undefined {
  const origin = URL.canParse(run.origin) ? new URL(run.origin).origin : undefined;
  if (origin === undefined) return `permit ${permit.id}: the run has no address to compare with ${permit.host}`;
  if (origin !== permit.host) return `permit ${permit.id} is for ${permit.host}, not ${origin}`;
  // written so that a value that is not a number refuses
  if (!(run.now < Date.parse(permit.expiresAt))) return `permit ${permit.id} expired at ${permit.expiresAt}`;
  if (!(run.used >= 0 && run.used < permit.uses))
    return `permit ${permit.id} has no uses left (of ${permit.uses})${permit.takenBefore ? `; ${permit.takenBefore} taken by an earlier run in this run folder: a permits file pulled after that run needs a new run folder` : ""}`;
  return undefined;
}

/** A write the guard holds, as it is about to leave. */
export interface SentRequest {
  /** As sent: a browser upper-cases `post` itself, and leaves `patch` as it is. */
  method: string;
  url: string;
  headers: Record<string, string>;
  /** Its text; `""` when it has none, undefined when it has one that cannot be read. */
  body: string | undefined;
}

/**
 * Why `permit` does not cover the request: `""` when it is another request, a reason when it is the named one with
 * something in it that can make the server do another thing. Undefined when it is exactly the one named.
 *
 * This and the two functions around it are self-contained on purpose: the write guard loads their source.
 */
export function requestRefusal(permit: Permit, sent: SentRequest): string | undefined {
  if (!URL.canParse(sent.url)) return "";
  const url = new URL(sent.url);
  if (url.origin !== permit.host || !permit.requests.includes(`${sent.method} ${url.pathname}`)) return "";
  const not = `permit ${permit.id} does not cover`;
  url.hash = "";
  if (url.href !== permit.host + url.pathname) return `${not} an address with a query or a user`;
  // Another method, path, host or a body nobody can read, whatever the request line says. By kind, not by a list of known
  // names; `_` is `-` to a server that hands headers on as variables.
  const header = Object.keys(sent.headers).find((h) =>
    /^(?::authority|content-encoding)$|override|forwarded(?!-(?:for|proto)$)|^(?:x-)?(?:(?:http|original|rewrite|real|proxy|request|base|backend|upstream|envoy)-)*(?:method|path|ur[il]|host|server|prefix)$/i.test(h.replace(/_/g, "-")),
  );
  if (header !== undefined) return `${not} the header ${header}`;
  if (sent.body === undefined) return `${not} a body that cannot be read`;
  const body = sent.body.replace(/(?:%|\\u00)([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
  if (/(?<!\w)_method(?!\w)|method-?override/i.test(body)) return `${not} a body that names another method (_method)`;
  return undefined;
}

/**
 * Let one request through on a permit: undefined, and a use is taken, before it is sent. Otherwise why not (`""`: no permit
 * names it). `claim` takes the use number `used` and says false when another worker has it; the next one is tried then.
 */
export function takePermit(permits: Permit[], sent: SentRequest, now: number, claim: (permit: Permit, used: number) => boolean): string | undefined {
  let why = "";
  for (const permit of permits) {
    let no = requestRefusal(permit, sent);
    for (let used = 0; no === undefined; used += 1) {
      no = permitRefusal(permit, { origin: sent.url, now, used });
      if (no === undefined && claim(permit, used)) return undefined;
    }
    if (no) why = no;
  }
  return why;
}

/** In the run folder: one file per use taken, made with an exclusive create, so that no two workers take the same one. */
export const PERMIT_USES_DIR = "permits-used";
/** In the run folder: the uses, for the tool that brought the permits. */
export const PERMITS_USED_FILE = "permits-used.json";

export interface PermitUse {
  permit: string;
  /** ISO time, just before the request was sent. */
  at: string;
  method: string;
  /** Masked as a report shows it. */
  url: string;
  /** The run it was taken in: the name its folder had then. */
  runId?: string;
  /** Names this use and no other: made when it was taken, so a copy of the run folder gives its own uses other keys. */
  step?: string;
}

/** The uses taken in this run folder so far, oldest first. */
export async function permitUses(runDir: string): Promise<PermitUse[]> {
  const dir = join(runDir, PERMIT_USES_DIR);
  const files = await readdir(dir).catch((e: NodeJS.ErrnoException) => {
    if (e.code === "ENOENT") return [];
    throw e;
  });
  const uses = await Promise.all(
    files.map(async (file): Promise<PermitUse> => {
      try {
        return JSON.parse(await readFile(join(dir, file), "utf8")) as PermitUse;
      } catch {
        return { permit: "unknown", at: "", method: "", url: "" }; // a worker died while writing it: the use is taken all the same
      }
    }),
  );
  return uses.sort((a, b) => a.at.localeCompare(b.at));
}

export async function writePermitsUsed(runDir: string): Promise<PermitUse[]> {
  const used = await permitUses(runDir);
  await writeFile(join(runDir, PERMITS_USED_FILE), `${JSON.stringify({ used }, null, 2)}\n`, "utf8");
  return used;
}

/**
 * The permits of a run against `url`: those of its origin for the write guard, and the prompt section that names the ones
 * that apply now (absent when none does). `runDir`: a folder an earlier validation may have taken uses in.
 */
export async function permitsForRun(opts: { repoDir: string; file?: string; url: string; runDir?: string; log: (line: string) => void }): Promise<{ permits: Permit[]; section: string | undefined }> {
  const all = await loadPermits(opts.repoDir, opts.file);
  if (all.length === 0) return { permits: [], section: undefined };
  const uses = opts.runDir ? await permitUses(opts.runDir) : [];
  const origin = URL.canParse(opts.url) ? new URL(opts.url).origin : "";
  const known = all.map((permit): Permit => {
    const takenBefore = uses.filter((u) => u.permit === permit.id).length;
    return takenBefore > 0 ? { ...permit, takenBefore } : permit;
  });
  const apply = known.filter((permit) => {
    const no = permitRefusal(permit, { origin, now: Date.now(), used: permit.takenBefore ?? 0 });
    opts.log(no === undefined ? `permits — ${permit.id}: ${permit.requests.join(", ")} may be sent to ${permit.host}, ${permit.uses} use(s) in this run folder` : `permits — not used: ${no}`);
    return no === undefined;
  });
  return { permits: known.filter((p) => p.host === origin), section: apply.length > 0 ? permitsSection(apply) : undefined };
}

/** Appended to the prompts that design cases and write their code; the ACTION SAFETY rule itself stays as it is. */
export function permitsSection(permits: Permit[]): string {
  const line = (s: string): string => JSON.stringify(s.replace(/\s+/g, " ").trim());
  return `PERMITTED ACTIONS: the one exception to ACTION SAFETY (the rule that an action which changes data on a server is left to a human). A person allowed these actions, and only these:
${permits.map((p) => `- ${line(p.action)}: sends ${p.requests.join(", ")}; test data it may type: ${p.data.trim() ? line(p.data) : "none"}; may be done ${p.uses} time(s) in all.`).join("\n")}
- Such an action may be an automated step (execution "auto"): perform it through its control on the page, never with a request of the test's own, and check its visible result.
- One case at most performs each permitted action: every run of that case spends a use.
- Type only the test data named for the action and values the case itself names. When the action needs a value that is not named, leave the case to a human.
- Every other action that changes data on a server or the session stays as ACTION SAFETY says: check that its control is visible and do not perform it.`;
}
