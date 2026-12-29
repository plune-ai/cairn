# Execution receipt

"100% green" does not say whether every test ran, or whether a passed test checked anything. The receipt does.

## Where it is

- `cairn explore`: the `receipt` key of `runs/<id>/report.json`.
- `cairn automate --validate`: the file `runs/<id>/receipt.json`, with one entry per test in `tests`. A later `automate`
  without `--validate` removes the file. Error texts and page snapshots are not in it, except why a spec file did not load.
  It also holds what `explore` keeps in `report.json` under the same names, see [below](#cost-and-healed-locators).

The key and the file are additions: `schemaVersion` of `report.json` did not change. A run that validated nothing has neither.

## What it says

| field | meaning |
|---|---|
| `verdict` | `passed`: every planned test passed in every run. `failed`: at least one test failed or was flaky. `incomplete`: none failed, but at least one did not run to a result, or nothing ran |
| `planned`, `passed`, `failed`, `incomplete` | counts of tests |
| `failures` | failed tests by class; a class with none is absent |
| `weakPasses.onRetry` | passed only after Playwright retried it (your own config may retry; Cairn's does not) |
| `weakPasses.withoutAssertion` | passed, but in at least one run made no `expect` call. Absent when assertions were not counted: your own suite runs with your own config |
| `weakPasses.withoutReadBack` | passed, but in at least one run changed data and did not look at it again (see below). Absent when that was not measured, never `0` for it |

A test is incomplete when a validation run has no result for it (the run broke off), when it was interrupted or skipped,
or when `--diff` held it back as `test.fixme`. A test you skip in your own suite counts too: with `--strict-exit` such a
suite exits `5` until the test runs or is removed. **Incomplete is never passed.**

### A write nobody read back

"Saved!" on the screen, or a `200`, says the request was accepted, not that the data is there. With `--allow-mutations`
Cairn notes what each test sends: the method, the masked URL and the time, no body and no header. A passed test counts when,
after its last write to one of the run's own origins, no page load or `GET` to that origin was answered before an `expect`
ended. A reload, or a form that redirects to the saved page, is a read; a script, a style or an image is not.

- Not writes here: beacons, CSP reports, `/cdn-cgi/rum`, signing in and out (told by the path: `/login`, `/signin`,
  `/oauth/token`, `/session`, `/logout`…), what an API flow's fixture sends, and what a test's after hooks send.
- Absent without `--allow-mutations` (the write guard blocks the writes), for your own suite, for a desktop app, and when
  the writes of a passed test could not be recorded.
- In `automate`'s `receipt.json` each test has `writeNotReadBack` when it was measured.
- It changes neither the verdict nor the exit code.

It shows the order of events, not their meaning. An `expect` after the read may check something else, and a page that polls
its server may read without the test meaning to. A search or a GraphQL query sent as a `POST` counts as a write. Writes over
WebSocket are not seen. So read the count as "look here", not as a defect.

`cairn api --scenarios` reads back too, in its own way: see the [runbook](./runbooks/run-api-cases.md).

### A spec file that did not load

A failed import or an error at the top level of a spec file stops Playwright before any test, the tests of the other files
too. Each such file is an entry of its own: `<file> did not load`, `notLoaded: true`, with the message, the file and the line in `error`. The
verdict is `incomplete`. The run summary names the file, and the repair loop gets the reason.

### Cost and healed locators

Only in `automate`'s `receipt.json`; `explore` has both keys at the top level of `report.json`. The `cost` in the
`report.json` of a run you automate is the design's, and `automate` does not touch it.

| field | meaning |
|---|---|
| `cost` | `perRole` (role, models, calls, tokens, `costUsd`), `totalTokens`, `totalCostUsd`. `costUsd` or `totalCostUsd` is `null` when it is not known: a model without a price, a paid call that reported no usage, or a call that was sent and never came back. `0` means nothing was paid |
| `healed` | the locator replacements offered to the repair that produced the kept suite: `test`, `from`, `to`, `confidence` and, when known, `rerunPassed`. Element names come from the page. Absent when there are none |
| `healed[].rerunPassed` | the test ran again after the repair: `true` passed in every run, `false` did not |

`rerunPassed` is absent when the result says nothing about the replacement: the run has no complete result for the test;
the test's own code does not show `to` in place of `from` (the repair ignored the offer, or the locator sits in a helper or
a page object); the test passed but also lost a check; or, with `--diff`, the repaired file was not kept. `true` says that
the test passed with the new locator, not that the locator is the element the case means: check it.

### Failure classes

How the test went red. Why it did is the cause of [ADR-0028](./adr/0028-failure-taxonomy-and-quarantine.md); the two do not replace each other.

| class | when |
|---|---|
| `environment` | the app was unreachable, a module or the browser is missing, the setup failed |
| `timeout` | the whole test ran out of time |
| `assertion` | an `expect` did not hold |
| `action-timeout` | one action (a click, a fill) ran out of time |
| `other` | anything else, a script error for example |

## Exit code

By default a red test does not change the exit code: `explore` and `automate` exit `0` when they did their work. With
`--strict-exit` (`automate` needs `--validate` with it):

| code | meaning |
|---|---|
| `0` | the verdict is `passed` |
| `1` | `failed`, or the command itself failed |
| `5` | `incomplete` |

Do not pass `--strict-exit` through `plune automate`: it reads any other code than `0` as "Cairn failed" and drops the generated files.
