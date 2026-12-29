import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { FLOW_FIXTURE_FILE } from "../api/flows.js";
import { V, caseFlips, changesServer, decoded, recordedPath, recordedUrl, secretShaped } from "../browser/click-effect.js";

/**
 * #415: what a validation run with `--allow-mutations` sent. The write guard is not installed there, so this recorder
 * looks on instead: it blocks nothing and changes no request. It keeps the method, the masked URL and the time; no body,
 * no header, no status. The run's config requires it, so each Playwright worker loads it before its first browser.
 *
 * It sees the requests of every browser context (`context.on('request')`, popups and redirects included) and of every
 * API request context (`request`, `page.request`, `request.newContext()`). It leaves out what an API flow's fixture sends
 * (its sign-in, setup and cleanup), beacons and CSP reports, and GETs that carry no data of the app (scripts, styles,
 * images, fonts). Not seen: WebSocket messages, and requests made outside a running test.
 */
function recorderModule(pwTest: string, log: string, flowsFixture: string | undefined): string {
  return `// Written by cairn for one validation run (#415): notes method, masked URL and time of each request; stops none.
const { appendFileSync } = require('node:fs');
const LOG = ${JSON.stringify(log)};
const V = ${JSON.stringify(V)};
const caseFlips = ${caseFlips.toString()};
const secretShaped = ${secretShaped.toString()};
const decoded = ${decoded.toString()};
const recordedPath = ${recordedPath.toString()};
const recordedUrl = ${recordedUrl.toString()};
const changesServer = ${changesServer.toString()};
const note = (entry) => { try { appendFileSync(LOG, JSON.stringify(entry) + '\\n'); } catch {} };
const FLOWS_FIXTURE = ${flowsFixture === undefined ? "null" : JSON.stringify(flowsFixture.split("\\").join("/").toLowerCase())};
const SENT_ON_ITS_OWN = ['beacon', 'ping', 'cspreport'];
const CARRIES_DATA = ['document', 'xhr', 'fetch', 'eventsource'];
let sent = 0;
/** Note a request of the running test; the number names it when its answer comes. Outside a test there is nothing to note. */
const began = (pw, method, url) => {
  try {
    const { testId, retry } = pw.test.info();
    note({ pid: process.pid, n: ++sent, test: testId, retry, method: String(method).toUpperCase(), url: recordedUrl(String(url)), at: Date.now() });
    return sent;
  } catch { return undefined; }
};
const answered = (n) => { if (n !== undefined) note({ pid: process.pid, answer: n, at: Date.now() }); };
const slashed = (s) => { try { s = decodeURI(s); } catch {} return s.split(String.fromCharCode(92)).join('/').toLowerCase(); };
/** Whether the call being made comes straight from the API flows fixture cairn wrote. */
const fromFlows = () => {
  if (FLOWS_FIXTURE === null) return false;
  const caller = String(new Error().stack).split('\\n').slice(1).map(slashed).find((l) => !l.includes(slashed(__filename)));
  return caller !== undefined && caller.includes(FLOWS_FIXTURE);
};
const watchContext = (pw, context, watchRequests) => {
  watchRequests(context.request);
  const open = new WeakMap();
  context.on('request', (r) => {
    const type = r.resourceType();
    if (changesServer(r.method()) ? SENT_ON_ITS_OWN.includes(type) : !CARRIES_DATA.includes(type)) return;
    open.set(r, began(pw, r.method(), r.url()));
  });
  context.on('response', (r) => answered(open.get(r.request())));
};
const install = () => {
  const pw = require(${JSON.stringify(pwTest)});
  const flows = new WeakSet();
  let patched = false;
  /** Every call of an API request context ends in this one method of its class. */
  const watchRequests = (ctx) => {
    if (patched) return;
    const proto = Object.getPrototypeOf(ctx);
    const send = proto._innerFetch;
    if (typeof send !== 'function') { note({ broken: true }); return; }
    patched = true;
    proto._innerFetch = function (o, ...rest) {
      const n = flows.has(this) ? undefined : began(pw, o?.method || o?.request?.method() || 'GET', o?.url ?? o?.request?.url());
      const answer = send.call(this, o, ...rest);
      Promise.resolve(answer).then(() => answered(n), () => undefined);
      return answer;
    };
  };
  const newContext = pw.request.newContext;
  pw.request.newContext = function (...args) {
    const own = fromFlows();
    return newContext.apply(this, args).then((ctx) => {
      if (own) flows.add(ctx);
      watchRequests(ctx);
      return ctx;
    });
  };
  const watchBrowser = (browser) => {
    browser.contexts().forEach((c) => watchContext(pw, c, watchRequests));
    browser.on('context', (c) => watchContext(pw, c, watchRequests));
    return browser;
  };
  for (const type of [pw.chromium, pw.firefox, pw.webkit]) {
    for (const key of ['launch', 'connect', 'connectOverCDP', 'launchPersistentContext']) {
      const open = type[key];
      type[key] = function (...args) {
        return open.apply(this, args).then((got) => {
          if (key === 'launchPersistentContext') watchContext(pw, got, watchRequests);
          else watchBrowser(got);
          return got;
        });
      };
    }
  }
};
// the config is loaded by the main process too, which runs no test
if (process.env.TEST_WORKER_INDEX !== undefined) {
  try {
    install();
    note({ worker: Number(process.env.TEST_WORKER_INDEX) });
  } catch { note({ broken: true }); }
}
`;
}

