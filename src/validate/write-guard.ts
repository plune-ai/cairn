import { readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { FLOW_FIXTURE_FILE } from "../api/flows.js";
import { V, caseFlips, changesServer, decoded, recordedPath, recordedUrl, secretShaped } from "../browser/click-effect.js";
import { DESKTOP_FIXTURE_FILE } from "./desktop-fixture.js";

/**
 * #285: observe's write guard for the validation run. Validation is a `playwright test` process of its own, so the guard
 * reaches it as a module: the run's tsconfig maps `@playwright/test`, `playwright/test`, `playwright` and `playwright-core` to it; every generated
 * spec (and the API flows fixture) imports the first. It is `@playwright/test` with these fixtures added:
 * - every browser a test gets (the worker's own, one a spec launches in a `browser` fixture of its own, or the desktop app
 *   the desktop fixture attaches to) has a Fetch interception on the browser itself, as observe's press browser: every request that changes the server (`changesServer`) is aborted, on every origin, from any page, popup, frame or worker;
 * - the `request` fixture and each test context's `request` (which `page.request` and `route.fetch()` use) refuse the
 *   same requests before sending them;
 * - after each test, a write it sent to a guarded origin (the target's, the studied pages', the API's) fails it, with
 *   the method and URL. One to any other origin (analytics, say), a beacon or CSP report to any origin, and the
 *   page's own post to a CDN analytics path (`OWN_PATHS`: `/cdn-cgi/rum`) fails
 *   nothing: it was aborted, and a test that needed it fails on its own assertions. A test runs alone in its worker, so what its worker blocked while it ran is its own.
 * Each block goes into `log` as it happens, with a line per worker the guard loaded in (`runSpecs` fails a run in which a
 * test ran where it did not). The re-exported `chromium`, `firefox` and `webkit` refuse to launch or connect. The
 * `playwright` fixture's own types, which Playwright's `browser` fixture uses, give a guarded browser from launch() and
 * connect() and refuse every other way to one. The one exception is the desktop fixture's `attach` (#405), whose browser is guarded
 * before the fixture has it.
 * `request.newContext()` (the export, and the `playwright` fixture's `playwright.request`) gives guarded API contexts too,
 * but to the API flows fixture's sign-in, whose login POST is by design (see `signInOfFlows`).
 * Not covered: a context a spec makes with `browser.newContext()` (its `request`, its pages' `page.request` and
 * `route.fetch()`; its pages' browser traffic is covered), WebSocket messages, a browser that a desktop app's spec opens with
 * another copy of Playwright,
 * a GET that changes the server, and of a desktop app: what it sends before the fixture attaches, what a worker it started
 * before that sends, its native code's requests and the page's commands to that code, and Background Fetch, which only our
 * own launch arguments turn off.
 */
function guardModule(pwTest: string, origins: string[], log: string, flowsFixture: string | undefined, desktopFixture: string | undefined): string {
  return `// Written by cairn for one validation run (#285): '@playwright/test' with the write guard on.
const pw = require(${JSON.stringify(pwTest)});
const { appendFileSync } = require('node:fs');
const ORIGINS = ${JSON.stringify(origins)};
const LOG = ${JSON.stringify(log)};
const V = ${JSON.stringify(V)};
const caseFlips = ${caseFlips.toString()};
const secretShaped = ${secretShaped.toString()};
const decoded = ${decoded.toString()};
const recordedPath = ${recordedPath.toString()};
const recordedUrl = ${recordedUrl.toString()};
const changesServer = ${changesServer.toString()};
const originOf = (url) => { try { return new URL(url).origin; } catch { return undefined; } };
// a URL that does not parse (a relative one) counts as the target's
const ours = (url) => { const o = originOf(url); return o === undefined || ORIGINS.length === 0 || ORIGINS.includes(o); };
const note = (line) => { try { appendFileSync(LOG, line + '\\n'); } catch {} };
/**
 * Record one blocked write: the target's go to the test that sent them (unless \`fails\` is false); the rest are only
 * logged, by origin.
 */
const block = (sent, method, url, fails = true) => {
  const m = String(method).toUpperCase();
  if (ours(url)) {
    const named = m + ' ' + recordedUrl(String(url));
    note('T ' + named);
    if (fails) sent.push(named);
    return named;
  }
  note('O ' + m + ' ' + originOf(url));
  return m + ' ' + originOf(url);
};
const failure = (named) => new Error('The write guard blocked ' + named + ': validation sends no writes unless the run allows them (--allow-mutations).');
/** A beacon (sendBeacon, <a ping>) or a CSP report: the page sends it on its own, so it is aborted and logged, and fails no test. */
const SENT_ON_ITS_OWN = new Set(['Ping', 'CSPViolationReport']);
/**
 * #399: analytics a CDN puts into the page, which posts it on its own as an ordinary fetch or XHR (Cloudflare Web
 * Analytics: /cdn-cgi/rum). The browser's request to these paths is aborted and logged, and fails no test, as a beacon.
 */
const OWN_PATHS = ['/cdn-cgi/rum'];
const ownBeacon = (url) => { try { const p = new URL(url).pathname; return OWN_PATHS.some((x) => p === x || p.startsWith(x + '/')); } catch { return false; } };
const SENDS = { post: 'POST', put: 'PUT', patch: 'PATCH', delete: 'DELETE' };
/** An API request context that refuses writes; reads, and everything else, go to it unchanged. */
const guardedRequest = (ctx, sent) => new Proxy(ctx, {
  get(target, key) {
    const value = Reflect.get(target, key);
    if (typeof value !== 'function') return value;
    // bound to the context itself, so a read's own fetch() inside Playwright is not checked (and keeps its call name)
    if (!(Object.hasOwn(SENDS, key) || key === 'fetch' || key === '_innerFetch')) return value.bind(target);
    return (...args) => {
      let method, url;
      if (key === '_innerFetch') { // route.fetch() calls it on the context's request
        const o = args[0] ?? {};
        method = o.method || o.request?.method() || 'GET';
        url = o.url ?? o.request?.url();
      } else {
        const req = typeof args[0] === 'string' ? undefined : args[0];
        method = key === 'fetch' ? (args[1]?.method ?? req?.method?.() ?? 'GET') : SENDS[key];
        url = req?.url ? req.url() : String(args[0]);
      }
      if (changesServer(method)) return Promise.reject(failure(block(sent, method, url)));
      // called as a method: Playwright names the call in its errors after the frame that made it (not \`apply\`)
      return target[key](...args);
    };
  },
});
/** What this worker blocked on a guarded origin since its current test began. */
const SENT = [];
const norm = (s) => String(s).split(String.fromCharCode(92)).join('/').toLowerCase();
const SELF = norm(__filename);
/** The flows fixture cairn wrote into this run (--flows), or null: a file of that name the run did not write is no exemption. */
const FLOWS_FIXTURE = ${ownFile(flowsFixture)};
/** The same for the desktop app's fixture (#405). */
const DESKTOP_FIXTURE = ${ownFile(desktopFixture)};
const { fileURLToPath } = require('node:url');
/** The file a stack frame names, as a path: an ES module's frame names a file:// URL, percent-encoded. */
const frameFile = (line) => {
  const m = /\\((.*):\\d+:\\d+\\)$/.exec(line) || /at (.*):\\d+:\\d+$/.exec(line);
  if (!m) return undefined;
  try { return norm(m[1].startsWith('file:') ? fileURLToPath(m[1]) : m[1]); } catch { return undefined; }
};
/** Whether the call being made comes straight from the function \`name\` of \`file\`, a fixture cairn wrote. */
const calledFrom = (file, name) => {
  if (file === null) return false;
  const caller = String(new Error().stack).split('\\n').slice(1).find((l) => frameFile(l) !== SELF);
  return caller !== undefined && new RegExp('^\\\\s*at (?:async )?' + name + ' \\\\(').test(caller) && frameFile(caller) === file;
};
/**
 * The API flows fixture's sign-in (#230) sends its login POST by design: a context made by that function of that file
 * is the one that stays unguarded. Every other caller (a spec, a helper, the fixture's data flows) gets a guarded one.
 */
const signInOfFlows = () => calledFrom(FLOWS_FIXTURE, 'signIn');
// One object: the export \`request\`, the \`playwright\` fixture's \`playwright.request\` and the one the request fixture uses.
const newContext = pw.request.newContext.bind(pw.request);
pw.request.newContext = (...args) => {
  const exempt = signInOfFlows();
  return newContext(...args).then((ctx) => (exempt ? ctx : guardedRequest(ctx, SENT)));
};
/**
 * #405: a Tauri window on WebView2 sends its commands to the app's own native part as POSTs to this address, which the
 * webview answers itself: no server gets them, and an app whose commands are stopped does nothing at all.
 */
const TAURI_COMMAND = /^https?:\\/\\/ipc\\.localhost\\//;
/** Every request the session sees stops here; a write goes no further. \`app\`: the window is a desktop app's. */
const guardSession = async (cdp, app) => {
  cdp.on('Fetch.requestPaused', ({ requestId, request, resourceType }) => {
    if (!changesServer(request.method) || (app && TAURI_COMMAND.test(request.url))) {
      cdp.send('Fetch.continueRequest', { requestId }).catch(() => undefined);
      return;
    }
    block(SENT, request.method, request.url, !SENT_ON_ITS_OWN.has(resourceType) && !ownBeacon(request.url));
    // "Aborted" (net::ERR_ABORTED): a stopped form post leaves the page where it was, with no error page over it
    cdp.send('Fetch.failRequest', { requestId, errorReason: 'Aborted' }).catch(() => undefined);
  });
  await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
};
/**
 * The session on the browser itself sees every page, popup, frame and worker that opens after it. A window that is open
 * already (a desktop app's) keeps the network connection it opened with, so each of its frames gets a session too.
 */
const GUARDED = new WeakSet();
const guardBrowser = async (browser, app) => {
  if (GUARDED.has(browser)) return;
  GUARDED.add(browser);
  await guardSession(await browser.newBrowserCDPSession(), app);
  for (const context of browser.contexts()) {
    for (const page of context.pages()) {
      await guardSession(await context.newCDPSession(page), app);
      for (const frame of page.frames().slice(1)) {
        const own = await context.newCDPSession(frame).catch(() => undefined); // a frame of the page's own process has none
        if (own) await guardSession(own, app);
      }
    }
  }
};
/** A page takes its context's request when it opens (page.request), and route.fetch() goes through it too. */
const guardContext = (context) => {
  context.request = guardedRequest(context.request, SENT);
  for (const page of context.pages()) page.request = context.request; // an app's window is open already
};
/** A browser with the guard on, or none at all. \`app\`: the desktop fixture's connection (#405). */
const guarded = async (open, app) => {
  const browser = await open();
  try {
    await guardBrowser(browser, app);
    browser.contexts().forEach(guardContext);
    return browser;
  } catch (e) {
    await browser.close().catch(() => undefined);
    throw e;
  }
};
const refusal = (type, key) => Promise.reject(new Error('The write guard refuses ' + type.name() + '.' + key + '() in validation: a browser of the spec\\'s own would send writes unchecked. Use the page and context fixtures.'));
/**
 * One object: the export and the \`playwright\` fixture's type, which Playwright's own \`browser\` fixture launches from. So the
 * guard is on every browser as it opens, whichever fixture opens it.
 */
const attachApp = pw.chromium.connectOverCDP.bind(pw.chromium);
for (const type of [pw.chromium, pw.firefox, pw.webkit]) {
  for (const key of ['launch', 'connect']) {
    const open = type[key].bind(type);
    type[key] = (...args) => guarded(() => open(...args), false);
  }
  for (const key of ['launchPersistentContext', 'launchServer', 'connectOverCDP']) type[key] = () => refusal(type, key);
}
const test = pw.test.extend({
  ${desktopFixture === undefined
    ? `// The browser the tests get in the end, too: a \`browser\` fixture may open it with another copy of Playwright.
  cairnWriteGuard: [async ({ browser }, use, workerInfo) => {
    await guardBrowser(browser, false);`
    : "cairnWriteGuard: [async ({}, use, workerInfo) => {"}
    note('W ' + workerInfo.workerIndex);
    await use(SENT);
  }, { scope: 'worker', auto: true }],
  cairnWriteCheck: [async ({ cairnWriteGuard }, use) => {
    cairnWriteGuard.length = 0;
    await use();
    const mine = [...new Set(cairnWriteGuard.splice(0))];
    if (mine.length > 0) throw failure(mine.join(', '));
  }, { auto: true }],
  request: async ({ request, cairnWriteGuard }, use) => {
    await use(guardedRequest(request, cairnWriteGuard));
  },
  context: async ({ context }, use) => {
    guardContext(context);
    await use(context);
  },
});
const unguarded = (type) => new Proxy(type, {
  get(target, key) {
    const value = Reflect.get(target, key);
    if (typeof key === 'string' && /^(launch|connect)/.test(key)) {
      return (...args) => key === 'connectOverCDP' && calledFrom(DESKTOP_FIXTURE, 'attach') ? guarded(() => attachApp(...args), true) : refusal(target, key);
    }
    return typeof value === 'function' ? value.bind(target) : value;
  },
});
Object.defineProperty(exports, '__esModule', { value: true });
${exportNames(pwTest).map((k) => `exports.${k} = pw.${k};`).join("\n")}
exports.chromium = unguarded(pw.chromium);
exports.firefox = unguarded(pw.firefox);
exports.webkit = unguarded(pw.webkit);
exports.test = test;
exports.default = test;
`;
}

/** A fixture cairn wrote into the run, as the guard compares a stack frame's path with it; `null` when it wrote none. */
const ownFile = (path: string | undefined): string => (path === undefined ? "null" : JSON.stringify(path.split("\\").join("/").toLowerCase()));

/**
 * `@playwright/test`'s own export names, each written out: a spec run as an ES module finds a CommonJS module's names
 * only where they stand as `exports.name =`.
 */
function exportNames(pwTest: string): string[] {
  const own = new Set(["test", "default", "chromium", "firefox", "webkit"]);
  return Object.keys(createRequire(import.meta.url)(pwTest) as object).filter((k) => !own.has(k) && /^[A-Za-z_$][\w$]*$/.test(k));
}

/** What a validation run's guard saw. */
export interface GuardRecord {
  /** Each write blocked on a guarded origin, `METHOD url` as a report shows a URL, once. */
  blocked: string[];
  /** Writes aborted on any other origin: by origin, the methods and how many. */
  otherOrigins: Map<string, { methods: Set<string>; count: number }>;
  /** The workers (Playwright's `workerIndex`) the guard loaded in. */
  workers: Set<number>;
}

export interface InstalledGuard {
  /** The tsconfig the run's Playwright config names. */
  tsconfig: string;
  /** What the run's guard saw; its log is gone after. */
  read(): Promise<GuardRecord>;
}

/**
 * Write the guard into the run (`runDir` absolute); `origins` empty guards every origin. `flows`: cairn wrote the API flows
 * fixture into this run, whose sign-in is then the one caller exempt. `desktop`: the desktop app's fixture (#405), the one
 * caller that may connect to a browser.
 */
export async function installWriteGuard(runDir: string, origins: string[], pwTest: string, flows = false, desktop = false): Promise<InstalledGuard> {
  const module = join(runDir, "write-guard.cjs");
  const tsconfig = join(runDir, "write-guard.tsconfig.json");
  const log = join(runDir, "write-guard.log");
  await rm(log, { force: true });
  const guarded = [...new Set(origins.map((o) => new URL(o).origin))];
  const fixture = (written: boolean, file: string): string | undefined => (written ? join(runDir, "tests", file) : undefined);
  await writeFile(module, guardModule(pwTest, guarded, log, fixture(flows, FLOW_FIXTURE_FILE), fixture(desktop, DESKTOP_FIXTURE_FILE)), "utf8");
  // Exact keys: Playwright maps only these specifiers, and never inside node_modules, so the guard's own require stays real.
  // The guard exports all that \`playwright\` and \`playwright-core\` do, so a spec that takes its browser types there gets it too.
  const paths = Object.fromEntries(["@playwright/test", "playwright/test", "playwright", "playwright-core"].map((k) => [k, [module]]));
  await writeFile(tsconfig, JSON.stringify({ compilerOptions: { allowJs: true, paths } }, null, 2), "utf8");
  return {
    tsconfig,
    read: async () => {
      const text = await readFile(log, "utf8").catch(() => "");
      await rm(log, { force: true });
      const record: GuardRecord = { blocked: [], otherOrigins: new Map(), workers: new Set() };
      for (const line of text.split("\n")) {
        const [kind, method = "", at = ""] = line.split(" ");
        if (kind === "W") record.workers.add(Number(method));
        else if (kind === "T" && !record.blocked.includes(`${method} ${at}`)) record.blocked.push(`${method} ${at}`);
        else if (kind === "O") {
          const seen = record.otherOrigins.get(at) ?? { methods: new Set<string>(), count: 0 };
          seen.methods.add(method);
          seen.count += 1;
          record.otherOrigins.set(at, seen);
        }
      }
      return record;
    },
  };
}
