import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { causeFromError } from "../agent/failure-cause.js";
import { decoded, recordedUrl } from "../browser/click-effect.js";
import { scan } from "../codegen/lint.js";
import { redact as redactValues, secretValues } from "../decider/redact.js";
import { basicAuthSecrets, redact as redactShapes } from "../environment/redact.js";
import { defaultRunsBaseDir } from "../fs/run-dir.js";
import { failureClassOf, INCOMPLETE_EXIT_CODE, type FailureClass } from "./receipt.js";
import { runSpecs, type RawTestResult, type TestStatus } from "./runner.js";

/**
 * #392: `cairn confirm` - one reproduction (a test that expects the correct behaviour) run against the application before
 * a change and after it. The verdict comes from the results alone, no model is called, and evidence that is not clear is
 * `inconclusive`, never a verdict. Design: docs/superpowers/specs/2026-12-29-confirm-mode-design.md.
 */
export type Side = "before" | "after";
export type ConfirmVerdict = "confirmed" | "not-reproduced" | "fix-ineffective" | "regressed" | "inconclusive";

/** Why the evidence is not clear, each with what to do next. */
export const CONFIRM_REASONS = {
  unstable: "The runs of one side, or the attempts of one run, did not agree. Give a higher --repeat, or a test that forces the condition.",
  environment: "The application could not be reached, answered 502, 503 or 504, or the setup failed. Check that the address answers, then run again.",
  "not-loaded": "The test file did not load, or the run ended with no result for the test. When the test imports other files, give their folder as --spec.",
  skipped: "The test was skipped. Remove the skip.",
  "no-assertion": "The test passed without a single expect, so it checked nothing. Add an assertion of the correct behaviour.",
  "write-blocked": "The write guard blocked a write to the application. When both environments may be changed, add --allow-mutations and reset their data afterwards.",
  "fails-differently": "The test is red on both sides, but not with the same failure: the first bug may be fixed and another one may hide behind it. Read both errors.",
  "reproduction-not-proven": "The test is red on both sides, but not on an assertion, so nothing shows that it can pass at all. Check its locators, or assert the element with expect(locator).toBeVisible().",
  "address-not-bound": "No address in the test could be set to the two sides, so both would open the same server; the test was not run. Use page.goto('/path'), or write one of the two addresses as a string.",
} as const;
export type ConfirmReason = keyof typeof CONFIRM_REASONS;

export interface RunOutcome {
  status: TestStatus | "missing";
  /** `none`: the run is no evidence, for `reason`. */
  state: "green" | "red" | "none";
  reason?: ConfirmReason;
  failureClass?: FailureClass;
  assertions?: number;
  /** What makes two failures the same one; for the comparison only, it is not written: it may quote the page. */
  failure?: string;
}

export interface ReasonOnSide {
  reason: ConfirmReason;
  /** Absent when it is about both sides together. */
  side?: Side;
}

interface SideResult {
  url: string;
  state: "green" | "red" | "unclear";
  runs: Omit<RunOutcome, "failure">[];
}

/** `confirm.json`. */
export interface ConfirmResult {
  schemaVersion: 1;
  verdict: ConfirmVerdict;
  reasons: ReasonOnSide[];
  /** Absent when the file did not load. */
  test?: string;
  spec: {
    files: string[];
    /** What a folder given as --spec holds and the copies do not; absent when that is nothing. */
    leftOut?: string[];
    sha256: string;
    addressesChanged: number;
  };
  repeat: number;
  before: SideResult;
  after: SideResult;
}

