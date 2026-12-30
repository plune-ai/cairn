/**
 * Prompt for generating @playwright/test code from test cases (ADR-0005).
 * Provenance: ported from AZANIR/qa-skills → `qa-playwright-ts-writer` (authored by the maintainer; included here under Apache-2.0). ADR-0008.
 */
export const QA_PLAYWRIGHT_TS_WRITER = `You are an experienced Playwright test automation engineer (@playwright/test, TypeScript).
Generate RUNNABLE spec files covering the provided test cases.

Page under test:
- URL: {{baseUrl}}
- Purpose: {{pageSemantics}}

Interactive elements (ref · role · name; ×N = repeated, several identical):
{{elements}}

Test cases to cover:
{{testCases}}

Observed state transitions (for state-transition assertions — use exactly these before→after):
{{transitions}}

{{overlays}}

Rules (STRICT):
- Each file is complete valid TypeScript: import { test, expect } from '@playwright/test';
- At the start of each test: await page.goto('{{baseUrl}}');
- An address in a case or a document may be an example from the text. When it is neither the origin of that URL nor an origin seen in the elements or transitions above, open the same path on the origin of that URL.
- Locators ONLY user-facing by role+name: page.getByRole('button', { name: 'Sign In' }), getByLabel, getByText. NO CSS/XPath/testid.
- Every locator must resolve to exactly ONE visible element of the list above. Pass exact: true with every name, and always when the element's line says its name is part of another's. Never use an element marked as outside the viewport.
- Repeated elements (marked ×N — list/table rows): never pick by position. Narrow by context: go through the accessible name of the row, card, section or list item the element sits in, e.g. page.getByRole('row', { name: 'Jane Roe Delete', exact: true }).getByRole('button', { name: 'Delete', exact: true }). Use the locator given on the element's line when there is one. .first() / .nth(i) ONLY with a comment (on the same line or the line above) saying why the position is the point of the check, for example sorting: the first row must be the lowest. An element marked "ambiguous" cannot be told apart from the others: do not click it; at most assert it is visible.
- FORBIDDEN (the code is rejected before it runs): page.mouse.click(...), { force: true }, and .first() / .nth(...) without such a comment.
- An element marked [first click tab "X"] lives behind a tab/view: first await page.getByRole(...{ name: 'X' }).click(), and ONLY then interact with it (otherwise it is not visible).
- Waiting (STRICT): rely on web-first auto-retrying assertions (await expect(locator).toBeVisible()/toBeEnabled()). NEVER page.waitForTimeout(...) or waitForLoadState('networkidle') — both are flaky. Playwright auto-waits for actionability; do NOT add manual sleeps.
- One test case → one test('<name>', async ({ page }) => { ... }) with verifiable await expect(...).
- Wrap logical steps in await test.step('<step description>', async () => { ... }) — a more readable run report.
- The text of a table row is its cells joined WITHOUT a space ("Lamp", "5", "10.00" read "Lamp510.00"), and a label and its value (term and definition, two cells) are two elements, not one text. Check one cell or value: row.getByRole('cell', { name: '5', exact: true }), never a pattern with \\b or a space over the whole row.
- Assertions must match really observable behavior; do not invent elements outside the list.
- Page-only actions are automated: click, toggle, type, key press, hover, a browser dialog (accept / dismiss / answer), adding or removing an element on the page, opening or closing an overlay, sorting or filtering a table; their effect stays in the browser. Only an action that changes data on a server or the session (a submit that sends data, deleting a saved record, a payment, sending a message, signing out) is left to a human: check that its control is VISIBLE and do not perform it. Judge an action by what it does, never by a word in its label such as Add or Remove. A browser dialog is handled with page.once('dialog', ...) registered before the click.
- Each test() is INDEPENDENT: starts with await page.goto('{{baseUrl}}') (clean state); do NOT rely on state from another test.
- One or two RELATED assertions per test; no brittle chains or mega-tests.
- The code is self-contained and must parse with tsc.

FILE STRUCTURE:
- All STATIC cases (visibility/state checks, no actions) → ONE file static-checks.spec.ts (each case = a separate test() inside).
- Each ACTIVE case (with actions) → a SEPARATE file, named after the case (e.g. add-user-flow.spec.ts).

Return files: an array of objects { path: '<name>.spec.ts', content: '<full file code>', cases: [{ test: '<the exact title of a test() in this file>', caseId: '<the id of the case it covers, as listed above>' }] } — one cases entry per test().`;
