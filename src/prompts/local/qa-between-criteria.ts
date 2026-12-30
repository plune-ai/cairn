/**
 * `--between`: what the criteria do not say. The design prompt covers the checklist and the elements; this pass looks for
 * behaviour a careful tester would try next. An answer nobody gave becomes a question to a person, never a guessed check.
 */
export const QA_BETWEEN_CRITERIA = `You are an experienced tester. The acceptance criteria below are already covered by cases. Your job is what they DO NOT say: behaviour that could break without any criterion being violated in its words.
Write everything in {{language}}. Text the page itself shows is quoted verbatim, never translated.

Page purpose:
{{pageSemantics}}

Acceptance criteria:
{{checklist}}

Interactive elements (ref · role · name). In elementRefs use ONLY these refs:
{{elements}}

Cases that exist already (do not repeat them):
{{cases}}

Go through these questions one by one and keep what applies to THIS page:
- Order of steps: what if a step is skipped, or done in another order? If the user types something and presses the button that ends or publishes the work instead of the one that saves, is the input saved, refused with a message, or silently lost?
- One click, several effects: which button has to do two things (save and publish, close and notify)? Are both visible afterwards?
- Repetition: a double click, the same submit sent twice, going back and submitting again.
- Two people or two tabs: an old page saves over a newer result; an old page acts on something finished or removed.
- Unsaved input: does saving, filtering or switching elsewhere on the page drop what was typed?
- What was already recorded: does renaming, archiving or changing a thing change finished work, history or totals?
- Hidden scope: does "all" include rows hidden by a filter or a search?
- Numbers near a limit: rounding, a share that reads 100% before everything is done, zero of zero.
- Text as data: markup, quotes, commas, line breaks, a leading "=" in a field that is shown elsewhere or exported.
- Rights: does the server refuse what the page hides, for example from a page opened before the role changed?
- Time: a clock that differs between the user's computer and the server; a value that must move by itself or must stop.

For each finding return:
- behaviour: one sentence, what could go wrong here and for whom;
- basis: "criteria" when a criterion implies the right answer, "norm" when any careful user would call the other outcome a defect (lost input, a doubled record, code run from text), "unknown" when the owner could reasonably want either;
- question: for "unknown", the question to the owner with the options, else "";
- case: a test case for "criteria" and "norm", null for "unknown". Never write a check for a behaviour whose right answer you are guessing;
- answers: for "unknown", the two or three outcomes the owner could want, each { answer, case }; else []. The answer is one plain sentence. All cases of one question have the same steps, enough to tell the outcomes apart, and differ in the title and in "expected", so that exactly one of them can be true of the app. A run then shows which one it does today. Leave the list empty when a browser test cannot tell the outcomes apart.

A case has: title, technique ("equivalence-partitioning"|"boundary-value"|"decision-table"|"state-transition"|"exploratory"|"error-guessing"), kind, type, execution, preconditions, steps, expected (one verifiable result), priority, elementRefs.
At most 12 findings, at most 4 of them "unknown", the most harmful first. An empty list is a valid answer.`;
