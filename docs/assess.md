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
| `constant-assertion` | a constant compared with itself, such as `expect(true).toBe(true)`: it cannot fail. The receipt counts it as an assertion, so only this warning shows it |

## `assess.json`

Written by `explore` and `automate` into the run folder: `findings` (file, line, kind, level, detail) and `criteria`. Each
criterion is a case with its expected result, the test that carries the case's id, and the number of `expect` calls in it.
`assertions: 0` without `viaHelper` means the expected result is not checked anywhere the review can see.

With `automate --case` the generator is told to put each expected result, word for word, in the message of the assertion that
checks it: `await expect(panel, 'The License panel opens').toBeVisible()`. An expected result no assertion names is listed in
`unmatched` of its criterion and in the run summary. An assertion on a constant (`expect(true, …)`) does not count.

`droppedByRepair` lists the checks and the actions (`click()`, `fill()`, …) a repair attempt removed and the kept spec still lacks: the attempt, the matcher or action, how many
there were and are, and the assertions that are gone. Each is also a line in the run log, and `automate` names them in the run
summary. Neither list changes the verdict or the exit code: a green run with one of them needs a look.

## Limits

- It reads text, not types. A helper in another file is trusted by its name (`expect…`, `assert…`, `verify…`).
- It counts assertions and reads their messages. Whether an assertion checks what its message says is for the reviewer.
- A repair's removed checks are counted by matcher over the whole suite. `toHaveCount(12)` turned into `toHaveCount(11)` is not
  seen, nor is a check removed from one test while another test gains one of the same kind.
- `constant-assertion` compares numbers, `true`, `false`, `null` and `undefined`. Two equal texts are not reported.
- Your own suite (`cairn ingest`) is not reviewed.

## Rules measured and not added (#393)

Two instruction packs of [Quality-Max/free-qa-skills](https://github.com/Quality-Max/free-qa-skills) (Apache-2.0),
`test-quality-review` and `flaky-selector-scan`, were compared with this review. No text or code was taken from them. The
rules that code can decide were run over this repository: the 3 Playwright specs in `tests/fixtures`, 357 pieces of test code
kept as strings in `tests/`, 30 code blocks in the docs, and the 223 code files under `tests/` themselves. Each finding was read.
Snippets written to trigger this review or the linter, and fragments that are not whole tests, are left out of the counts.

| rule | findings | real | in Cairn |
|---|---|---|---|
| constant compared with itself | 3 | 3 | added: `constant-assertion` |
| test with no assertion | 49 | 47 | was there: `no-assertion`. The 2 false ones check with `waitFor()` |
| fixed wait (`waitForTimeout`) | 11 | 9 | was there: `bad-wait`, a hint to the repair of a red spec |
| absolute XPath | 1 | 0 | not added; any `.locator(...)` is already `fragile-locator` in the same hint |
| `:nth-child` and its kin | 0 | – | not added, same reason; `.first()`, `.last()` and `.nth()` with no comment saying why are errors |
| generated class name | 0 | – | not added, same reason |
| `.skip` or `.fixme` on a test | 9 | 0 | not added: all 9 are marks Cairn wrote itself. The receipt counts such a test as incomplete |
| `.only` | 0 | – | not added: nothing to measure |
| value compared with itself (`expect(x).toBe(x)`) | 0 | – | not added: nothing to measure |

The samples are small, and most were written to test Cairn, not to test a product. A rule with no findings here is not measured,
which is not the same as wrong. The packs' other rules (weak assertions, over-mocking, missing edge cases) need judgement, not a pattern.
The packs count a text locator as fragile; Cairn asks for role, label or text on purpose.
