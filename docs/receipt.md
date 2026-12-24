# Execution receipt

"100% green" does not say whether every test ran, or whether a passed test checked anything. The receipt does.

## Where it is

- `cairn explore`: the `receipt` key of `runs/<id>/report.json`.
- `cairn automate --validate`: the file `runs/<id>/receipt.json`, with one entry per test in `tests`. A later `automate`
  without `--validate` removes the file. Error texts and page snapshots are not in it, except why a spec file did not load.

The key and the file are additions: `schemaVersion` of `report.json` did not change. A run that validated nothing has neither.

## What it says

| field | meaning |
|---|---|
| `verdict` | `passed`: every planned test passed in every run. `failed`: at least one test failed or was flaky. `incomplete`: none failed, but at least one did not run to a result, or nothing ran |
| `planned`, `passed`, `failed`, `incomplete` | counts of tests |
| `failures` | failed tests by class; a class with none is absent |
| `weakPasses.onRetry` | passed only after Playwright retried it (your own config may retry; Cairn's does not) |
| `weakPasses.withoutAssertion` | passed, but in at least one run made no `expect` call. Absent when assertions were not counted: your own suite runs with your own config |

A test is incomplete when a validation run has no result for it (the run broke off), when it was interrupted or skipped,
or when `--diff` held it back as `test.fixme`. A test you skip in your own suite counts too: with `--strict-exit` such a
suite exits `5` until the test runs or is removed. **Incomplete is never passed.**

### A spec file that did not load

A failed import or an error at the top level of a spec file stops Playwright before any test, the tests of the other files
too. Each such file is an entry of its own: `<file> did not load`, `notLoaded: true`, with the message, the file and the line in `error`. The
verdict is `incomplete`. The run summary names the file, and the repair loop gets the reason.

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
