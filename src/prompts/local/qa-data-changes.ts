/**
 * Sections added to the design, critique and codegen prompts when the user allowed data changes (`explore --allow-mutations`).
 * Without them the prompts leave every action that changes data on the server to a person, and the write guard blocks it anyway.
 */
export const QA_DATA_CHANGES_DESIGN = `DATA CHANGES ARE ALLOWED IN THIS RUN. The user said that the tests may create and change data in this environment. This replaces the rule above that leaves such actions to a person:
- A case that adds, saves, renames, submits, finishes, archives, imports, exports or switches the user inside the app is execution "auto": it performs the action and checks its result. Set "manual" only for what a browser test cannot judge or must not do: a payment, a message to a real person, a visual impression, a sign-out that ends the saved session, deleting or changing a record the test did not create.
- Each such case makes the data it needs through the page, starting with its first step: name the records to create in the steps, with a unique ending for this run. Never rely on, change or delete records that are already there: other tests read them.
- Follow the action to its end: check what the user sees right after it, and, where the result must last, that it is still there after a reload.
- A rule that refuses something needs both sides: the refused input with its message AND that nothing was changed by it.
- A rule about a group of values gets a case that uses every member of the group at once, with the result worked out in "expected". A case with one member does not notice when another is left out.
- Every checklist item gets at least one "auto" case that would fail if the item stopped being true. If that is impossible, say why in the case's title, after "manual:".`;

export const QA_DATA_CHANGES_CODEGEN = `DATA CHANGES ARE ALLOWED IN THIS RUN. This replaces the rule above that only checks such a control is visible: perform the submits, saves and other changes the case describes, and check their result.
- Each test creates its own records through the page, with a unique ending in their names: const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6). Address only those records, by that name. Never change or delete a record the test did not create, and do not count all rows of a list: other tests add theirs at the same time.
- An element that appears only after an action (a new row, the screen a submit opens) is not in the list above. Locate it by role and by the name the case or the page gives it, for example 'Status of ' + title when the listed elements follow that pattern.
- After every action that saves, wait for what the user sees of it (the new row, the message, the saved value) before the next input or click. The page may draw itself again and drop what was typed too early, so two records in a row are: fill, submit, expect the first one, fill, submit.
- When a submit or a link opens another screen, first expect something that only that screen has (its heading, its own button), then type. The old screen stays until the new one has loaded, and it often has a field with the same label: what is typed into it is lost, and the test fails now and then.
- When the case needs its result to last, reload and check again.
- Playwright dismisses a browser dialog nobody waits for, and the action is then silently not done. Register page.once('dialog', ...) before a click that may open one, and page.waitForEvent('download') before the click that starts a download; read the file and check its content.
- Two people at the same moment: open the form in two pages (the second from browser.newContext() when they are different people), fill both, then click both submits in one Promise.all. Wait for both outcomes, then check what was stored, not only the messages.
- The lists are full of records of other tests and runs, each with the same buttons. A button that acts on a record is located through the row or list item with this test's own name: page.getByRole('listitem').filter({ hasText: name }).getByRole('button', { name: 'Approve', exact: true }). Never the bare button.
- Totals, counts and reports include the records of others. When the app keeps separate data by address (a workspace, a space, a tenant that a new name creates), the test opens one of its own with a unique name. Otherwise read the value before the action and check the difference.
- Leaving a form with unsaved input may open a confirm dialog: a test that only wants to look elsewhere answers it with page.once('dialog', (d) => d.accept()) before the click.
- Another time zone: test.use({ timezoneId: 'America/Los_Angeles' }) inside a test.describe of its own.
- A long list: when a case needs more records than the page shows, make the first through the form while page.waitForRequest records what it sends, then repeat that request with page.request.fetch and a new unique name each time; test.setTimeout(120_000).
- What the server sends: register page.waitForResponse before the action and check the body. A value the page hides must not be in it.`;
