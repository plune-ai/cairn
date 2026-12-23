# Spec review before the run

Cairn's specs are written by a model, and a spec can be green whatever the page does. So the text of every generated spec
is read before it runs. No model is called and nothing is changed by the review itself.

## Errors: they go to repair, the spec is not run

| kind | what it catches |
|---|---|
| `unawaited-assertion` | `expect(locator).toBeVisible()` with no `await`: the test can end before it is checked |
| `swallowed-assertion` | an `expect` with a `.catch()` after it, or in a `try` whose `catch` does not rethrow |
| `after-hook-modifier` | `test.fail()`, `test.skip()` or `test.fixme()` in `afterEach` or `afterAll`. With `test.fail()` a red test is reported as passed and Playwright exits 0 (seen on 1.65.1) |

These join the errors that were there before (forced clicks, clicks at coordinates, blind positions, locators that match
several elements). `explore` and `automate --validate` send them to the repair loop. Without `--validate` nothing is repaired:
the errors are in the report and in one progress line.

## Warnings: for the reviewer

| kind | what it catches |
|---|---|
| `nothing-after-sleep` | a fixed wait, then a check that something did not appear |
| `conditional-skip` | `test.skip()` or `test.fixme()` called while the test runs |
| `no-assertion` | a test with no `expect`, neither its own nor in a function of the same file it calls |

## `assess.json`

Written by `explore` and `automate` into the run folder: `findings` (file, line, kind, level, detail) and `criteria`. Each
criterion is a case with its expected result, the test that carries the case's id, and the number of `expect` calls in it.
`assertions: 0` without `viaHelper` means the expected result is not checked anywhere the review can see.

## Limits

- It reads text, not types. A helper in another file is trusted by its name (`expect…`, `assert…`, `verify…`).
- It counts assertions. Whether one checks the expected result of its case is for the reviewer.
- Your own suite (`cairn ingest`) is not reviewed.
