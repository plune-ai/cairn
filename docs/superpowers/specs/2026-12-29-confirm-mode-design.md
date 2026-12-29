---
title: "#392 Confirm mode — a reproduction fails before the fix and passes after it"
issue: "plune-ai/cairn#392"
date: 2026-12-29
status: accepted — the decisions in section 12 are settled; version 1 (section 10) is built, version 2 is not
related:
  - "ADR-0014 — versioned artifact contract"
  - "ADR-0020 — untrusted LLM verdicts and data protection"
  - "ADR-0027 — ingest an existing suite"
  - "ADR-0028 — failure taxonomy and quarantine"
  - "ADR-0030 — execution receipt"
---

# #392 Confirm mode: specification

Code references are to commit `8f15b80` (0.18.1). Version 1 is in `src/validate/confirm.ts`; the user page is `docs/confirm.md`.

## 1. Problem and goal

A bug is reported, a test reproduces it, a fix is made. Today Cairn can say "the test is green". It cannot say "this
same test was red without the fix". A test that never could fail looks the same as a proof.

`cairn confirm` runs one reproduction against the application before the change and after it, and gives one verdict.

Rules:

- **A reproduction is a normal Playwright test that expects the correct behaviour.** It is red while the bug exists and
  green when the bug is gone.
- **The same test runs on both sides.** It is copied once, before the first run, and its hash is in the result.
- **No proof is never a pass.** This is the rule of ADR-0030. When the evidence is not clear, the verdict is
  `inconclusive`.
- **No model call.** The verdict comes from the results alone, so it is repeatable and costs nothing.

Out of scope: API, MCP and desktop reproductions; writing the reproduction; repairing it; finding the commit that broke
the application (bisect); closing an issue in a tracker.

## 2. Command and inputs

Version 1 (two running environments):

```bash
cairn confirm --spec <file|dir> --before-url <url> --after-url <url> \
  [--repeat 3] [--session <name>] [--channel chrome] [--allow-mutations]
```

Version 2 (two git revisions, section 4):

```bash
cairn confirm --spec <file|dir> --app-repo <app> --before <ref> --after <ref> \
  --serve "<command>" --url <url> [--setup "<command>"] [--serve-timeout 120]
```

| Input | Meaning |
|---|---|
| `--spec` | The reproduction. A folder is taken whole, because specs written by Cairn come with page objects. It must hold exactly one test; zero or several is an error, not a verdict |
| `--before-url`, `--after-url` | The two environments. The same origin on both is an error: it would compare a thing with itself |
| `--repeat` | Runs on each side, default 3, minimum 2 |
| `--session`, `--channel`, `--allow-mutations` | As in `automate` |

The two modes cannot be mixed in one call.

### Which address the test opens

This is the most likely source of a false verdict. The specs Cairn writes hold an absolute address
(`src/prompts/local/qa-playwright-ts-writer.ts:25`), and the generated config has no `baseURL`
(`src/validate/runner.ts:51`). Run as they are, both sides would open the same server.

In version 1, for each side:

1. The config gets `use.baseURL` with the address of the side, so `page.goto('/cart')` works.
2. In the side's copy of the files, each string that starts with the origin of `--before-url` or `--after-url` gets the
   origin of that side.
3. A `goto(` or `request.<method>(` call with any other absolute origin stops the command before the first run. The
   message names the file and the line.

Limit: an address built at run time from other variables is not seen. The result states how many places were changed.
When none was changed and no relative `goto` was found, the verdict is `inconclusive` with the reason `address-not-bound`.

## 3. Flow

1. Check the inputs. Open a run folder (`ArtifactStore.openRun`, `src/artifacts/index.ts:82`).
2. Copy the reproduction to `runs/<id>/before/tests` and `runs/<id>/after/tests`. The folders stay inside the project,
   because specs find `@playwright/test` through `node_modules` (`src/validate/index.ts:123`).
