import { HumanMessage } from "@langchain/core/messages";
import { z } from "zod";
import { nameSchema, StructuredOutputError, type StructuredInvoke } from "../llm/structured.js";
import type { PromptRegistry } from "../prompts/index.js";
import type { VerifiedElement } from "../browser/types.js";
import { optionsHint } from "../observe/screens.js";
import { DesignedCaseSchema, isAutomated, type DesignedCase, type TestCase } from "./schema.js";
import { BETWEEN_DATA, BETWEEN_USE } from "../prompts/local/qa-between-criteria.js";
import { caseSimilarity } from "./dedup.js";
import { designedCaseStableId } from "../artifacts/contract.js";

/** What the criteria leave open on this page (`--between`). */
export const BetweenResultSchema = nameSchema(
  z.object({
    findings: z
      .array(
        z.object({
          behaviour: z.string(),
          basis: z.enum(["criteria", "norm", "unknown"]),
          question: z.string().default(""),
          case: DesignedCaseSchema.nullable().default(null),
          answers: z.array(z.object({ answer: z.string(), case: DesignedCaseSchema })).default([]),
        }),
      )
      .default([]),
  }),
  "BetweenResult",
);

/** A behaviour whose right answer only the product's owner knows. */
export interface OwnerQuestion {
  behaviour: string;
  question: string;
  /** What the app does now, found by running a test of each possible answer. Not a statement that it is right. */
  today?: string;
  /** The test that turns red when the app stops doing that. */
  guardedBy?: string;
  /** Why no test of an answer stayed, when some were written. */
  notSettled?: "no answer passed" | "the tests did not tell the answers apart" | "not every answer got a clear result" | "the tests of the answers share a file with other tests";
  /** The other answers, and the check their tests failed on: a reader can see whether that check speaks of the answer. */
  ruledOut?: { answer: string; failedOn: string }[];
}

/** One call each: what a person does with the page, then what the page does with its data. */
const ROUNDS = [
  { angles: BETWEEN_USE, max: "12", maxUnknown: "4" },
  { angles: BETWEEN_DATA, max: "14", maxUnknown: "2" },
];

/** Each answer is a test that is written, run and repaired, so their number is held here and not only in the prompt. */
const MAX_SETTLED_QUESTIONS = 4;
const MAX_ANSWERS = 3;

/** The case of one possible answer to an owner question. Only a run tells which of them the app gives today (`agent/today.ts`). */
export interface AnswerCase extends TestCase {
  question: string;
  answer: string;
}

export interface BetweenInput {
  testCases: TestCase[];
  pageSemantics: string;
  checklistText?: string;
  elements: VerifiedElement[];
  language?: string;
  allowMutations?: boolean;
  /** The other screens of the app (`screensSection`). */
  screens?: string;
}

/**
 * Look between the criteria. A finding with a known answer becomes a case; one without it becomes a question, even when the
 * model wrote a case for it anyway: a guessed expected result is not a check. The possible answers of a question come back
 * apart from the cases, for a run to find out which one the app gives today.
 */
export async function findBetweenCriteria(
  input: BetweenInput,
  deps: { invoke: StructuredInvoke; prompts: PromptRegistry },
): Promise<{ cases: TestCase[]; added: number; questions: OwnerQuestion[]; answers: AnswerCase[] }> {
  const rules = input.allowMutations ? `\n\n${(await deps.prompts.getPrompt("qa-data-changes-design")).text}` : "";
  const titles = input.testCases.map((c) => c.title);
  const findings: z.infer<typeof BetweenResultSchema>["findings"] = [];
  for (const [i, round] of ROUNDS.entries()) {
    const prompt = await deps.prompts.getPrompt("qa-between-criteria", {
      ...round,
      pageSemantics: input.pageSemantics,
      checklist: input.checklistText || "(none given)",
      elements: input.elements.filter((e) => e.interactive).map((e) => `${e.ref} · ${e.role}${e.name ? ` "${e.name}"` : ""}${optionsHint(e)}`).join("\n"),
      cases: [...titles, ...findings.map((f) => f.case?.title || f.question || f.behaviour)].map((t) => `- ${t}`).join("\n") || "(none)",
      language: input.language ?? "English",
    });
    try {
      findings.push(...(await deps.invoke(BetweenResultSchema, [new HumanMessage(prompt.text + rules + (input.screens ? `\n\n${input.screens}` : ""))])).findings);
    } catch (e) {
      if (i === 0 || !(e instanceof StructuredOutputError)) throw e; // the first round's findings are paid for: keep them
    }
  }

  const known = new Set(input.elements.map((e) => e.ref));
  const own = (c: DesignedCase): TestCase => ({ ...c, id: "tc-pending", stableId: designedCaseStableId(c), elementRefs: c.elementRefs.filter((r) => known.has(r)) });
  const fresh = findings.flatMap((f) =>
    f.basis !== "unknown" && f.case
      ? [own(f.case)]
      : [],
  );
  // A case that is there already stays as it is: the same steps with another expected result must not replace it.
  const cases = [...input.testCases];
  for (const c of fresh) if (!cases.some((o) => caseSimilarity(o, c) === "merge")) cases.push({ ...c, id: `tc-${cases.length + 1}` });
  const open = findings
    .filter((f) => f.basis === "unknown" || !f.case)
    .map((f) => ({ ...f, question: f.question || `What should happen here? ${f.behaviour}` }))
    // the second round may ask again what the first one asked
    .filter((f, i, all) => all.findIndex((o) => o.question === f.question) === i);
  // One answer alone proves nothing: it takes the other one, red, to show that the check tells them apart.
  const answers = open.map((f) => {
    const options = f.answers.map((a) => ({ ...own(a.case), question: f.question, answer: a.answer }));
    const distinct = new Set(options.map((c) => c.stableId)).size === options.length;
    return options.length > 1 && options.length <= MAX_ANSWERS && distinct && options.every(isAutomated) ? options : [];
  }).filter((o) => o.length > 0).slice(0, MAX_SETTLED_QUESTIONS).flat();
  return {
    cases,
    added: cases.length - input.testCases.length,
    questions: open.map(({ behaviour, question }) => ({ behaviour, question })),
    answers: answers.map((c, i) => ({ ...c, id: `answer-${i + 1}` })),
  };
}