const COLOUR = /\u001b\[[0-9;]*m/g;

/** The class, the signal, the first line, the locator and the expected value. Received values stay out: they often hold times or ids. */
function failureOf(failureClass: FailureClass, raw = ""): string {
  const error = raw.replace(COLOUR, "");
  const first = error.split("\n").find((l) => l.trim())?.trim();
  const locator = /^\s*Locator:.*$/m.exec(error)?.[0].trim();
  // An expected URL holds the address of its side, so the origin is left out.
  const expected = /^\s*Expected\b.*$/m.exec(error)?.[0].trim().replace(/https?:\/\/[^/\s"'`]+/gi, "");
  return JSON.stringify([failureClass, causeFromError(error)?.signal, first, locator, expected]);
}

/** What a proxy answers in place of an application that is down. */
const NO_APPLICATION: readonly (number | undefined)[] = [502, 503, 504];

/** What one run of the reproduction shows; `blocked`: the writes to the application the guard stopped in it. */
export function classifyRun(results: readonly RawTestResult[], blocked: readonly string[]): RunOutcome {
  const r = results.length === 1 ? results[0]! : undefined;
  const none = (reason: ConfirmReason): RunOutcome => ({ status: r?.status ?? "missing", state: "none", reason });
  if (!r || r.notLoaded || r.status === "interrupted") return none("not-loaded");
  if (r.status === "skipped") return none("skipped");
  const error = r.error?.replace(COLOUR, "");
  if (blocked.length > 0 || causeFromError(error)?.cause === "guard-blocked") return none("write-blocked");
  const counted = r.assertions === undefined ? {} : { assertions: r.assertions };
  // the test set retries itself, over the config's 0: an attempt before the one that passed did not
  if (r.status === "passed" && r.retried) return { ...none("unstable"), ...counted };
  if (r.status === "passed") return r.assertions ? { status: r.status, state: "green", ...counted } : { ...none("no-assertion"), ...counted };
  const failureClass = NO_APPLICATION.includes(r.documentStatus) ? "environment" : failureClassOf(r.status, r.error);
  if (failureClass === "environment") return { ...none("environment"), failureClass, ...counted };
  return { status: r.status, state: "red", failureClass, ...counted, failure: failureOf(failureClass, r.error) };
}

/** Every run green, or every run red; there is no majority vote. */
function sideState(runs: readonly RunOutcome[]): SideResult["state"] {
  const first = runs[0]?.state;
  return first !== undefined && first !== "none" && runs.every((r) => r.state === first) ? first : "unclear";
}

export function confirmVerdict(before: readonly RunOutcome[], after: readonly RunOutcome[]): { verdict: ConfirmVerdict; reasons: ReasonOnSide[] } {
  const inconclusive = (reasons: ReasonOnSide[]) => ({ verdict: "inconclusive" as const, reasons });
  const states = { before: sideState(before), after: sideState(after) };
  if (states.before === "unclear" || states.after === "unclear") {
    return inconclusive(
      ([["before", before], ["after", after]] as const).flatMap(([side, runs]) => {
        const seen = new Set(runs.map((r) => r.state));
        const reasons = new Set(runs.flatMap((r) => r.reason ?? []));
        if (seen.has("green") && seen.has("red")) reasons.add("unstable");
        return [...reasons].map((reason) => ({ reason, side }));
      }),
    );
  }
  if (states.before !== states.after) return { verdict: states.before === "red" ? "confirmed" : "regressed", reasons: [] };
  if (states.before === "green") return { verdict: "not-reproduced", reasons: [] };
  const all = [...before, ...after];
  const reasons: ReasonOnSide[] = [];
  if (new Set(all.map((r) => r.failure)).size > 1) reasons.push({ reason: "fails-differently" });
  // no side has shown that the test can pass: a wrong locator looks the same
  if (all.some((r) => r.failureClass !== "assertion")) reasons.push({ reason: "reproduction-not-proven" });
  return reasons.length > 0 ? inconclusive(reasons) : { verdict: "fix-ineffective", reasons };
}

export function confirmExitCode(verdict: ConfirmVerdict): number {
  return verdict === "confirmed" ? 0 : verdict === "inconclusive" ? INCOMPLETE_EXIT_CODE : 1;
}

/** The code before a string that is the address of a call which opens it, or a base address of the test's own. */
const OPENS = /(?:\bgoto\s*\(|\brequest\s*\.\s*(?:get|post|put|patch|delete|head|fetch)\s*\(|\bbaseURL\s*:)\s*$/;
/** The scheme and host an address begins with, up to its path or a value put in at run time. */
const ABSOLUTE = /(https?:)?\/\/([^\s/?#'"`$\\]*)/iy;

export interface BoundFile {
  content: string;
  /** Strings that begin with the origin of either side. */
  changed: number;
  /** Calls that open a relative address. */
  relative: number;
  /** The lines of calls that open any other absolute address. */
  otherAt: number[];
}

/**
 * One file of a side's copy: each string that begins with one of the two `origins` gets `target` instead. The specs Cairn
 * writes hold an absolute address, so run as they are both sides would open one server. An address built at run time from
 * other variables is not seen.
 */
export function bindAddresses(src: string, origins: readonly string[], target: string): BoundFile {
  const out: BoundFile = { content: "", changed: 0, relative: 0, otherAt: [] };
  let copied = 0;
  for (const { at, line, before } of scan(src).begins) {
    ABSOLUTE.lastIndex = at;
    const m = ABSOLUTE.exec(src);
    if (!m) {
      // a scheme (`about:blank`) and a value put in at run time are not relative
      if (OPENS.test(before) && !/^(?:[a-z][a-z\d+.-]*:|\$\{)/i.test(src.slice(at, at + 20))) out.relative += 1;
      continue;
    }
    const [whole, scheme, authority = ""] = m;
    const user = authority.slice(0, authority.lastIndexOf("@") + 1);
    // `http://localhost:${port}`: the port is not known here
    const origin = scheme && !authority.endsWith(":") && URL.canParse(whole) ? new URL(whole).origin : undefined;
    if (origin !== undefined && origins.includes(origin)) {
      out.content += src.slice(copied, at) + target.replace("//", `//${user}`);
      copied = at + whole.length;
      out.changed += 1;
    } else if (OPENS.test(before)) out.otherAt.push(line + 1);
  }
  out.content += src.slice(copied);
  return out;
}

/**
 * The reproduction, read once: both sides get the same bytes. By path from its folder, with `/`. The copies stay in the run
 * folder, which people upload, so of a folder they do not get what begins with a dot (`.env`, saved sessions) nor `runsDir`.
 */
async function readSpec(spec: string, runsDir: string): Promise<{ files: Map<string, Buffer>; leftOut: string[] }> {
  const info = await stat(spec).catch(() => undefined);
  if (!info) throw new Error("--spec: no such file or folder. In Git Bash, quote the path or use forward slashes.");
  if (info.isFile()) return { files: new Map([[basename(spec), await readFile(spec)]]), leftOut: [] };
  const files = new Map<string, Buffer>();
  const leftOut: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, e.name);
      const name = relative(spec, path).split(sep).join("/");
      if (e.name.startsWith(".") || relative(runsDir, path) === "") leftOut.push(e.isDirectory() ? `${name}/` : name);
      else if (e.isDirectory()) {
        if (e.name !== "node_modules") await walk(path);
      } else if (e.isFile() || (await stat(path)).isFile()) files.set(name, await readFile(path));
    }
  };
  await walk(spec);
  return { files: new Map([...files].sort(([a], [b]) => (a < b ? -1 : 1))), leftOut: leftOut.sort() };
}

function addressOf(flag: string, value: string): URL {
  const url = URL.canParse(value) ? new URL(value) : undefined;
  // the value is not repeated: it may hold a password
  if (!url || !/^https?:$/.test(url.protocol)) throw new Error(`${flag} must be an http(s) address, such as https://staging.example.com.`);
  // a written address changes its origin only, so a path here would hold for relative addresses and not for the others
  if (url.pathname !== "/") throw new Error(`${flag} must have no path: give the scheme and the host only, and write the path in the test, such as page.goto('/app/cart').`);
  return url;
}

/** This computer, as `URL` writes its addresses (`127.1` is `127.0.0.1` there). */
const THIS_COMPUTER = /^(?:127(?:\.\d+){3}|0\.0\.0\.0|\[::1?\])$/;
/** Two names of this computer with one port are one server, and so is a host with a dot at its end. */
function serverOf(url: URL): string {
  const host = url.hostname.replace(/\.$/, "");
  return `${url.protocol}//${THIS_COMPUTER.test(host) ? "localhost" : host}:${url.port}`;
}

export interface ConfirmInput {
  /** The reproduction: a file, or a folder taken whole. It holds exactly one test. */
  spec: string;
  beforeUrl: string;
  afterUrl: string;
  /** Runs on each side: 3 by default, 2 at least. */
  repeat?: number;
  storageStatePath?: string;
  channel?: string;
  /** Send the test's writes to both environments; off, the write guard blocks them. */
  allowMutations?: boolean;
  runsBaseDir?: string;
  /** Progress, one line at a time, with secrets masked. */
  say?: (line: string) => void;
  /** Injectable for tests. */
  run?: typeof runSpecs;
}

export async function confirmReproduction(input: ConfirmInput): Promise<{ result: ConfirmResult; runDir: string }> {
  const { repeat = 3, run = runSpecs } = input;
  if (!Number.isInteger(repeat) || repeat < 2) throw new Error("--repeat must be a whole number, 2 or more: one run cannot show that a side is stable.");
  const urls = { before: addressOf("--before-url", input.beforeUrl), after: addressOf("--after-url", input.afterUrl) };
  if (serverOf(urls.before) === serverOf(urls.after)) throw new Error("--before-url and --after-url are the same address: the test would be compared with itself.");

  const secrets = [...secretValues("", process.env), ...Object.values(urls).flatMap((u) => [
    ...(u.password ? basicAuthSecrets(decoded(u.username), decoded(u.password)) : []),
    ...[...u.searchParams.values()].filter((v) => v.length >= 8), // «page=2» is no secret
  ])];
  const mask = (text: string): string => redactShapes(redactValues(text, secrets));
  const say = (line: string): void => input.say?.(mask(line));

  const runsDir = resolve(input.runsBaseDir ?? defaultRunsBaseDir());
  const { files, leftOut } = await readSpec(resolve(input.spec), runsDir);
  const runDir = join(runsDir, `confirm-${randomUUID()}`);
  const origins = [urls.before.origin, urls.after.origin];
  const hash = createHash("sha256");
  let changed = 0;
  let relativeCalls = 0;
  const copies: { path: string; content: string | Buffer }[] = [];
  for (const [file, bytes] of files) {
    hash.update(`${file}\0${bytes.length}\0`).update(bytes);
    const code = /\.(?:[cm]?[jt]sx?|json)$/i.test(file) ? bytes.toString("utf8") : undefined;
    for (const side of ["before", "after"] as const) {
      const bound = code === undefined ? undefined : bindAddresses(code, origins, urls[side].origin);
      if (bound?.otherAt.length) throw new Error(`${mask(file)}:${bound.otherAt[0]} opens an address that is neither --before-url nor --after-url, so both sides would test the same server there. Use a relative address, such as page.goto('/path').`);
      copies.push({ path: join(runDir, side, "tests", file), content: bound?.content ?? bytes });
      if (side === "before") {
        changed += bound?.changed ?? 0;
        relativeCalls += bound?.relative ?? 0;
      }
    }
  }
  for (const { path, content } of copies) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content);
  }

  /** One pass over a side: its results, and the writes the guard stopped in this pass alone. */
  const pass = async (side: Side, list: boolean) => {
    const blocked: string[] = [];
    const results = await run(join(runDir, side), {
      baseURL: urls[side].href,
      storageStatePath: input.storageStatePath,
      channel: input.channel,
      workers: 1,
      allowWrites: input.allowMutations === true,
      guardOrigins: origins,
      list,
      watchDocuments: true,
      onWriteGuard: (record) => {
        blocked.push(...record.blocked);
        for (const b of record.blocked) say(`${side} - write guard: blocked ${b}`);
        for (const [origin, { methods }] of record.otherOrigins) say(`${side} - write guard: blocked ${[...methods].join(", ")} to another origin, ${origin}`);
      },
    });
    return { results, blocked };
  };

  const listed = (await pass("before", true)).results;
  if (!listed.some((r) => r.notLoaded) && listed.length !== 1) {
    throw new Error(`--spec must hold exactly one test in a *.spec.ts or *.test.ts file; found ${listed.length}.${leftOut.length > 0 ? ` ${mask(leftOutText(leftOut))}` : ""}`);
  }
  const runs: Record<Side, RunOutcome[]> = { before: [], after: [] };
  const isBound = changed + relativeCalls > 0;
  // unbound, both sides would open one unknown server: that is known now, so nothing is sent to it
  for (const side of isBound ? (["before", "after"] as const) : []) {
    for (let i = 1; i <= repeat; i += 1) {
      const { results, blocked } = await pass(side, false);
      const outcome = classifyRun(results, blocked);
      runs[side].push(outcome);
      say(`${side} ${i}/${repeat}: ${outcome.state}${(outcome.reason ?? outcome.failureClass) ? ` (${outcome.reason ?? outcome.failureClass})` : ""}`);
      const unread = results.find((r) => r.notLoaded);
      if (i === 1 && unread) say(`  ${unread.title}: ${unread.error}`);
    }
  }

  const sideResult = (side: Side): SideResult => ({
    url: recordedUrl(urls[side].origin + urls[side].pathname),
    state: sideState(runs[side]),
    runs: runs[side].map((r) => ({ ...r, failure: undefined })),
  });
  const title = listed.find((r) => !r.notLoaded)?.title;
  const result: ConfirmResult = {
    schemaVersion: 1,
    ...(isBound ? confirmVerdict(runs.before, runs.after) : { verdict: "inconclusive", reasons: [{ reason: "address-not-bound" }] }),
    ...(title === undefined ? {} : { test: mask(title) }),
    spec: { files: [...files.keys()].map(mask), ...(leftOut.length > 0 ? { leftOut: leftOut.map(mask) } : {}), sha256: hash.digest("hex"), addressesChanged: changed },
    repeat,
    before: sideResult("before"),
    after: sideResult("after"),
  };
  await writeFile(join(runDir, "confirm.json"), JSON.stringify(result, null, 2), "utf8");
  return { result, runDir };
}

const leftOutText = (leftOut: readonly string[]): string => `left out of the copy: ${leftOut.join(", ")} - a test that needs one of them fails; give it another place or name`;

const VERDICT_TEXT: Record<ConfirmVerdict, string> = {
  confirmed: "the test is red before the change and green after it.",
  "not-reproduced": "the test is green on both sides, so it does not show the bug.",
  "fix-ineffective": "the test is red on both sides with the same failure.",
  regressed: "the test is green before the change and red after it.",
  inconclusive: "the runs give no clear evidence.",
};

/** What the command prints: the verdict, the counts and, without a verdict, what to do next. */
export function renderConfirm(result: ConfirmResult, runDir: string): string {
  const counts = (side: Side): string => {
    const { runs } = result[side];
    const parts = (["red", "green", "none"] as const).flatMap((state) => {
      const n = runs.filter((r) => r.state === state).length;
      return n > 0 ? [`${n}/${runs.length} ${state === "none" ? "no evidence" : state}`] : [];
    });
    return `${side} ${parts.join(" ") || "not run"}`;
  };
  return [
    `${result.verdict}: ${VERDICT_TEXT[result.verdict]}`,
    ...(result.test === undefined ? [] : [`  test: ${result.test}`]),
    `  ${counts("before")}, ${counts("after")}`,
    `  ${result.spec.addressesChanged} address(es) written in the test set to each side; relative ones open on the side by themselves`,
    ...(result.spec.leftOut ? [`  ${leftOutText(result.spec.leftOut)}`] : []),
    ...result.reasons.map(({ reason, side }) => `  ${reason}${side ? ` (${side})` : ""}: ${CONFIRM_REASONS[reason]}`),
    `  ${join(runDir, "confirm.json").split("\\").join("/")}`,
    "",
  ].join("\n");
}