3. Run the `before` side `--repeat` times, then the `after` side `--repeat` times.
4. Decide the verdict from the raw results (section 5).
5. Write `confirm.json`, print the verdict and its reason, set the exit code.

Each side has its own folder because Playwright clears its output folder on each run.

## 4. Isolation

### Version 1: two environments

The user or the CI job starts both. Cairn runs no foreign code except the reproduction. Cairn cannot know that the two
addresses run different versions, so the result records only the addresses.

Both environments must not share data that the test changes. The write guard stays on by default
(`installWriteGuard`, `src/validate/write-guard.ts:275`), so a test that writes needs `--allow-mutations`, and the
documentation must say that the user then resets the data.

### Version 2: two revisions

1. Resolve each ref to a commit first: `git rev-parse --verify --end-of-options <ref>^{commit}`. A ref that starts with
   `-` is refused, as in `readAppDiff` (`src/agent/diff-repair.ts:93`). Two refs with the same commit are an error.
2. `git worktree add --detach <temp>/<side> <commit>`, in a new temporary folder outside the application's repository.
   The user's checkout, index and stash are never touched. Uncommitted changes are not part of either side; the output
   says so when the checkout is dirty.
3. Run `--setup` there (install, build, seed), then `--serve`.
4. **One side at a time, on the same address.** This keeps a saved session valid, since `localStorage` belongs to an
   origin with its port. It also makes the address problem of section 2 go away and needs less memory.
5. Before each start the port must be free. Otherwise an old server would answer and both sides would test the same
   code. A busy port is an error.
6. Wait until the address answers or `--serve-timeout` ends. A server that ends early or does not answer gives
   `inconclusive` with the reason `app-not-started` and the side.
7. Stop the whole process tree and wait until the port is free again. On exit, on an error and on Ctrl+C: stop the
   server, then `git worktree remove --force` and `git worktree prune`.

Cairn must not link `node_modules` from the user's checkout into a worktree. A recursive removal on Windows can follow
such a link and delete the original. Each side installs its own.

Containers are not used: they would add a requirement and are not needed for the verdict.

## 5. Verdicts

### One run

| State | When |
|---|---|
| `green` | `passed`, and at least one assertion was made |
| `red` | `failed` or `timedOut`, with the class `assertion`, `timeout`, `action-timeout` or `other` |
| `none` | everything else: skipped, interrupted, missing from the report, a file that did not load, the class `environment`, a green run with no assertion, a run in which the write guard blocked a write to the target |

The class comes from `failureClassOf` (`src/validate/receipt.ts:37`). The number of assertions is already counted
(`src/validate/runner.ts:383`). Playwright's retries stay off (`src/validate/runner.ts:92`): a retry would hide the
instability that the repeats look for.

### One side

A side is `green` when every run is green, and `red` when every run is red. In any other case it is `unclear`. There is no
majority vote.

### The verdict

| before | after | verdict |
|---|---|---|
| red | green | `confirmed` |
| green | green | `not-reproduced` |
| red | red, the same failure | `fix-ineffective` |
| red | red, another failure | `inconclusive` (`fails-differently`) |
| green | red | `regressed` |
| `unclear` on any side | any | `inconclusive`, with the side and the reason |

**The same failure** means the same class, the same signal from `causeFromError` (`src/agent/failure-cause.ts:48`) and
the same first line of the error, and the same `Locator:` and `Expected` lines when there are any, without colour codes.
Received values are left out, because they often hold times or ids; so is the origin of an expected URL, because each
side has its own. When the failure is another one, the first bug may be fixed and a second one may hide behind
it, so the tool does not say that the fix has no effect.

**`fix-ineffective` needs one more check.** When both sides are red, nothing shows that the test can
pass at all: a wrong locator gives the same picture. So `fix-ineffective` needs the class `assertion` on both sides. Any
other class gives `inconclusive` (`reproduction-not-proven`). `confirmed` and `regressed` do not need this check: the
green side has shown that the test can pass.

### Reasons of `inconclusive`

