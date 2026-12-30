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

Go through these questions one by one and keep what applies to this page or to a screen it leads to:
{{angles}}

For each finding return:
- behaviour: one sentence, what could go wrong here and for whom;
- basis: "criteria" when a criterion implies the right answer, "norm" when any careful user would call the other outcome a defect (lost input, a doubled record, code run from text), "unknown" when the owner could reasonably want either;
- question: for "unknown", the question to the owner with the options, else "";
- case: a test case for "criteria" and "norm", null for "unknown". Never write a check for a behaviour whose right answer you are guessing;
- answers: for "unknown", the two or three outcomes the owner could want, each { answer, case }; else []. The answer is one plain sentence. All cases of one question have the same steps, enough to tell the outcomes apart, and differ in the title and in "expected", so that exactly one of them can be true of the app. A run then shows which one it does today. Leave the list empty when a browser test cannot tell the outcomes apart.

A case has: title, technique ("equivalence-partitioning"|"boundary-value"|"decision-table"|"state-transition"|"exploratory"|"error-guessing"), kind, type, execution, preconditions, steps, expected (one verifiable result), priority, elementRefs.
At most {{max}} findings, at most {{maxUnknown}} of them "unknown", the most harmful first. An empty list is a valid answer.`;

/** The first round: what a person does with the page. */
export const BETWEEN_USE = `- Order of steps: what if a step is skipped, or done in another order? If the user types something and presses the button that ends or publishes the work instead of the one that saves, is the input saved, refused with a message, or silently lost?
- One click, several effects: which button has to do two things (save and publish, close and notify)? Are both visible afterwards?
- Repetition: a double click, the same submit sent twice, going back and submitting again.
- Two people or two tabs: an old page saves over a newer result; an old page acts on something finished or removed.
- Unsaved input: does saving, filtering or switching elsewhere on the page drop what was typed?
- What was already recorded: does renaming, archiving or changing a thing change finished work, history or totals?
- Hidden scope: does "all" include rows hidden by a filter or a search?
- Numbers near a limit: rounding, a share that reads 100% before everything is done, zero of zero.
- Text as data: markup, quotes, commas, line breaks, a leading "=" in a field that is shown elsewhere or exported.
- Rights: does the server refuse what the page hides, for example from a page opened before the role changed?
- Time: a clock that differs between the user's computer and the server; a value that must move by itself or must stop.`;

/** The second round: what the page does with its data. Asked apart, because one long list of questions gets a few answers of each kind. */
export const BETWEEN_DATA = `Ask each question of EVERY list, form and confirmation on this page and on the screens it leads to, and write a case for each one it applies to, with its name in the title: what the first form does right, the second one may not.
- The same moment: two people take the last free unit, place or number at once, both requests sent together and not one after the other. Does exactly one get it?
- More records than a list shows: with one more record than a page or a "latest N" list holds (60 when nothing on the page tells the number), the lists on a detail page included, can the user still reach the oldest one, and do counts, totals and the export include it?
- A filter or a search used from a later page of a list: does it show its matches from the first page?
- Back, reload, a copied address: after opening a row and going Back, are the search, the filter and the page of the list still there?
- A refused form: after the server or the page refuses it, is everything the user typed still in the fields?
- A confirmation the user dismisses: is nothing changed, the other fields of the same form included, also after a reload?
- Another time zone: in a browser west of UTC, is a date shown on every screen as the day that was typed? Is "today" the user's day?
- A limit lowered below what is in use: a quantity, a capacity, a date range or a right reduced while records already need more of it. Is it refused, or do the records and totals stay consistent?
- Sums over a period: two records that do not overlap must not be added together, two that touch in one day or minute must. Try a long new record over two short ones that do not overlap each other: what counts is the most in use at any one time, not their sum.
- What a role must not see: is a value the page hides or masks also absent from the server's responses, the page source and the export?
- Status and totals: does every status count in the totals only when the criteria say so, and does a total equal the sum of its parts?`;
