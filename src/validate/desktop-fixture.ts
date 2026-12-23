import { posix } from "node:path";
import type { GeneratedSuite } from "../codegen/schema.js";

/** The fixture module every spec of a desktop app imports (#405). */
export const DESKTOP_FIXTURE_FILE = "desktop.fixture.ts";
/** Names the app's JSON file (see `DesktopAppSchema`) to the fixture when a test runs. */
export const APP_FILE_ENV = "CAIRN_APP_FILE";

/**
 * One text for every app: what differs is read from the app's JSON file when a test runs, so no value of its `env` is
 * written into a run. It starts the app as `startDesktopApp` does, and repeats it on purpose: the user keeps the suite
 * without cairn. Its errors carry no absolute path and no text of the JSON file: they reach the report and an LLM.
 * The write guard lets `attach` of this file, and nothing else, connect to a browser (`write-guard.ts`).
 */
export const DESKTOP_FIXTURE = `// Playwright fixture for a desktop app with a Chromium window (cairn, #405). Written by cairn.
// Each test gets its own copy of the app, on a free debug port and with an empty profile folder; both are gone after it.
// ${APP_FILE_ENV} names the JSON file that describes the app: { "exe", "args", "env", "profile", "startTimeout" }. In args and env,
// {port} and {profile} are filled in at each start; "profile" is a folder each new profile is copied from. No value from that file is stored here.
import { test as base, expect, chromium, type Browser } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

interface App {
  exe: string;
  args: string[];
  env: Record<string, string>;
  profile?: string;
  startTimeout: number;
}

const START_TIMEOUT = 60_000;
const WEBVIEW2_ARGS = 'WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS';

function readApp(): App {
  const file = process.env.${APP_FILE_ENV};
  if (!file) throw new Error('${APP_FILE_ENV} is not set: give it the path of the JSON file that describes the app.');
  let app: Partial<App> | null;
  try {
    app = JSON.parse(readFileSync(file, 'utf8')) as Partial<App> | null;
  } catch {
    // The parser's own message quotes the file, and with it a value of env.
    throw new Error('${APP_FILE_ENV}: ' + basename(file) + ' cannot be read as JSON.');
  }
  if (typeof app?.exe !== 'string') throw new Error('${APP_FILE_ENV}: ' + basename(file) + ' names no "exe".');
  const from = dirname(resolve(file));
  const seed = app.profile ? { profile: resolve(from, app.profile) } : {};
  return { args: [], env: {}, startTimeout: START_TIMEOUT, ...app, ...seed, exe: resolve(from, app.exe) };
}

/** The app's own time to start, kept out of the test's timeout. A bad file is reported by the test, not here. */
const fixtureTimeout = (() => {
  try {
    return readApp().startTimeout + 60_000;
  } catch {
    return START_TIMEOUT;
  }
})();

const freePort = (): Promise<number> =>
  new Promise((ok, fail) => {
    const server = createServer().once('error', fail);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => ok(port));
    });
  });

function launch(app: App, port: number, profile: string): ChildProcess {
  const fill = (s: string): string => s.replaceAll('{port}', String(port)).replaceAll('{profile}', profile);
  const env = Object.fromEntries(Object.entries(app.env).map(([k, v]) => [k, fill(v)]));
  // With no {port} anywhere it goes to WebView2: https://playwright.dev/docs/webview2
  if (![...app.args, ...Object.values(app.env)].some((s) => s.includes('{port}'))) {
    env[WEBVIEW2_ARGS] = [env[WEBVIEW2_ARGS], '--remote-debugging-port=' + port].filter(Boolean).join(' ');
  }
  return spawn(app.exe, app.args.map(fill), { env: { ...process.env, ...env }, stdio: 'ignore' });
}

async function windowOpened(app: App, child: ChildProcess, endpoint: string): Promise<void> {
  let ended: string | undefined;
  child.once('error', (e: NodeJS.ErrnoException) => (ended = e.code ?? 'the system refused to start it'));
  child.once('exit', (code, signal) => (ended ??= 'it ended with ' + (signal ?? 'code ' + code)));
  const until = Date.now() + app.startTimeout;
  for (;;) {
    const targets = await fetch(endpoint + '/json/list', { signal: AbortSignal.timeout(2_000) })
      .then((r) => r.json() as Promise<{ type?: string }[]>)
      .catch(() => []);
    if (targets.some((t) => t.type === 'page')) return;
    if (ended !== undefined || Date.now() > until) {
      const why = ended ?? 'no window with a debug port in ' + app.startTimeout + ' ms';
      throw new Error('The app ' + basename(app.exe) + ' did not start: ' + why + '.');
    }
    await new Promise((ok) => setTimeout(ok, 200));
  }
}

async function attach(endpoint: string): Promise<Browser> {
  return await chromium.connectOverCDP(endpoint);
}

async function end(child: ChildProcess): Promise<void> {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  const gone = new Promise<void>((ok) => child.once('exit', () => ok()));
  child.kill();
  const force = setTimeout(() => child.kill('SIGKILL'), 5_000);
  await gone;
  clearTimeout(force);
}

export const test = base.extend({
  context: [
    async ({ video }, use, testInfo) => {
      const app = readApp();
      const port = await freePort();
      const endpoint = 'http://127.0.0.1:' + port;
      const profile = await mkdtemp(join(tmpdir(), 'cairn-app-'));
      let child: ChildProcess | undefined;
      let browser: Browser | undefined;
      // A worker that is stopped halfway does not reach the end of this fixture.
      const atExit = (): void => void child?.kill('SIGKILL');
      process.once('exit', atExit);
      try {
        if (app.profile) await cp(app.profile, profile, { recursive: true }); // the saved data the tests start with
        child = launch(app, port, profile);
        await windowOpened(app, child, endpoint);
        browser = await attach(endpoint);
        const context = browser.contexts()[0]!;
        const page = context.pages()[0] ?? (await context.waitForEvent('page'));

        // Playwright records no video of a window it did not open, so video: 'on' is done here. It never fails a test.
        const path = testInfo.outputPath('video.webm');
        const recording =
          (typeof video === 'string' ? video : video.mode) === 'on' &&
          (await page.screencast.start({ path }).then(() => true, () => false));

        await use(context);

        if (recording && (await page.screencast.stop().then(() => true, () => false))) {
          testInfo.attachments.push({ name: 'video', path, contentType: 'video/webm' });
        }
        await context.close(); // disconnects, and saves the trace when there is one
      } finally {
        await browser?.close().catch(() => undefined);
        if (child) await end(child);
        process.off('exit', atExit);
        // The webview lets go of its files a moment after the app ends.
        await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => undefined);
      }
    },
    { scope: 'test', timeout: fixtureTimeout },
  ],
  page: async ({ context }, use) => {
    await use(context.pages()[0]!);
  },
});

export { expect };
`;

