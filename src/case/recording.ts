/**
 * The recording context of a case: what the browser extension saw while a person walked the steps - the page each
 * step was on, the shared component it sat in, and the element's own stable locator. It lets the codegen build Page
 * Objects from recorded locators instead of guessing them from the step's words.
 *
 * The shape is the one Plune stores on a case (`recording`, schemaVersion 1). A file that does not match it is not
 * a failure: the case is still automated, from its text alone, and the run says why the recording was left out.
 */
import { z } from "zod";

/** The whole recording, in UTF-8 bytes: the same ceiling Plune applies. */
export const RECORDING_MAX_BYTES = 32_768;
const HIDDEN = /[\p{Cc}\p{Cf}\u2028\u2029]/u;

const text = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine((s) => !HIDDEN.test(s), "a hidden character");
const tag = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/);
const count = z.number().int().min(0);

const recordingStepSchema = z
  .object({
    action: text(400),
    expected: text(2000).optional(),
    page: z
      .object({
        route: text(300).refine((r) => r.startsWith("/") && !/[?#]/.test(r), "a path without origin, query or hash"),
        title: text(200).optional(),
        pageTag: tag.optional(),
      })
      .strict()
      .optional(),
    componentTag: tag.optional(),
    locator: z
      .object({
        testId: z.object({ attr: text(64), value: text(200) }).strict().optional(),
        role: text(40).optional(),
        name: text(120).optional(),
        label: text(120).optional(),
        placeholder: text(120).optional(),
        framePath: text(300).optional(),
        container: z
          .object({ shape: text(300), keyFrom: text(100), key: text(120), twins: count, ordinal: count })
          .strict()
          .optional(),
      })
      .strict()
      .optional(),
    value: text(200).optional(),
  })
  .strict();

export const recordingSchema = z
  .object({ schemaVersion: z.literal(1), steps: z.array(recordingStepSchema).min(1).max(20) })
  .strict()
  .refine((r) => Buffer.byteLength(JSON.stringify(r), "utf8") <= RECORDING_MAX_BYTES, `over ${RECORDING_MAX_BYTES} bytes`);

export type Recording = z.infer<typeof recordingSchema>;
type RecordingStep = Recording["steps"][number];

/** The recording read from its JSON text, or why it cannot be used. */
export function parseRecording(raw: string): { ok: true; recording: Recording } | { ok: false; reason: string } {
  if (Buffer.byteLength(raw, "utf8") > RECORDING_MAX_BYTES * 2) return { ok: false, reason: "the file is too large" };
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return { ok: false, reason: "not JSON" };
  }
  const r = recordingSchema.safeParse(json);
  if (!r.success) {
    const i = r.error.issues[0];
    return { ok: false, reason: `${i?.path.join(".") || "recording"}: ${i?.message ?? "does not match"}` };
  }
  return { ok: true, recording: r.data };
}

/** How the step's element is named, in the order the codegen should use it. */
function locatorLine(l: NonNullable<RecordingStep["locator"]>): string {
  const parts: string[] = [];
  if (l.testId) parts.push(`test id ${l.testId.attr}="${l.testId.value}"`);
  if (l.role && l.name) parts.push(`role ${l.role} named "${l.name}"`);
  else if (l.role) parts.push(`role ${l.role}`);
  if (l.label) parts.push(`label "${l.label}"`);
  if (l.placeholder) parts.push(`placeholder "${l.placeholder}"`);
  if (l.framePath) parts.push(`inside shadow host(s) ${l.framePath.replace(/ >>> $/, "")}`);
  if (l.container) parts.push(`in the repeated "${l.container.shape}" whose ${l.container.keyFrom} reads "${l.container.key}"`);
  return parts.join("; ");
}

/**
 * The codegen prompt section for a recorded case. The steps are paired with the case's steps by their index; a
 * recording longer than the case is cut to it, so no context is given to a step that is not its own.
 */
export function recordingCodegenSection(recording: Recording, caseSteps?: number): string {
  const steps = caseSteps === undefined ? recording.steps : recording.steps.slice(0, caseSteps);
  const lines = steps.map((s, i) => {
    const where = s.page ? `page ${s.page.route}${s.page.pageTag ? ` (variant ${s.page.pageTag})` : ""}` : "page unknown";
    const comp = s.componentTag ? ` · component ${s.componentTag}` : "";
    const loc = s.locator ? ` · element: ${locatorLine(s.locator)}` : "";
    const value = s.value ? ` · value "${s.value}"` : "";
    return `${i + 1}. ${s.action} — ${where}${comp}${loc}${value}`;
  });
  return [
    "RECORDED CONTEXT (from a browser recording of these steps; step N here is case step N):",
    ...lines,
    [
      "Use it to structure the code as Page Objects:",
      "- One Page Object per page route; steps on the same route share it. A page variant does not make a second class. If the target repository already has a page object for that route, import it instead of writing a new one.",
      "- Steps that share a component name go into one component class or helper used by the page objects.",
      "- Build each locator from the recorded element, in this order: test id, then role and name, then label, then placeholder; pierce the shadow hosts named. Do not invent a locator from the step text when a recorded one is given.",
      "- An element in a repeated row or card is found inside the row that carries the recorded word; make that word a method parameter.",
    ].join("\n"),
  ].join("\n");
}
