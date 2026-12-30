# Case to spec: `cairn automate --case`

A person writes the scenario; Cairn writes the Playwright spec. Each step of the case becomes one
`test.step()` with the step's text as its title, so the run report reads like the case.
Decision record: [ADR-0024](adr/0024-case-to-spec-automate-case.md).

```bash
cairn automate --case cases/login.md --repo . --validate --session myapp
```

## The case file

The same Markdown as Cairn's own case files: front matter + body. Two styles.

**Free-form** (default):

```markdown
---
id: LOGIN-1
title: Sign in with valid credentials
url: https://app.example.com/login
seed: tests/seed.spec.ts        # optional
---
## Preconditions
- A demo user exists

## Steps
1. Open the login page
2. Fill in the e-mail and the password of the demo user
3. Press "Sign in"

## Expected Result
- The dashboard is shown
```

Steps may be numbered or bulleted; items indented under a step are its details (`Fill the form (email; password)`), not steps. The Playwright test-agents plan labels (`**Steps:**`,
`**Expected Results:**`) are read too.

**Gherkin** (`style: gherkin`, or `Given/When/Then` lines in a ```` ```gherkin ```` block or after `Scenario:` when
there is no `## Steps` list; a free case whose precondition reads «Given …» stays free): every `Given/When/Then/And/But` line is a step; `Then` and the `And`/`But` lines after it are also
the expected result. The title comes from `Scenario:` when the front matter has none.

A case with no steps, an unknown `style:`, or a manual case (`execution: manual`, an `MTC-…` id) is refused before any
model call. A case file with another extension (`.feature`) is kept in the run as `.md`.

## Options

| Option | What it does |
|---|---|
| `--url <u>` / `--env-file <f>` | The page the case starts on. Without them, the case's `url:` is used. |
| `--repo <dir>` | The target repository. Files under `pages/`, `page-objects/`, `steps/`, `fixtures/`, `support/`, `helpers/`, or named `*.page.ts`, `*.steps.ts`, `fixtures.ts`, are read (never run) and listed to the generator: exported classes with their public methods, exported functions, Cucumber step definitions. The spec imports and calls them instead of writing its own locators. When a `playwright.config.*` sits at the repo root (a config in a subfolder or above the repo is not used), the spec is written to its `testDir`. |
| `--recording <file>` | A browser recording of the case's steps (the Plune browser extension's recording context, `schemaVersion: 1`). Each step's page route, page variant, shared component and recorded locator go to the generator, which lays the code out as one Page Object per route and takes locators from the recording. With `--run`, `<run>/recording.json` is read when present. A file that does not match is left out with a warning. |
| `--seed <file>` | The seed spec that sets up the environment (auth, fixtures, data). The spec follows its imports and fixtures and does not repeat its setup. A `seed:` named in the case must sit inside `--repo` (else the current folder), since its text goes to the model. |
| `--validate`, `--session`, `--screencast`, … | As for `automate --run`: run the spec, repair it, keep the best. |

## What you get

- The spec, starting with the Playwright test-agents headers:
  ```ts
  // spec: cases/login.md
  // seed: tests/seed.spec.ts
  ```
  Paths are relative to `--repo` (else to the current folder).
- With `--validate`, Cairn first opens the page and the screens it leads to, up to 8, and writes the test with the names
  and list options it finds there. The log line is `screens — read N`. It only opens pages; see `SECURITY.md` for what
  reaches the model provider.
- `runs/<id>/step-map.json`: each case step and the `test.step()` that carries it, checked in the
  generated code. The same list is printed (`✓` / `✗`). Steps are matched in order: a repeated step needs
  its own `test.step()`. With `--validate`, a spec that lost a step is repaired before it runs, as a code error
  (it could otherwise pass).
- The LLM-call budget and cost in the run summary (`LLM calls: used / max`).
- `runs/<id>/report.json` with `mode: "case"`, and the case file as written in `runs/<id>/testcases/`.

## Limits

- With `--validate` and `--repo`, the spec is run from `runs/<id>/tests/` with its imports of repo
  files re-pointed there. A page object that pulls in its own copy of `@playwright/test` may not load
  in that run; the spec written into the repo is not affected.
- When a delivered spec later goes red, `cairn automate --run <id> --validate --diff <base>` re-runs it and reads
  the app's `git diff <base>..HEAD` first (`--app-repo <dir>`, default the current folder): drift is repaired,
  an intended change or a doubt becomes `test.fixme` with a diagnosis naming the diff hunk. The proposal is
  `runs/<id>/repair.diff`; `--apply-repair` writes it to the spec. See ADR-0025.