export interface RecordedCall {
  test: string;
  retry: number;
  method: string;
  /** As a report shows it: origin and path, query values and credential-shaped segments masked. */
  url: string;
  /** When it was sent, and answered (absent: no answer came); epoch ms. */
  at: number;
  answered?: number;
}

export interface WriteRecord {
  /** The requests, in the order they were sent. */
  calls: RecordedCall[];
  /** The workers the recorder loaded in; empty when it could not do its work, so that nothing reads as «no writes». */
  workers: Set<number>;
}

/** The module's log, read. A line cut short (a worker that died) is left out: its test did not pass. */
export function parseWriteLog(text: string): WriteRecord {
  const calls: RecordedCall[] = [];
  const workers = new Set<number>();
  const open = new Map<string, RecordedCall>();
  let broken = false;
  for (const line of text.split("\n")) {
    let e: { pid?: number; n?: number; answer?: number; worker?: number; broken?: true } & RecordedCall;
    try {
      e = JSON.parse(line) as typeof e;
    } catch {
      continue;
    }
    if (e.broken) broken = true;
    else if (e.worker !== undefined) workers.add(e.worker);
    else if (e.answer !== undefined) {
      const call = open.get(`${e.pid}:${e.answer}`);
      if (call) call.answered = e.at;
    } else {
      const call = { test: e.test, retry: e.retry, method: e.method, url: e.url, at: e.at };
      open.set(`${e.pid}:${e.n}`, call);
      calls.push(call);
    }
  }
  return { calls, workers: broken ? new Set() : workers };
}

/** Write the recorder into the run (`runDir` absolute). `flows`: cairn wrote the API flows fixture into it. */
export async function installWriteRecorder(runDir: string, pwTest: string, flows = false): Promise<{ module: string; read(): Promise<WriteRecord> }> {
  const module = join(runDir, "write-recorder.cjs");
  const log = join(runDir, "write-recorder.log");
  await rm(log, { force: true });
  await writeFile(module, recorderModule(pwTest, log, flows ? join(runDir, "tests", FLOW_FIXTURE_FILE) : undefined), "utf8");
  return {
    module,
    read: async () => {
      const text = await readFile(log, "utf8").catch(() => "");
      await Promise.all([rm(log, { force: true }), rm(module, { force: true })]);
      return parseWriteLog(text);
    },
  };
}

/** What Playwright's reporter saw of a test's last attempt; epoch ms. */
export interface TestTimes {
  worker: number;
  retry: number;
  /** When the last `expect` ended. */
  expectEnd?: number;
  /** When the after hooks began: what they send is the test's cleanup. */
  hooksAt?: number;
}

/** The page's own analytics post (Cloudflare), as in the write guard. */
const OWN_PATH = /^\/cdn-cgi\/rum(?:\/|$)/;
/** Signing in or out changes a session, not the data a test checks. By the path alone: the recorder keeps no body. */
const SIGN_IN_WORD = /^(?:log|sign)[-_]?(?:in|on|out|off)$/i;
const SIGN_IN_END = /^(?:auth|authenticate|authorize|oauth2?|sso|token|refresh|sessions?)$/i;

function isSignIn(path: string): boolean {
  const parts = path.split("/").filter(Boolean);
  return parts.some((p) => SIGN_IN_WORD.test(p)) || SIGN_IN_END.test(parts.at(-1) ?? "") || /\/auth\/callback(?:\/|$)/i.test(path);
}

/**
 * Whether the test left its last write unchecked: after it, no page load or GET to the same origin was answered before an
 * `expect` ended. The end counts, not the start: an `expect` waits, so it may begin before the page it checks has loaded.
 * `origins` empty: every origin is the run's, as in the write guard.
 */
export function leavesWriteUnread(calls: RecordedCall[], times: TestTimes, origins: string[]): boolean {
  const mine = calls.flatMap((c) => {
    const url = URL.canParse(c.url) ? new URL(c.url) : undefined;
    return url && c.retry === times.retry && (times.hooksAt === undefined || c.at < times.hooksAt) ? [{ ...c, origin: url.origin, path: url.pathname }] : [];
  });
  const last = mine.findLastIndex((c) => changesServer(c.method) && (!origins.length || origins.includes(c.origin)) && !OWN_PATH.test(c.path) && !isSignIn(c.path));
  if (last < 0) return false;
  const { origin } = mine[last]!;
  return !mine.slice(last + 1).some((c) => !changesServer(c.method) && c.origin === origin && c.answered !== undefined && c.answered <= (times.expectEnd ?? -Infinity));
}
