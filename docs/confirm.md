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
| `--spec <path>` | The test: a `*.spec.ts` file, or a folder taken whole when the test imports page objects. It holds exactly one test |
| `--before-url <url>`, `--after-url <url>` | The two environments. The same address on both is refused, and so are two names of this computer with one port |
| `--repeat <n>` | Runs on each side, 3 by default, 2 at least |
| `--session <name>` | A [saved session](./sessions.md), used on both sides, so it must hold a sign-in for both addresses |
| `--channel <channel>` | Your installed browser, `chrome` for example |
| `--allow-mutations` | The test may send `POST`, `PUT`, `PATCH` and `DELETE` to both environments. Without it the write guard blocks them |

## The test

- It expects the **correct** behaviour. It is red while the bug exists.
- Check the result with `expect`. For "the button never appears" write `await expect(button).toBeVisible()`: when both
  sides fail on a click that ran out of time, a mistake in the locator looks the same, so there is no verdict.
- Cairn runs it with its own Playwright config: your fixtures and global setup are not used, and retries are off.
- It is code that runs with your rights and your environment variables. Run only a test you trust.

### Which address it opens

Cairn makes a copy of the test for each side and does not change your files. A relative address (`page.goto('/cart')`)
opens on the address of the side. A string that begins with one of the two addresses gets the address of the side. A
`goto`, a `request` call or a `baseURL` with any other address stops the command before the first run and names the line.

An address the test builds at run time, from an environment variable for example, is not seen, nor is one inside a
regular expression or one the server redirects to. When nothing in the test could be set to a side, the test does not
run and the verdict is `inconclusive`. The output says how many written addresses were set: check the number.

A query string in `--before-url` or `--after-url` is not used. A user and password in the address answer Basic Auth.

## The verdict

A side is red or green only when all its runs are. There is no majority vote.

| Before | After | Verdict | Exit code |
|---|---|---|---|
| red | green | `confirmed` | 0 |
| green | green | `not-reproduced` | 1 |
| red | red, the same failed assertion | `fix-ineffective` | 1 |
| green | red | `regressed` | 1 |
| anything else | | `inconclusive` | 5 |

Exit code 1 without a `confirm.json` means the command itself failed.

`confirmed` says that the test went from red to green between the two environments. It does not say that your change is
the cause: data, configuration or the sign-in can differ too.

| Reason of `inconclusive` | When |
|---|---|
| `unstable` | the runs of one side did not agree |
| `environment` | the application could not be reached, answered 502, 503 or 504, or the setup failed |
| `not-loaded` | the file did not load, or the run had no result for the test |
| `skipped` | the test was skipped |
| `no-assertion` | the test passed without an `expect` |
| `write-blocked` | the write guard blocked a write to one of the two addresses |
| `fails-differently` | both sides are red, with different failures |
| `reproduction-not-proven` | both sides are red, but not on an assertion |
| `address-not-bound` | no address in the test could be set to the two sides |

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
