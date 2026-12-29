/**
 * #388: the questions a run could not answer from the app, and what a person answered, in one local file beside the
 * project's knowledge. A question is written once, whatever the number of runs that meet it; a run started with `--ask`
 * on an interactive terminal asks the open ones; the answers go into later runs' prompts. Files only: nothing is sent.
 */
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { stdin, stdout } from "node:process";
import { z } from "zod";
import { secretShaped } from "../browser/click-effect.js";
import { SECRET_WORD, redact, secretValues } from "../decider/redact.js";

/** In the knowledge folder. JSON, not Markdown: every `*.md` there goes into the prompt as it is, open questions too. */
export const QUESTIONS_FILE = "questions.json";
export const questionsFileIn = (knowledgeDir: string): string => join(knowledgeDir, QUESTIONS_FILE);

/** What a question is about; `unseen`: something the run knows is there but did not get to see. */
export const QUESTION_KINDS = ["ui", "api", "data", "infrastructure", "unseen"] as const;

const QuestionSchema = z
  .object({
    id: z.string().min(1),
    kind: z.enum(QUESTION_KINDS),
    text: z.string().min(1),
    /** `skipped`: a person left it out; it is not asked again until the state is `open`. */
    state: z.enum(["open", "answered", "skipped"]),
    answer: z.string().optional(),
    /** Who answered is not recorded. */
    source: z.literal("answered locally").optional(),
  })
  .refine((q) => q.state !== "answered" || q.answer?.trim(), "an answered question needs an answer");
const FileSchema = z.object({ schemaVersion: z.literal(1), questions: z.array(QuestionSchema) });

export type ProjectQuestion = z.infer<typeof QuestionSchema>;
export type NewQuestion = Pick<ProjectQuestion, "kind" | "text">;

/** One line, without control characters: a question holds words of the page, and it is printed in a terminal. */
const oneLine = (s: string): string => s.replace(/[\s\u0000-\u001f\u007f-\u009f]+/g, " ").trim();
/** A question as the file keeps it: one line, a secret it quotes masked. */
const questionText = (text: string): string => redact(oneLine(text), secretValues(oneLine(text), process.env));

/** Stable across runs: the kind and the words, whatever their case, spacing, quote marks and closing punctuation. */
export function questionId(kind: ProjectQuestion["kind"], text: string): string {
  const words = questionText(text).toLowerCase().replace(/[“”„«»]/g, '"').replace(/[\s?!.]+$/, "");
  return `q-${createHash("sha256").update(`${kind}\n${words}`).digest("hex").slice(0, 12)}`;
}

/** The questions in the file; none when it is not there. A file that does not read throws: it holds a person's answers. */
export async function loadQuestions(file: string): Promise<ProjectQuestion[]> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error(`${file} is not valid JSON: fix it, or remove it to start over.`);
  }
  const parsed = FileSchema.safeParse(raw);
  if (!parsed.success) throw new Error(`${file} is not a questions file: ${parsed.error.issues.map((i) => `${i.path.join(".") || "(file)"}: ${i.message}`).join("; ")}`);
  return parsed.data.questions;
}

