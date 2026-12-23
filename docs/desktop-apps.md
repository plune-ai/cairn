# Desktop apps: `--app` and `--cdp`

Cairn works with a desktop app whose window is Chromium. It was tried with WebView2 (a Tauri app on Windows). Electron
apps have a Chromium window too, but were not tried yet.
Decision record: [ADR-0031](adr/0031-desktop-apps.md).

```bash
cairn observe --app notes.app.json                       # start a copy, read its window, end it
cairn observe --cdp http://127.0.0.1:9222                # read an app that already runs
cairn automate --case add-note.md --app notes.app.json --validate
```

## The app file

```json
{
  "exe": "./notes.exe",
  "env": { "NOTES_CONFIG_DIR": "{profile}" },
  "profile": "./seed"
}
```

| Key | What it is |
|---|---|
| `exe` | The program. A relative path is read from the folder of this file. |
| `args`, `env` | Its arguments and extra environment variables. `{port}` and `{profile}` in them are filled in at each start: a free debug port and a new folder. |
| `profile` | Optional: a folder with the saved data a case needs. Each new `{profile}` is a copy of it; the folder itself is not changed. |
| `startTimeout` | How long the window may take to show, in ms (default 60000). |

- **WebView2:** with no `{port}` in the file, Cairn passes the port in `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS`, as
  [Playwright describes](https://playwright.dev/docs/webview2).
- **Apps that take Chromium's own switches:** put them in `args`: `"--remote-debugging-port={port}"`.
- **Give the app its own data folder** through `{profile}`. Without it every test works on your own data, and an app
  that allows a single window may hand the start over to the one you have open.
- The app file is not copied into the run or the generated files. A value of `env` of 8 characters or more is masked in
  what `automate` sends to a model and in the errors it reports. Values in `args` are not masked, nor is a part of a
  value. Screenshots, videos, traces, Playwright's `error-context.md` and what `observe` prints are not masked at all:
  if the app shows a secret on its screen, it is there.

## What the two options do

| | `--app` | `--cdp` |
|---|---|---|
| Whose app | a copy Cairn starts and ends | one that already runs |
| `observe` | yes | yes |
| `automate --case` | yes | no: a test must not press buttons in your open app |
| Address | none needed | this computer only |

## What you get from `automate --app`

The run is that of [case to spec](case-to-spec.md), with these differences:

- The app starts once before the first model call. One that does not start costs nothing.
- `tests/desktop.fixture.ts` is written beside the spec. Each test starts its own copy of the app, so tests can run in
  parallel. The suite works without Cairn: set `CAIRN_APP_FILE` to the app file and run Playwright.
- `--url`, `--session`, `--env-file`, `--channel`, `--flows`, `--ui-checks` and `--diff` are for a page at an address and
  are refused.

## How the spec learns the app

Before the first run Cairn knows only the start screen. What a step opens shows up when a test fails on it, so each
repair attempt is given its previous code and every window seen so far, and learns about one window more. A case that goes
through four dialogs needs about four attempts: raise `MAX_REPAIR` (default 2) for such a case.

**Read a green spec before you keep it.** On one case an economy model answered a question with Cancel instead of
agreeing, dropped the check of what should open next, and the test was green. A stronger model for the `worker` role
(`CAIRN_ROLE_WORKER=provider:model`) wrote that case correctly.

## Limits

- **The write guard does not see an app's native side.** It stops the window's own POST, PUT, PATCH and DELETE requests to
  a server. A command the window sends to the app's native code passes (a Tauri app does nothing without them), and so
  does all that code does: files, processes, its own requests. Run a
  test copy with test data, never against real accounts.
- Only the window's page is in reach. Native menus, system dialogs and tray icons are not.
- The first window is used. Apps with several windows were not tried.
- On macOS and Linux, Tauri draws its window with another engine, so this way does not work there.
- Electron was not tried.
- Cairn ends the process it started. An app whose launcher starts another process and exits can stay open after the run,
  and so can any app when you stop Cairn with Ctrl+C.
