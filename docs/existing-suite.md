# Your existing suite: ingest and diff-aware repair

Cairn can read a Playwright suite you wrote yourself and, when it goes red after an app change, tell drift
from an intended change using the app's git diff. Decision record: [ADR-0027](adr/0027-ingest-existing-suite.md).

## 1. Ingest

```bash
cairn ingest --dir tests [--config playwright.config.ts]
```

- Lists your tests with your own config (`playwright test --list`; no browser opens, nothing runs).
- Writes a new run, `runs/<id>/`, with `report.json` (`mode: "ingest"`) and `suite.json`: each file, each test
  (title, enclosing `describe` titles, lines, projects), its `test.step()` titles and its locator calls.
- `--config` defaults to the nearest `playwright.config.*` from `--dir` upward. Only tests inside `--dir` are kept.

## 2. Re-run against the app's diff

```bash
cairn automate --run <id> --validate --diff <base>[..<head>] --app-repo <app> [--apply-repair]
```

- The suite is listed again (your specs may have changed) and run **with your config**: its `baseURL`,
  `webServer`, projects and sign-in apply. `--session`, `--env-file` and `--into-project` are not used.
- Each red test goes, with the diff hunks, to one model call (as in [ADR-0025](adr/0025-diff-aware-repair.md)):
  - **drift**: a text the diff renamed (`<button>Sign in</button>` → `<button>Log in</button>`) is renamed in the
    test's locator calls only (`getByRole('button', { name: 'Log in' })`, also `'#id'` / `'.class'`). What the test
    expects (`toHaveText(...)`) is never changed. With no match the test stays red and the output says so.
  - **intended change** or **unclear**: the test becomes `test.fixme(...)` with a `// cairn: fixme (…)` line naming
    the diagnosis and the diff hunk.
- Without a diff (no git, unknown ref, no change) the red tests are reported and nothing is proposed.

## Why each test is red, short-circuit and quarantine

([ADR-0028](adr/0028-failure-taxonomy-and-quarantine.md))

- **Cause.** Every red test gets one label beside its verdict, listed below. Playwright's own error decides first (`strict mode violation` and
  `element(s) not found` → selector, `element is not visible / stable / enabled` → timing,
  `net::ERR_CONNECTION_REFUSED` or HTTP 502–504 → environment, `Cannot find module` → dependency, and so on).
  Only a test whose error says nothing clear (an assertion on a value) takes its cause from the same diagnosis
  call; there is no extra call. The output prints a `Causes:` block, one `<test> — <cause> (<signal>)` line per test; `repair.json` has
  `causes: [{ test, cause, by: "signal" | "model" | "none", signal?, evidence }]`.

  | Cause | Means | Decided by |
  | --- | --- | --- |
  | `app-bug` | the app is wrong | signal (HTTP 500) or diagnosis |
  | `selector` | the locator no longer matches | signal or diagnosis |
  | `timing` | too early or too slow | signal or diagnosis |
  | `data` | test data is missing or in conflict | signal or diagnosis |
  | `environment` | the app or the setup is unreachable | signal or diagnosis |
  | `dependency` | a package, browser or service is missing | signal or diagnosis |
  | `guard-blocked` (0.19.0) | cairn's write guard stopped a request the test sends; it covers specs cairn delivered, not your own suite | signal: the guard's own text, before every other |
  | `expectation` (0.19.0) | the product behaves consistently and the value the test asserts is what differs | diagnosis only, and only when its verdict rests on the diff; with `unclear` the cause is `unknown` (since the version after 0.20.0) |
  | `incomplete` (0.19.0) | the test stopped before the last `test.step()` of its code, or a run ended before it reported, and neither a signal nor the diagnosis says why | signal: `stopped before its last step`, `no result in a run` |
  | `unknown` | none of the above | none; read `evidence` |

- **Evidence** (0.19.0). Each entry of `causes` has `evidence`, `unknown` ones too. A reader of an older file finds
  none; no older field changed. Each text is one line of at most 300 characters, with colour codes removed and secrets
  masked: the values cairn knows in this run, and `password=…`, `token: …` and the like.

  | Field | Holds |
  | --- | --- |
  | `lastPassedStep` | the last `test.step()` that passed before the failure; absent when none did |
  | `failedStep` | the `test.step()` that failed or never ended, a nested one as `outer › inner`; absent when the test failed outside a step |
  | `error` | the first line of the error |
  | `tried` | up to 12 notes, in order: the diagnosis or why there was none, each proposed rename or `test.fixme`, each repair attempt's result |
- **Short-circuit.** When at least half of a suite of 4 or more tests is red, the story is the suite, not each
  test: nothing is diagnosed or proposed, no call is spent, and one line names the suite-level cause
  (`repair.json` → `suiteFailure: { failed, total, cause, reason }`).
- **Quarantine.** A test proposed as `test.fixme` 3 runs in a row with the same error signal and the same app diff
  (the model's wording, verdict and cause may differ between the runs) is quarantined in `runs/<id>/quarantine.json`. On later runs it is still red and still proposed as fixme,
  but it is not sent to the model; the output lists it. `QUARANTINE_AFTER=<n>` changes the 3 (`0` = never);
  `--clear-quarantine` forgets them all (or delete the file). A quarantined test that turns green, or is skipped,
  leaves the file on its own.
- **Budget.** The run summary shows the repair's calls: `Repair: 1 / 1 LLM calls … · 0 left · 2 quarantined (no
  calls)`; `repair.json` has `budget: { used, max }`.

## What changes in your files

Nothing, unless you pass `--apply-repair`. The proposal is `runs/<id>/repair.diff` (a unified diff) and
`runs/<id>/repair.json` (verdicts, renames, applied or not). With `--apply-repair` only the changed files are
written, and the renamed tests run again: the output shows `✓` / `✗` per test (`✎` = proposed, not run).

Each entry of `renames` in `repair.json` has `test`, `file`, `line`, `from`, `to`. After that second run it also has
`rerunPassed`: `true` when the test passed, `false` when it did not. The field is absent without `--apply-repair`, since
nothing ran with the new name, and when the second run has no result for the test (skipped or interrupted).

`runs/<id>/receipt.json` has the run's `cost`, see [the receipt](receipt.md#cost-and-healed-locators).

Playwright's output goes to `runs/<id>/test-results`, so your project's `test-results/` is left alone, and missing
snapshots are not written (`--update-snapshots=none`).

## Limits

- A locator call split over several lines is read up to the end of its first line.
- Tests are matched by title: two tests with the same title in one suite are not told apart.
- Only exact string literals are renamed; regular expressions and template strings with `${}` are not.
- The app diff and the red tests' errors go to the codegen model's provider. Do not use `--diff` on a repository
  whose text must not be sent there.