`unstable`, `environment`, `not-loaded`, `skipped`, `no-assertion`, `write-blocked`, `fails-differently`,
`reproduction-not-proven`, `address-not-bound`, `app-not-started`. When several apply, all are listed. Each has one
sentence that says what to do next.

### How many repeats

The default is 3 on each side, 6 runs in total. The number is a compromise. If a bug shows in a share `p` of runs, a
side that still has the bug is green in all `n` runs with the chance `(1 - p)^n`:

| `p` | n = 2 | n = 3 | n = 5 | n = 10 |
|---|---|---|---|---|
| 0.9 | 1 % | 0.1 % | 0.001 % | ~0 |
| 0.5 | 25 % | 12.5 % | 3.1 % | 0.1 % |
| 0.2 | 64 % | 51 % | 33 % | 11 % |

The runs are taken as independent here. An intermittent bug usually makes `before` unstable, and the verdict is then
`inconclusive`, which is correct: 3 repeats cannot prove that a rare bug is gone. The message proposes a higher
`--repeat` or a test that forces the condition. The output always shows the counts, such as `before 3/3 red, after 3/3
green`, and never a percentage of confidence.

A run is not stopped early after the first unclear result, so the counts are complete.

### Known limits

- A bug that shows as HTTP 502, 503 or 504, or as an unreachable page, has the class `environment`, so it gives
  `inconclusive`.
- `confirmed` says that the test changed from red to green between the two sides. It does not say that the change in the
  code is the cause: data or configuration can differ too, mainly in version 1.

## 6. Output

`runs/<id>/confirm.json`:

```json
{
  "schemaVersion": 1,
  "verdict": "confirmed",
  "reasons": [],
  "test": "cart keeps the discount",
  "spec": { "files": ["cart.spec.ts"], "sha256": "…", "addressesChanged": 1 },
  "repeat": 3,
  "before": {
    "url": "https://old.example.com",
    "state": "red",
    "runs": [{ "status": "failed", "state": "red", "failureClass": "assertion", "assertions": 2 }]
  },
  "after": {
    "url": "https://new.example.com",
    "state": "green",
    "runs": [{ "status": "passed", "state": "green", "assertions": 3 }]
  }
}
```

(`runs` is shortened to one entry here.) Version 2 adds `ref` and `commit` to each side.

- Error texts and page snapshots are not in the file, because they can hold what the page showed. `writeReceipt`
  follows the same rule (`src/validate/receipt.ts:88`). They stay in `before/test-results` and `after/test-results`.
- User names, passwords and query strings are removed from the addresses.
- The commands of version 2 are not written: a command line can hold a secret.

| Exit code | Meaning |
|---|---|
| `0` | `confirmed` |
| `1` | `not-reproduced`, `fix-ineffective` or `regressed`; also when the command itself failed, and then there is no `confirm.json` |
| `5` | `inconclusive`, the value of `INCOMPLETE_EXIT_CODE` (`src/validate/receipt.ts:15`) |

`confirm` is a new command, so nobody depends on "red exits 0", and `--strict-exit` is not needed.

## 7. What is reused

| Need | Present code | Change |
|---|---|---|
| Run a spec once | `runSpecs`, `src/validate/runner.ts:450` | one new option, `baseURL`, passed to `configContent` (`:51`) |
| Results, load errors, missing browser | `resultsFromRunnerOutput`, `runner.ts:570`; `loadErrors`, `:546` | none |
| Class of a failure | `failureClassOf`, `src/validate/receipt.ts:37` | none |
| Signal of a failure | `causeFromError`, `src/agent/failure-cause.ts:48` | none |
| Block writes | `installWriteGuard`, `src/validate/write-guard.ts:275`; the blocked list comes through `onWriteGuard` | none |
| Run folder, safe paths | `ArtifactStore.openRun`, `src/artifacts/index.ts:82`; `resolveInside`, `src/fs/inside-dir.ts:9` | none |
| Sign-in for two environments (later) | `loadEnvironment`, `src/environment/config.ts:86`; `applyEnvironment`, `src/environment/apply.ts:60` | `CAIRN_ENV_*` overrides both files, so they must be off for `confirm` |
| Stop a process (version 2) | `reap` and `killTree`, `src/mcp-test/connect.ts:143` and `:130` | must move to a shared place; outside Windows they kill one process, not the tree |

