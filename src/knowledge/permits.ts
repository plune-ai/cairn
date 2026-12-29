import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { readInputFile } from "../fs/run-dir.js";

/**
 * #387: a permit is a person's word that one named action may change data on one host. This is the reader and the check
 * of whether a permit applies. Nothing acts on a permit yet: the write guard sees a browser request's method, address
 * and frame, not the step that caused it, so it cannot let through one step's writes alone, and it lets through none.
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
  /** The test data the action may type, in a person's words; empty when it types none. */
  data: z.string(),
  uses: z.number().int().min(0),
  /** With a zone (`Z` or `+02:00`): without one the hour would depend on the machine. */
  expiresAt: z.iso.datetime({ offset: true }),
});

export type Permit = z.output<typeof PermitSchema>;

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
  if (!(run.used >= 0 && run.used < permit.uses)) return `permit ${permit.id} has no uses left (of ${permit.uses})`;
  return undefined;
}
