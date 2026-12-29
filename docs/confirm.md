# Confirm a fix

`cairn confirm` runs one test that reproduces a bug against the application before a change and after it. It says
whether the same test was red without the change and is green with it. No model is called.

```bash
cairn confirm --spec cart-discount.spec.ts \
  --before-url https://old.staging.example.com --after-url https://new.staging.example.com
```

You start both environments. Cairn cannot know which version runs where: it records the two addresses only. To compare
two revisions, make two git worktrees, start two servers and give their addresses.

| Option | Meaning |
|---|---|
| `--spec <path>` | The test: a `*.spec.ts` file, or a folder when the test imports page objects ([what is copied](#what-is-copied-of-a-folder)). It holds exactly one test |
| `--before-url <url>`, `--after-url <url>` | The two environments. Scheme, host and port only: a path is refused. The same address on both is refused, and so are two names of this computer with one port: `localhost`, `127.x.x.x`, `0.0.0.0`, `[::1]`, `[::]` |
| `--repeat <n>` | Runs on each side, 3 by default, 2 at least |
| `--session <name>` | A [saved session](./sessions.md), used on both sides, so it must hold a sign-in for both addresses |
| `--channel <channel>` | Your installed browser, `chrome` for example |
| `--allow-mutations` | The test may send `POST`, `PUT`, `PATCH` and `DELETE` to both environments. Without it the write guard blocks them |

## The test

- It expects the **correct** behaviour. It is red while the bug exists.
- Check the result with `expect`. For "the button never appears" write `await expect(button).toBeVisible()`: when both
  sides fail on a click that ran out of time, a mistake in the locator looks the same, so there is no verdict.
- Cairn runs it with its own Playwright config: your fixtures and global setup are not used, and retries are off. When
  the test turns them on itself (`test.describe.configure({ retries: 2 })`), a pass after a failed attempt is no
  evidence, and a run whose every attempt failed is red.
- It is code that runs with your rights and your environment variables. Run only a test you trust.

### Which address it opens

Cairn makes a copy of the test for each side and does not change your files. A relative address (`page.goto('/cart')`)
opens on the address of the side. A string that begins with one of the two addresses gets the address of the side. A
`goto`, a `request` call or a `baseURL` with any other address stops the command before the first run and names the line.

An address the test builds at run time, from an environment variable for example, is not seen, nor is one inside a
regular expression or one the server redirects to. When nothing in the test could be set to a side, the test does not
run and the verdict is `inconclusive`. The output says how many written addresses were set: check the number.

`--before-url` and `--after-url` hold no path, because a written address keeps its own. For an application under a path,
write the path in the test: `page.goto('/app/cart')`. A query string in them is not used. A user and password in the
address answer Basic Auth of that scheme, host and port only; another server that asks for a password does not get them.

### What is copied of a folder

The copies stay in the run folder, which is often uploaded from CI. So of a folder Cairn does not copy:

- files and folders whose name begins with a dot, at any depth: `.env`, `.auth/` with saved sessions, `.git/`;
- the folder Cairn writes its runs into, `runs/` of the current directory;
- `node_modules`.

The output and `confirm.json` (`spec.leftOut`) name what was left out, except `node_modules`. A test that reads or
imports such a file fails: give the file another name or place, or pass the value in an environment variable. For a
saved session use `--session`. Every other file is copied, so keep no secrets in them.

## The verdict

A side is red or green only when all its runs are. There is no majority vote.

| Before | After | Verdict | Exit code |
|---|---|---|---|
| red | green | `confirmed` | 0 |
| green | green | `not-reproduced` | 1 |
| red | red, the same failed assertion (see [below](#the-same-failure)) | `fix-ineffective` | 1 |
| green | red | `regressed` | 1 |
| anything else | | `inconclusive` | 5 |

Exit code 1 without a `confirm.json` means the command itself failed.

`confirmed` says that the test went from red to green between the two environments. It does not say that your change is
the cause: data, configuration or the sign-in can differ too.

| Reason of `inconclusive` | When |
|---|---|
| `unstable` | the runs of one side did not agree, or a run passed only after a failed attempt |
| `environment` | the application could not be reached, the setup failed, or the test failed and the last page it opened, or its error, shows 502, 503 or 504 |
| `not-loaded` | the file did not load, or the run had no result for the test |
| `skipped` | the test was skipped |
| `no-assertion` | the test passed without an `expect` |
| `write-blocked` | the write guard blocked a write to one of the two addresses |
| `fails-differently` | both sides are red, with different failures |
| `reproduction-not-proven` | both sides are red, but not on an assertion |
| `address-not-bound` | no address in the test could be set to the two sides |

A test that passes on a page with status 502, 503 or 504, because it expects one, is green as any other. When it fails
there, the reason is `environment`. For a call of `request` only the error is read, so assert the status of the response:
`expect(response.status()).toBe(200)`.

### The same failure

Two failures are the same when their class, the first line of the error, the locator and the expected value agree. The
received value and the address of the side are left out. Two different assertions that have no locator and expect the
same value, `expect(a).toBe(1)` and `expect(b).toBe(1)`, still look the same. Give each its own message:
`expect(a, 'items in the cart').toBe(1)`.

### Repeats

Three runs do not prove that a rare bug is gone. A bug that shows in half of the runs is missed by three green runs once
in eight times. Give a higher `--repeat`, or write a test that forces the condition.

### Writes

- With `--allow-mutations` the test changes data on both environments, on each run. They must not share that data, and
  you reset it afterwards.
- Beacons that a page sends to its own address count as blocked writes too, so such a page needs `--allow-mutations`.
- Writes to any other address, an API on another host for example, are blocked and only named in the output. When the
  page needs them, both sides can be red for that reason: read the output before you trust `fix-ineffective`.

## What it writes

```
runs/confirm-<id>/
├─ confirm.json        the verdict, the reasons, the hash of the test, each run
├─ before/             the side's copy of the test and Playwright's files of its last run
└─ after/
```

`confirm.json` holds no error text and no page snapshot, because they can quote what the page showed: they are in
`before/test-results` and `after/test-results`. Users, passwords and query strings are left out of the addresses, and
known secrets are masked in the output and in the file.
