import { HumanMessage } from "@langchain/core/messages";
import { z } from "zod";
import { nameSchema, type StructuredInvoke } from "../llm/structured.js";
import type { PromptRegistry } from "../prompts/index.js";
import type { VerifiedElement } from "../browser/types.js";
import { DesignedCaseSchema, type TestCase } from "./schema.js";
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
}

export interface BetweenInput {
  testCases: TestCase[];
  pageSemantics: string;
  checklistText?: string;
  elements: VerifiedElement[];
  language?: string;
  allowMutations?: boolean;
}

/**
 * Look between the criteria. A finding with a known answer becomes a case; one without it becomes a question, even when the
 * model wrote a case for it anyway: a guessed expected result would guard whatever the app does today.
 */
export async function findBetweenCriteria(
  input: BetweenInput,
  deps: { invoke: StructuredInvoke; prompts: PromptRegistry },
): Promise<{ cases: TestCase[]; added: number; questions: OwnerQuestion[] }> {
  const prompt = await deps.prompts.getPrompt("qa-between-criteria", {
    pageSemantics: input.pageSemantics,
    checklist: input.checklistText || "(none given)",
    elements: input.elements.filter((e) => e.interactive).map((e) => `${e.ref} · ${e.role}${e.name ? ` "${e.name}"` : ""}`).join("\n"),
    cases: input.testCases.map((c) => `- ${c.title}`).join("\n") || "(none)",
    language: input.language ?? "English",
  });
  const rules = input.allowMutations ? `\n\n${(await deps.prompts.getPrompt("qa-data-changes-design")).text}` : "";
  const { findings } = await deps.invoke(BetweenResultSchema, [new HumanMessage(prompt.text + rules)]);

  const known = new Set(input.elements.map((e) => e.ref));
  const fresh = findings.flatMap((f) =>
    f.basis !== "unknown" && f.case
      ? [{ ...f.case, id: "tc-pending", stableId: designedCaseStableId(f.case), elementRefs: f.case.elementRefs.filter((r) => known.has(r)) }]
      : [],
  );
  // A case that is there already stays as it is: the same steps with another expected result must not replace it.
  const cases = [...input.testCases];
  for (const c of fresh) if (!cases.some((o) => caseSimilarity(o, c) === "merge")) cases.push({ ...c, id: `tc-${cases.length + 1}` });
  const questions = findings
    .filter((f) => f.basis === "unknown" || !f.case)
    .map((f) => ({ behaviour: f.behaviour, question: f.question || `What should happen here? ${f.behaviour}` }));
  return { cases, added: cases.length - input.testCases.length, questions };
}