/** An import or a re-export from Playwright, or from the fixture under whatever relative path the model gave it. */
const FROM_PLAYWRIGHT =
  /^([ \t]*)(import|export)\b([^'"]*?)\bfrom\s*(['"])(?:(?:@playwright|playwright)\/test|(?:\.{1,2}\/)+desktop\.fixture(?:\.[jt]s)?)\4[ \t]*;?/gm;

function toFixture(source: string, fixture: string): string {
  return source.replace(FROM_PLAYWRIGHT, (whole, indent: string, keyword: string, written: string) => {
    const clause = written.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "").trim();
    // a default name, a list in braces, or both; not `import type` and not `* as`
    const parts = /^(?!type\s*[{*])(?:([\w$]+)\s*,?\s*)?(?:\{([^}]*)\})?$/.exec(clause);
    if (!parts) return whole;
    const names = (parts[2] ?? "").split(",").map((n) => n.trim()).filter(Boolean);
    if (parts[1]) names.unshift(`default as ${parts[1]}`); // Playwright's default export is `test`
    const moved: string[] = [];
    const kept: string[] = [];
    for (const name of names) {
      const [, from, as] = /^(test|expect|default)(?:\s+as\s+([\w$]+))?$/.exec(name) ?? [];
      if (from === undefined) {
        kept.push(name);
        continue;
      }
      const own = from === "default" ? "test" : from;
      moved.push(as && as !== own ? `${own} as ${as}` : own);
    }
    const line = (list: string[], module: string): string[] =>
      list.length ? [`${indent}${keyword} { ${list.join(", ")} } from '${module}';`] : [];
    return [...line(moved, fixture), ...line(kept, "@playwright/test")].join("\n") || whole;
  });
}

/**
 * The suite on the desktop app: cairn's fixture in it, in place of any file of that name the model wrote, and `test` and
 * `expect` of every other file taken from it. Cairn's own fixtures too (flows, mailbox): they extend `test`, so a spec
 * that takes it from them still gets the app's window. Types, and all else, stay from `@playwright/test`.
 * ponytail: `import * as pw` and `require()` are left as written; codegen writes named imports.
 */
export function withDesktopFixture(suite: GeneratedSuite): GeneratedSuite {
  const files = suite.files
    .filter((f) => posix.normalize(f.path) !== DESKTOP_FIXTURE_FILE)
    .map((f) => {
      const module = posix.relative(posix.dirname(f.path), DESKTOP_FIXTURE_FILE.replace(/\.ts$/, ""));
      return { ...f, content: toFixture(f.content, module.startsWith(".") ? module : `./${module}`) };
    });
  return { files: [...files, { path: DESKTOP_FIXTURE_FILE, content: DESKTOP_FIXTURE }] };
}
