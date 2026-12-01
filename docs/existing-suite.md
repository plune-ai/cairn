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

## What changes in your files

Nothing, unless you pass `--apply-repair`. The proposal is `runs/<id>/repair.diff` (a unified diff) and
`runs/<id>/repair.json` (verdicts, renames, applied or not). With `--apply-repair` only the changed files are
written, and the renamed tests run again: the output shows `✓` / `✗` per test (`✎` = proposed, not run).

Playwright's output goes to `runs/<id>/test-results`, so your project's `test-results/` is left alone, and missing
snapshots are not written (`--update-snapshots=none`).

## Limits

- A locator call split over several lines is read up to the end of its first line.
- Tests are matched by title: two tests with the same title in one suite are not told apart.
- Only exact string literals are renamed; regular expressions and template strings with `${}` are not.
- The app diff and the red tests' errors go to the codegen model's provider. Do not use `--diff` on a repository
  whose text must not be sent there.