async function saveQuestions(file: string, questions: ProjectQuestion[]): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify({ schemaVersion: 1, questions }, null, 2)}\n`, "utf8");
}

/** Add the questions the file does not have yet, as open; those it has keep their state. Returns all of them. */
export async function recordQuestions(file: string, met: NewQuestion[]): Promise<ProjectQuestion[]> {
  const questions = await loadQuestions(file);
  const known = new Set(questions.map((q) => q.id));
  const before = questions.length;
  for (const { kind, text } of met) {
    const id = questionId(kind, text);
    if (known.has(id)) continue;
    known.add(id);
    questions.push({ id, kind, text: questionText(text), state: "open" });
  }
  if (questions.length > before) await saveQuestions(file, questions);
  return questions;
}

/** Says where a secret is kept and is none itself: the name of an environment variable, or of a password manager. */
const POINTER = /^(?:[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+|1Password)$/;

/**
 * An answer without the secrets a person typed into it: what the decider's reader takes for one, a value of the run's
 * secret environment variables, a user and password in a URL, and a token by its shape. Best effort, as there: a plain
 * word given as a password is known only by the words around it, or by a question that asks about a secret.
 */
export function maskAnswer(question: string, answer: string, env: Record<string, string | undefined> = process.env): string {
  const labelled = answer.replace(/\s+(?:is|це)\s+/giu, ": ");
  const guessed = [answer, labelled, ...(SECRET_WORD.test(question) ? [`Password: ${answer}`] : [])].flatMap((t) => secretValues(t, {}));
  const secrets = [...new Set([...guessed.filter((s) => !POINTER.test(s)), ...secretValues("", env)])].sort((a, b) => b.length - a.length);
  return redact(answer.replace(/:\/\/[^/\s@]+@/g, "://‹redacted›@"), secrets).replace(/[^\s/,;()"']{12,}/g, (t) => (secretShaped(t) && !POINTER.test(t) ? "‹redacted›" : t));
}

/** Ask a person one question; `undefined`: they left, so nothing more is asked. */
export type Ask = (prompt: string) => Promise<string | undefined>;

export interface AskResult {
  answered: number;
  skipped: number;
  /** Answers in which something was masked. */
  masked: number;
}

/** Ask each open question in turn; Enter alone skips one. Every reply is saved at once, so leaving loses none. */
export async function askOpenQuestions(file: string, ask: Ask, say: (line: string) => void = () => undefined): Promise<AskResult> {
  const questions = await loadQuestions(file);
  const open = questions.filter((q) => q.state === "open");
  const result: AskResult = { answered: 0, skipped: 0, masked: 0 };
  if (open.length === 0) return result;
  say(`${open.length} open question(s). Type an answer, or press Enter to skip; Ctrl+C stops asking.`);
  say("For a password, a key or a token say where it is kept, not the value.");
  for (const [i, q] of open.entries()) {
    const typed = await ask(`\n[${i + 1}/${open.length}] (${q.kind}) ${q.text}\n> `);
    if (typed === undefined) break;
    const reply = oneLine(typed);
    if (!reply) {
      q.state = "skipped";
      result.skipped += 1;
    } else {
      Object.assign(q, { state: "answered", answer: maskAnswer(q.text, reply), source: "answered locally" });
      result.answered += 1;
      if (q.answer !== reply) {
        result.masked += 1;
        say(`What looks like a secret was masked before it was stored: ${q.answer}`);
      }
    }
    await saveQuestions(file, questions);
  }
  return result;
}

/**
 * The terminal to ask in; `undefined` when there is no person at it (stdin or stdout is not a TTY), so a run in CI or in
 * a pipe never waits. Ctrl+C and a closed input answer `undefined`.
 */
export async function terminalAsk(
  input: NodeJS.ReadableStream & { isTTY?: boolean } = stdin,
  output: NodeJS.WritableStream & { isTTY?: boolean } = stdout,
): Promise<{ ask: Ask; close(): void } | undefined> {
  if (!input.isTTY || !output.isTTY) return undefined;
  // Lazy import, as in session capture: keep readline out of library-only code paths.
  const { createInterface } = await import("node:readline/promises");
  const rl = createInterface({ input, output });
  const left = new AbortController();
  rl.once("close", () => left.abort());
  return {
    ask: async (prompt) => {
      if (left.signal.aborted) return undefined;
      return rl.question(prompt, { signal: left.signal }).catch((e: unknown) => {
        if (left.signal.aborted) return undefined;
        throw e;
      });
    },
    close: () => rl.close(),
  };
}

/** The answered questions, as a section of a prompt; "" when there is none. */
export function answersSection(questions: ProjectQuestion[]): string {
  const answered = questions.filter((q) => q.state === "answered");
  if (answered.length === 0) return "";
  return (
    `PROJECT ANSWERS — a person who knows this app answered these questions (${QUESTIONS_FILE} in the knowledge folder). Take them as facts where they apply, and do not ask them again:\n` +
    answered.map((q) => `- ${oneLine(q.text)}\n  Answer: ${maskAnswer(q.text, oneLine(q.answer ?? ""))}`).join("\n") // masked again: a person may have edited the file
  );
}