Deliberately not reused:

- **`classifyRuns`** (`src/validate/index.ts:48`). It answers another question. A test with one red run and two missing
  runs is `failed` there, and the class is taken from the first red run only. A verdict needs the state of every run.
  A small pure function, `confirmVerdict(before, after)`, reads the raw results.
- **`runUserSuite`** (`runner.ts:620`). The user's config owns its `baseURL`, `webServer`, retries and global setup, there
  is no write guard, and assertions are not counted. See decision D3.
- **Quarantine** (`failure-cause.ts:120`). It remembers earlier runs. A verdict must depend only on this run, so `confirm`
  neither reads nor writes `quarantine.json`. It also ignores the suite short-circuit, which starts at 4 tests.
- **Repair.** Changing the test between the sides would break the main rule of section 1.

## 8. Security

Version 1 adds one risk to what `automate --validate` has today: with `--allow-mutations` the test writes to two
environments instead of one. The reproduction itself is code that runs with the user's rights, so its source must be
trusted.

Version 2 runs the application's code of another revision. That code can do all that the user can do. The rules:

1. **Only on an explicit call.** The commands come from the command line, never from a file of the checked-out revision
   and never from a model.
2. **A small environment.** The CLI loads `.env` into `process.env` (`src/cli/index.ts:9`), so the model keys are there.
   `--setup` and `--serve` get only a short list (`PATH`, the home and temporary folders, the locale, the system
   variables Windows needs) and the names given with `--pass-env <NAME>`. Note that `runSpecs` today gives the full
   environment to the test process (`runner.ts:465`); `confirm` should give it the short list too.
3. **No git hooks.** `git worktree add` runs the `post-checkout` hook
   ([githooks](https://git-scm.com/docs/githooks#_post_checkout)). Cairn runs git with `core.hooksPath` set to an empty
   folder. Submodules are not fetched.
4. **No shell for git.** Git gets an argument list. `--setup` and `--serve` are shell commands on purpose, since the user
   types them.
5. **Local address only.** `--url` in version 2 must be a loopback address. A server that listens on all interfaces is
   the user's choice, and the documentation warns about it.
6. **Not for pull requests from forks.** The documentation must say: never run this mode on a fork's revision in a job
   that has secrets, `pull_request_target` included. The environment list lowers the risk but is no sandbox: the code
   can still read files.
7. **Removal only of what Cairn made.** The temporary folder is created in the same call, and its path is checked before
   it is removed.

## 9. Tests

Unit, `confirmVerdict` (pure, no browser):

- every row of the verdict table;
- one flaky run on each side gives `inconclusive`; two of three green runs are never `confirmed`;
- one red and two missing runs give `inconclusive`;
- green with no assertion never gives `confirmed` or `not-reproduced`;
- red on both sides with a locator timeout gives `reproduction-not-proven`, not `fix-ineffective`;
- the same assertion with another received value is the same failure; another locator is not;
- a blocked write gives `write-blocked`, though the run is red.

Unit, inputs: the same origin twice; no test and two tests in `--spec`; both origins replaced; a third origin in `goto(`
refused with file and line; credentials removed from the addresses in `confirm.json`.

Integration, with the fixture server the runner tests already use (`tests/fixtures/server.ts`): two servers in the test
process, one with the bug and one without. `confirmed`, `not-reproduced` (fixed twice), `fix-ineffective` (broken twice)
and `regressed` (swapped). The swapped case also proves that each side opens its own server.

Version 2: a temporary git repository with two commits and a server of a few lines. The checkout is unchanged after the
run; no worktree and no process is left after success, an error and an interrupt; a `post-checkout` hook does not run; a
model key in the environment is not visible to `--serve`; a busy port is refused.

Each rule of section 5 gets one mutation check: break the rule, see a test go red.

## 10. Smallest first version

Version 1 only: one test, two addresses, `--repeat`, `--session`, `--channel`, `--allow-mutations`, `confirm.json`, exit
codes and one documentation page. The parts are one new module with the pure verdict function and the flow, one new
option in `runSpecs`, one command in `src/cli/index.ts`.

It gives the full set of verdicts and runs no foreign application code. A user who has two revisions can already use it:
make two worktrees, start two servers, give two addresses.

Where version 1 is more exact than the text above:

- Two names of this computer with one port (`localhost`, `127.0.0.0/8`, `0.0.0.0`, `[::1]`, `[::]`) count as the same
  origin, and so does a host with a dot at its end.
- A path in `--before-url` or `--after-url` is an error: a written address gets the origin of the side only.
- A folder given as `--spec` is copied without dot entries, the runs folder and `node_modules`.
- A test can turn retries on itself. A pass after a failed attempt then is `none`, with the reason `unstable`.
- The status of the last page the test opened is recorded. When the test failed and it is 502, 503 or 504, the reason is
  `environment`.
- A `baseURL:` in the test with a third origin stops the command, as `goto(` does.
- With `address-not-bound` the test does not run: the verdict is known, and the address it would open is not.
- The number of tests is checked with one `--list` pass on the `before` copy, so several tests never run.
- An entry of `reasons` is `{ "reason": "unstable", "side": "before" }`, without `side` when it is about both. A run that
  is no evidence has a `reason` too.
- `app-not-started` belongs to version 2. In version 1 an address that does not answer gives `environment`.
- The test process keeps the full environment. The short list of section 8 comes with version 2 and its `--pass-env`.
- The run folder is `runs/confirm-<id>`, made without `openRun`, which would add an empty `tests/`.

## 11. Later steps

1. Version 2, the two revisions.
2. Two environment files with their own sign-in (`--before-env-file`, `--after-env-file`).
3. A link from `confirm.json` to the case it confirms (`stableId`), so that a test management system can close the case
   with the proof.
4. API reproductions.

## 12. Decisions

Settled on 2026-12-29 as recommended.

| # | Question | Decision and reason |
|---|---|---|
| D1 | Which mode is first? | **Two addresses.** All verdicts work, with no process control, no install step and no foreign code. The revisions come second on the same verdict function |
| D2 | Default number of repeats | **3 on each side.** 2 lets through a quarter of the bugs that show in half of the runs; 5 makes each check 10 runs. The user can raise it |
| D3 | Whose Playwright config? | **Cairn's.** It is the same on both sides, retries are off, the write guard works and assertions are counted. Cost: a test that needs the user's fixtures or global setup may not run. Add the user's config when someone needs it |
| D4 | Both sides red, but in different ways | **`inconclusive`.** `fix-ineffective` would be a claim about a fix that may have worked |
| D5 | Both sides red on a locator timeout | **`inconclusive`.** A mistake in the test looks the same. Cost: a bug "the button never appears" needs `expect(locator).toBeVisible()` in the test |
| D6 | One test or several? | **One.** Several tests need a rule for a mixed result, and one bug has one reproduction |
| D7 | Where does the result live? | **`confirm.json` only, at first.** ADR-0014 makes `report.json` a public contract, and a new `mode` there touches its readers. Add it together with step 3 of section 11 |
| D8 | Exit code of `regressed` and the others | **`1` for all three clear negatives.** The verdict is in the file; a code for each would be a contract nobody has asked for |
| D9 | A side that is partly red (an intermittent bug) | **`inconclusive`.** A statistical comparison needs many more runs and a threshold to argue about. Revisit when real cases come |

The verdict names come from the issue. The issue takes them from the `9l confirm` command of another tool; its
documentation of these names was not found on 2026-12-29, so the definitions in section 5 are this document's own.
