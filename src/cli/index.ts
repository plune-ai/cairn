#!/usr/bin/env node
/**
 * CLI `cairn`. Commands: observe · explore · design · automate · dataset-add · experiment ·
 * promote · session · login · collect-docs (alias docs) · check-docs · propose-failures, plus GATED modality stubs (ui|e2e / unit — C1-01).
 * The umbrella router is thin: each modality command dispatches through the shared core
 * (`runModality`), so a future modality is a thin add, not a fork.
 * `lex-bot` stays as a hidden, deprecated alias (see ./lex-bot.ts) → same code path.
 */
import "dotenv/config";
import { strictExitCode } from "../validate/receipt.js";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { Command } from "commander";
import { isMainEntry } from "./is-main.js";
import { BOT_NAME, BOT_VERSION } from "../index.js";
import { makeGateway } from "../browser/index.js";
import { loadDesktopApp, loopbackEndpoint, type DesktopTarget } from "../browser/desktop.js";
import type { BackendKind, StorageState } from "../browser/index.js";
import { installBrowsers, doctorReport } from "../browser/install.js";
import { deciderDoctorReport } from "../decider/index.js";
import { mailboxDoctorReport } from "../mailbox/doctor.js";
import { mailboxForConfig } from "../mailbox/session.js";
import { capture } from "../observe/index.js";
import { SessionStore, captureSession } from "../session/index.js";
import { loadConfig } from "../config/index.js";
import { runDesign, runAutomate } from "../agent/index.js";
import { renderRunSummary, displayPath } from "../agent/summary.js";
import { resolveRunDir, defaultRunsBaseDir, readInputFile } from "../fs/run-dir.js";
import { resolveStyleText } from "../design/style.js";
import { loadApiFlows } from "../api/flows.js";
import { writeRunView, openInBrowser } from "../view/index.js";
import { promoteCase, locatorFor } from "../promote/index.js";
import type { PromoteDeps } from "../promote/index.js";
import { makeModel, structuredMethodFor } from "../llm/index.js";
import { structuredInvoker } from "../llm/structured.js";
import { PromptRegistry, LOCAL_PROMPTS } from "../prompts/index.js";
import { runExperiment, type DatasetItem, type Variant } from "../eval/experiment.js";
import type { PageStudy } from "../observe/index.js";
// C1-01 — shared umbrella core: flag→config, the cost footer, and the modality registry/dispatch.
import { resolveConfig, printCost, runModality, MODALITIES, makeCliProgress } from "../core/index.js";
import { dirGlyph } from "../eval/legend.js";
import { runProposeFailures, type ProposeFailuresOptions } from "../failure-variants/index.js";
import { ENV_FILE_HELP, environmentForRun, loadEnvironment } from "../environment/index.js";
import { prepareCaseRun } from "../case/index.js";
import { createIngestRun } from "../agent/existing-suite.js";
import { browserFromEnv } from "../core/modalities/check-docs.js";
import { confirmExitCode, confirmReproduction, renderConfirm } from "../validate/confirm.js";

/**
 * Shared capture action for `cairn session capture` and the flat `cairn login` alias.
 * Opens a headed browser, waits for login, and persists the session (L1-05). Never prints secrets.
 */
async function runCapture(opts: { url: string; name?: string; channel?: string; dir?: string }): Promise<void> {
  const config = loadConfig(process.env);
  process.stderr.write(`▸ Capturing a session at ${opts.url}…\n`);
  const res = await captureSession({
    url: opts.url,
    name: opts.name,
    channel: opts.channel ?? config.browser.channel,
    dir: opts.dir,
    onLog: (m) => process.stderr.write(`  ▸ ${m}\n`),
  });
  process.stdout.write(`\n✓ Session "${res.name}" saved → ${res.path}\n`);
  process.stdout.write(`  Next: cairn explore --url <app-url> --session ${res.name}\n`);
  process.stdout.write(`  Note: .auth/ is gitignored — never commit session files.\n`);
}

/** `--decider` help, shared by explore / design / automate (ADR-0022). */
const DECIDER_FLAG_HELP = "opt-in decision layer: off | jev | laya | compat (sets DECIDER; see docs/decider.md)";
const STRICT_EXIT_HELP = "exit 1 when a generated test failed or was flaky, 5 when none failed but one did not run to a result or nothing ran; off: a red test exits 0";
const UI_CHECKS_HELP = "ADR-0026: add ui-checks.spec.ts to the suite — axe accessibility rules, measured layout defects (clipped text, overlap, horizontal scroll) and a visual diff at 1440/768/375 px (needs @axe-core/playwright in the project; sets UI_CHECKS=on; see docs/ui-checks.md)";
const PERMITS_HELP = "#387: the permits file, instead of plune/permits.json: each permit names the exact requests one action may send (POST /orders) to the run's origin, how many times and until when; every other write stays blocked";
const MAILBOX_HELP = "ADR-0023: turn on the mailbox/TOTP steps — where a page or case needs e-mail or a one-time code, the tests take them (Mailsac; key from MAILSAC_API_KEY; sets MAILBOX=mailsac; see docs/mailbox.md)";
const DECIDER_SHADOW_HELP =
  "with a decider: record its answers next to the current path in runs/<id>/decider-shadow.json, act on none (sets DECIDER_SHADOW)";

/**
 * Build the `cairn` commander program. Exported (C1-02) so tests can drive commands and snapshot
 * `--help` without running the process entry point. Each call returns a fresh, independent program.
 */
export function buildProgram(): Command {
  const program = new Command();
  program
    .name("cairn")
    .description(`${BOT_NAME} — autonomous UI test generator`)
    .version(BOT_VERSION);

  program
    .command("observe")
    .description("Explore a page: ARIA snapshot + interactive elements + screenshot")
    .option("--url <url>", "page URL (or --app, or --cdp)")
    .option("--app <file>", "#405: start the desktop app this JSON file describes (a Chromium window, such as WebView2) with a clean profile, read its window, and stop it")
    .option("--cdp <url>", "#405: read the window of a desktop app that already runs with a debug port, e.g. http://127.0.0.1:9222 (this computer only)")
    .option("--backend <kind>", "lib | cli", "lib")
    .option("--channel <channel>", "system browser channel, e.g. chrome — drives your installed Chrome (no bundled-Chromium download)")
    .option("--session <name>", "name of the saved session (.auth/<name>.storageState.json)")
    .option("--out <file>", "where to save the screenshot", "observe-screenshot.png")
    .action(async (opts: { url?: string; app?: string; cdp?: string; backend: string; channel?: string; session?: string; out: string }) => {
      if ([opts.url, opts.app, opts.cdp].filter((v) => v !== undefined).length !== 1) {
        throw new Error("observe: give exactly one of --url, --app, --cdp.");
      }
      const backend: BackendKind = opts.backend === "cli" ? "cli" : "lib";
      let desktop: DesktopTarget | undefined;
      if (opts.url === undefined) {
        for (const name of ["session", "channel"] as const) {
          if (opts[name] !== undefined) throw new Error(`observe: --${name} is for a browser Cairn opens; a desktop app has its own.`);
        }
        if (backend === "cli") throw new Error("observe: the cli backend cannot drive a desktop app; use --backend lib.");
        desktop = opts.app !== undefined ? { app: await loadDesktopApp(opts.app) } : { cdp: loopbackEndpoint(opts.cdp!) };
      }
      const config = loadConfig(process.env);
      let storageState: StorageState | undefined;
      if (opts.session) {
        storageState = await new SessionStore(resolve(".auth")).load(opts.session);
      }
      const gateway = makeGateway({ backend, storageState, channel: opts.channel ?? config.browser.channel, desktop });
      try {
        const study = await capture(gateway, opts.url ?? "");
        const interactive = study.elements.filter((e) => e.interactive);
        process.stdout.write(`URL: ${study.url} (backend: ${study.capturedBy})\n`);
        process.stdout.write(
          `Elements: ${study.elements.length}, interactive: ${interactive.length}\n\n`,
        );
        process.stdout.write(`${study.ariaYaml}\n\nInteractive:\n`);
        for (const e of interactive) {
          process.stdout.write(`  [${e.ref}] ${e.role}${e.name ? ` "${e.name}"` : ""}\n`);
        }
        await mkdir(dirname(opts.out), { recursive: true });
        await writeFile(opts.out, Buffer.from(study.screenshotB64, "base64"));
        process.stdout.write(`\nScreenshot → ${opts.out}\n`);
      } finally {
        await gateway.close();
      }
    });

  // explore = the first REAL modality. The command keeps its exact flags/description (parity,
  // C1-02); its action delegates to the shared core (runModality → exploreModality.run).
  program
    .command("explore")
    .description("Explore a page and generate methodology-based test cases (Sprint 2: no code)")
    .option("--url <url>", "page URL (required unless --env-file gives a baseUrl)")
    .option("--env-file <path>", ENV_FILE_HELP)
    .option("--backend <kind>", "lib | cli (overrides BROWSER_BACKEND)")
    .option("--channel <channel>", "system browser channel, e.g. chrome — drives your installed Chrome (no bundled-Chromium download; helps OAuth)")
    .option("--session <name>", "name of the saved session (.auth/<name>.storageState.json)")
    .option("--session-file <path>", "direct path to a storageState file (any name)")
    .option("--headed", "visible browser (debug)")
    .option("--checklist <file>", "checklist file (md/text) — guides what to test")
    .option("--goal <text>", "natural-language goal — bias observation + cases toward it (e.g. \"test the checkout flow\") instead of a blind crawl")
    .option("--style <s>", "planning style: happy | negative | coverage | all")
    .option("--fresh", "ignore prior runs for this URL — generate a full set, don't dedupe against past cases")
    .option("--routing <preset>", "role-routing preset: fast (Groq worker) | volume (OpenRouter worker) | volume-fast (Anthropic codegen, cheap judge on OpenRouter) (sets LLM_ROUTING)")
    .option("--critique", "self-critique pass after design: prune weak cases + top up technique gaps (1 extra worker-tier LLM call)")
    .option("--between", "look for what the checklist does not say (a skipped step, a double click, an old tab, lost input): more cases, and questions for the owner, with tests of what the app does today (1 extra reasoner call, and up to 12 more tests to write, run and repair)")
    .option("--flow", "follow in-app navigation across pages and design multi-page journey cases (opt-in)")
    .option("--max-pages <n>", "max pages to crawl with --flow (page cap; default 3)")
    .option("--setup", "for journeys (--flow): plan + emit starting-state setup (fixture / API seed; manual fallback)")
    .option("--gaps", "suggest cases for the top untested surface (the coverage view is always emitted)")
    .option("--into-project [dir]", "write specs into an existing Playwright project's testDir (detect playwright.config.*; respects testDir/naming) instead of runs/<id>/tests")
    .option("--screencast", "record a .webm per scenario (with step chapters) during validation → runs/<id>/screencasts/ for the review gate")
    .option("--api-origin <list>", "#229: origins besides --url's whose API requests go into openapi.derived.json (comma-separated, e.g. https://api.example.com); lib backend")
    .option("--allow-mutations", "#285: cases that change data become tests, and validation may send POST/PUT/PATCH/DELETE to the target and --api-origin; off by default — the write guard blocks them and names them in the run log")
    .option("--permits <file>", PERMITS_HELP)
    .option("--decider <provider>", DECIDER_FLAG_HELP)
    .option("--decider-shadow", DECIDER_SHADOW_HELP)
    .option("--mailbox", MAILBOX_HELP)
    .option("--ui-checks", UI_CHECKS_HELP)
    .option("--strict-exit", STRICT_EXIT_HELP)
    .action(async (opts: Record<string, unknown>) => {
      await runModality("explore", opts);
    });

  // api = the second REAL modality (C1-04 / #22), shipped one slice at a time. API-1 ingests an
  // OpenAPI 3.x spec into the internal endpoint model and prints a summary — no generation yet.
  program
    .command("api")
    .description("Generate API tests from an OpenAPI 3.x spec; with --base-url, run them and assert responses")
    .option(
      "--spec <path|url>",
      "OpenAPI 3.x spec — JSON or YAML, a local file path or an http(s) URL; #228: or a local Postman collection (v2.1) or HAR file, converted to OpenAPI and saved as openapi.derived.json in --out; #227: without it, --base-url is searched for a spec the server serves (/openapi.json, /v3/api-docs, …)",
    )
    .option("--base-url <url>", "API-3: base URL to execute the generated cases against (assert status + schema)")
    .option(
      "--header <header>",
      "API-3: extra request header 'Name: Value' (repeatable); overrides knowledge-supplied headers",
      (val: string, prev: string[] = []) => [...prev, val],
    )
    .option("--out <dir>", "API-3: where to write run evidence (default runs/api-<id>/)")
    .option("--knowledge-dir <dir>", "API-3: dir holding api-scope auth/headers knowledge (default knowledge/)")
    .option("--negative", "API-8: also generate/run one negative-schema (contract-violation) case per operation")
    .option("--scenarios", "API-9: also generate/run multi-endpoint scenario chains (e.g. create → read → update → read → delete → read)")
    .option(
      "--adversarial [styles]",
      "BORROW-07: also generate/run adversarial-style cases — normal,curious,psycho,hacker (bare flag = all four; comma-separated to pick specific styles)",
    )
    .option(
      "--min-coverage <percent>",
      "#197: exit 3 when fewer than <percent>% (0-100) of spec operations are covered; lists the uncovered ones",
    )
    .option("--count-partial", "#197: with --min-coverage, count partially covered operations as covered")
    .option("--allow-mutations", "#196: with --base-url, also send POST/PUT/PATCH/DELETE (and the psycho/hacker styles); off by default — GET/HEAD/OPTIONS only")
    .option("--allowed-methods <list>", "#196: comma-separated methods that may be sent (e.g. GET,HEAD); the rest are skipped as 'not allowed'")
    .option("--allowed-paths <list>", "#196: comma-separated spec-path masks that may be sent (e.g. /pets/*,/health; * = one segment, ** = any); the rest are skipped")
    .option("--max-requests <n>", "#196: request budget for the run, retries included (default 300); exit code 4 when it runs out")
    .option("--rps <n>", "#196: requests per second for the whole run (default 5)")
    .option("--save-flows <file>", "#230: with --scenarios, save each chain that deletes what it creates as an API flow in <file> (JSON; flows already there are kept)")
    .option("--actors <file>", "#233: with --base-url --allow-mutations, run the two-actor IDOR / privilege-escalation check in <file>: the owner creates a resource through a saved API flow, the other actor tries to read, change and delete it and reads the ids next to it; the flow's cleanup always runs")
    .option("--flows <file>", "#230: write a Playwright fixture (api-flows.fixture.ts, into --out) from the API flows in <file>; sends no request. With --base-url --allow-mutations, flows that change data may run against that address")
    .action(async (opts: Record<string, unknown>) => {
      await runModality("api", opts);
    });

  // MCP-E1: read a foreign MCP server. `cairn mcp` (no subcommand) stays "run Cairn as a server", so this is its own command.
  program
    .command("mcp-test")
    .description("Connect to an MCP server, write a model of it and test cases from its schemas, and, only with an --allow-* flag, run them: cairn mcp-test -- <command> [args] | --url <address>")
    .argument("[command...]", "stdio: the server command and its arguments, after `--`")
    .option("--url <address>", "Streamable HTTP: the server address (instead of a command)")
    .option("--header <header>", "Streamable HTTP: request header 'Name: Value' (repeatable); values are never saved or printed", (val: string, prev: string[] = []) => [...prev, val])
    .option("--env <KEY=VALUE>", "stdio: environment variable for the server (repeatable); values are never saved or printed", (val: string, prev: string[] = []) => [...prev, val])
    .option("--cwd <dir>", "stdio: working directory of the server")
    .option("--timeout <seconds>", "how long to wait for the handshake and each list request (default 30); tool calls use --call-timeout")
    .option("--out <dir>", "where to write the files of the run (default runs/mcp-<id>/)")
    .option("--max-pages <n>", "most pages to read from one list (default 20); a list cut short is marked complete: false")
    .option("--max-entries <n>", "most entries to keep from one list (default 1000); a list cut short is marked complete: false")
    .option("--allow-tools <names>", "tool calls: exact tool names that may be called, comma separated (no patterns, no 'all'); by default no tool is called")
    .option("--allow-read-only-hints", "tool calls: also allow tools whose server claims readOnlyHint (a claim of the server, not a check)")
    .option("--allow-mutations", "tool calls: also allow tools that are not proven read-only, but only those named in --allow-tools; may change data, use a test account")
    .option("--max-calls <n>", "tool calls: most calls sent, retries included (default 100); exit code 4 when it runs out")
    .option("--rps <n>", "tool calls: calls per second (default 2)")
    .option("--call-timeout <seconds>", "tool calls: how long to wait for one call (default 30)")
    .option("--min-coverage <percent>", "tool calls: exit 3 when fewer than this share of tools are covered")
    .option("--count-partial", "tool calls: with --min-coverage, count partially covered tools as covered")
    .option("--max-response-bytes <n>", "tool calls: the most bytes of one answer that is read, 1 to 67108864 (default 262144)")
    .option("--time-budget <seconds>", "tool calls: time for the whole run of calls; exit code 4 when it runs out")
    .option("--max-cases-per-tool <n>", "cases: most cases kept per tool (default 12); the rest are listed as cut with a count")
    .option("--examples <file>", "cases: JSON file {\"tool\": {arguments}} giving the arguments of the valid case; a value the tool's inputSchema refuses is an error")
    .option("--adversarial [styles]", "adversarial cases: normal,curious,psycho,hacker (psycho and hacker are sent only with --allow-mutations and the tool named); a bare flag is all four, an unknown name is reported and ignored")
    .option("--adversarial-max-string <n>", "adversarial: length of the long string (default 100000, at most 200000)")
    .option("--adversarial-max-depth <n>", "adversarial: nesting of the deep array (default 100, at most 100)")
    .option("--expect-auth", "adversarial: a call without credentials that goes through is a failure, not a finding")
    .option("--propose-scenarios", "ask a model (one paid call, needs a provider key) for agent scenarios; writes plune.mcp-scenarios.proposed.yaml, each scenario disabled, and scenarios/ for plune ingest; runs none of them")
    .option("--plune-config <file>", "with --propose-scenarios: the plune.yaml whose scenarios are not proposed again (default plune.yaml here); it is only read")
    .action(async (command: string[], opts: Record<string, unknown>) => {
      await runModality("mcp-test", { ...opts, command });
    });

  // Failure variants of an eval of plune.yaml. No model call: the answer after the failure is one the person recorded.
  program
    .command("propose-failures")
    .description("Propose variants of one eval of plune.yaml under a provider failure, from a stub file recorded with `plune mock --record`; calls no model, runs nothing, and only reads plune.yaml")
    .requiredOption("--eval <id>", "the id of the eval in plune.yaml to make variants of")
    .requiredOption("--recording <file>", "the stub file recorded with `plune mock --record` while that eval ran; it is only read")
    .option("--plune-config <file>", "the plune.yaml that holds the eval (default plune.yaml here); it is only read")
    .option("--failures <kinds>", "failure kinds, comma separated: http_500,http_429,reset,timeout,slow_stream,truncated_json (default all six)")
    .option("--out <dir>", "where to write plune.failures.proposed.yaml, stubs/ and variants/ for plune ingest (default runs/failures-<id>/)")
    .action(async (opts: ProposeFailuresOptions) => {
      const result = await runProposeFailures(opts, { out: (s) => void process.stdout.write(s), err: (s) => void process.stderr.write(s) });
      if (result.exitCode !== 0) process.exitCode = result.exitCode;
    });

  // #24: the docs modality. `cairn docs` is its alias, as `login` is `session capture`'s.
  program
    .command("collect-docs")
    .alias("docs")
    .description("Walk the app's screens and overlays and write its user docs: runs/docs-<id>/docs.md with screenshots, and openapi.derived.json from its traffic")
    .requiredOption("--url <url>", "the app's start page")
    .option("--session <name>", "name of the saved session (.auth/<name>.storageState.json)")
    .option("--session-file <path>", "direct path to a storageState file (any name)")
    .option("--channel <channel>", "system browser channel, e.g. chrome — drives your installed Chrome (no bundled-Chromium download)")
    .option("--headed", "visible browser (debug)")
    .option("--max-pages <n>", "the most screens to walk, following the app's links (default 10; one LLM call per new or changed screen)")
    .option("--out <dir>", "where to write the docs (default runs/docs-<id>/)")
    .option("--fresh", "describe every screen again, even an unchanged one (ignore the cached descriptions)")
    .option("--ask", "after the walk, ask the open questions in this terminal (Enter skips one); answers go to knowledge/questions.json and into later runs. Without an interactive terminal nothing is asked")
    .option("--api-origin <list>", "#229: origins besides --url's whose API requests go into openapi.derived.json (comma-separated); lib backend")
    .option("--routing <preset>", "role-routing preset: fast (Groq worker) | volume (OpenRouter worker) | volume-fast (sets LLM_ROUTING)")
    .action(async (opts: Record<string, unknown>) => {
      await runModality("collect-docs", opts);
    });

  // #231: the same walk, compared with docs in the collect-docs format. No LLM call; exit 2 on a mismatch.
  program
    .command("check-docs")
    .description("Walk the app and compare it with its docs: screens, overlays, fields and controls in the docs, not in the UI, and back; exit 2 on a mismatch")
    .requiredOption("--docs <path>", "the docs: a docs.md in the format `cairn collect-docs` writes, or a directory holding one")
    .requiredOption("--url <url>", "the app's start page")
    .option("--spec <path>", "an OpenAPI 3.x spec (JSON or YAML): API operations the app called while walked, but the spec lacks, are mismatches too")
    .option("--session <name>", "name of the saved session (.auth/<name>.storageState.json)")
    .option("--session-file <path>", "direct path to a storageState file (any name)")
    .option("--channel <channel>", "system browser channel, e.g. chrome — drives your installed Chrome (no bundled-Chromium download)")
    .option("--headed", "visible browser (debug)")
    .option("--max-pages <n>", "the most screens to walk, following the app's links (default 10)")
    .option("--out <dir>", "where to write the report (default runs/check-docs-<id>/)")
    .option("--api-origin <list>", "#229: origins besides --url's whose API requests count as the app's (comma-separated); lib backend")
    .action(async (opts: Record<string, unknown>) => {
      await runModality("check-docs", opts);
    });

  // #392: one reproduction on two running environments. No model call; exit 0 confirmed, 1 a clear negative, 5 inconclusive.
  program
    .command("confirm")
    .description("Run one Playwright test that reproduces a bug against the app before a change and after it, and say whether it is red before and green after: runs/confirm-<id>/confirm.json; calls no model; exit 0 confirmed, 1 not, 5 inconclusive")
    .requiredOption("--spec <path>", "the reproduction: a *.spec.ts file, or a folder with its page objects (dot files are not copied); it expects the correct behaviour and holds exactly one test")
    .requiredOption("--before-url <url>", "the environment without the change: scheme, host and port, no path")
    .requiredOption("--after-url <url>", "the environment with the change: scheme, host and port, no path")
    .option("--repeat <n>", "runs on each side, 2 or more", "3")
    .option("--session <name>", "name of the saved session (.auth/<name>.storageState.json), used on both sides")
    .option("--channel <channel>", "system browser channel, e.g. chrome — drives your installed Chrome (no bundled-Chromium download)")
    .option("--allow-mutations", "the test may send POST/PUT/PATCH/DELETE to both environments; off by default — the write guard blocks them and the verdict is inconclusive")
    .action(async (opts: { spec: string; beforeUrl: string; afterUrl: string; repeat: string; session?: string; channel?: string; allowMutations?: boolean }) => {
      const sessions = new SessionStore(resolve(".auth"));
      if (opts.session) await sessions.load(opts.session);
      const { result, runDir } = await confirmReproduction({
        spec: opts.spec,
        beforeUrl: opts.beforeUrl,
        afterUrl: opts.afterUrl,
        repeat: Number(opts.repeat),
        storageStatePath: opts.session ? sessions.pathFor(opts.session) : undefined,
        channel: browserFromEnv(opts.channel).channel, // loadConfig wants a model key
        allowMutations: opts.allowMutations,
        say: (line) => void process.stderr.write(`▸ ${line}\n`),
      });
      process.stdout.write(renderConfirm(result, displayPath(runDir)));
      process.exitCode = confirmExitCode(result.verdict);
    });

  program
    .command("dataset-add")
    .description("Add a run (study.json) to an experiment dataset")
    .requiredOption("--from-run <dir>", "run folder: runs/<id> or a bare <id>")
    .requiredOption("--to <file>", "dataset file (JSON)")
    .action(async (opts: { fromRun: string; to: string }) => {
      const fromRun = await resolveRunDir(opts.fromRun, { runsBaseDir: defaultRunsBaseDir() });
      const study = JSON.parse(await readFile(join(fromRun, "study.json"), "utf8")) as PageStudy;
      let pageSemantics = "";
      try {
        const rep = JSON.parse(await readFile(join(fromRun, "report.json"), "utf8")) as {
          pageSemantics?: string;
        };
        pageSemantics = rep.pageSemantics ?? "";
      } catch {
        // report.json is optional
      }
      let ds: { items: DatasetItem[] } = { items: [] };
      try {
        ds = JSON.parse(await readFile(opts.to, "utf8")) as { items: DatasetItem[] };
      } catch {
        // new dataset
      }
      const id = `item-${ds.items.length + 1}`;
      ds.items.push({ id, study, pageSemantics });
      await mkdir(dirname(opts.to) || ".", { recursive: true });
      await writeFile(opts.to, JSON.stringify(ds, null, 2), "utf8");
      process.stdout.write(`Added ${id} → ${opts.to} (total items: ${ds.items.length})\n`);
    });

  program
    .command("experiment")
    .description("Compare prompt versions on a dataset (B2 self-improvement)")
    .requiredOption("--dataset <file>", "dataset file (JSON)")
    .option("--candidate <spec>", "promptName=file.md — candidate prompt vs production")
    .option("--target <metric>", "target verdict metric", "grounding")
    .action(async (opts: { dataset: string; candidate?: string; target: string }) => {
      const config = loadConfig(process.env);
      const keys = {
        anthropicApiKey: config.anthropicApiKey,
        openrouterApiKey: config.openrouterApiKey,
        groqApiKey: config.groqApiKey,
      };
      const ds = JSON.parse(await readInputFile(opts.dataset, "Dataset")) as { items: DatasetItem[] };

      const variants: Variant[] = [{ label: "production", prompts: new PromptRegistry() }];
      if (opts.candidate) {
        const eq = opts.candidate.indexOf("=");
        const name = opts.candidate.slice(0, eq);
        const text = await readInputFile(opts.candidate.slice(eq + 1), "Candidate prompt");
        variants.push({
          label: "candidate",
          prompts: new PromptRegistry({ local: { ...LOCAL_PROMPTS, [name]: text } }),
        });
      }

      process.stderr.write(`▸ Experiment: ${ds.items.length} items × ${variants.length} versions…\n`);
      const result = await runExperiment(
        ds.items,
        variants,
        {
          designInvoke: structuredInvoker(
            makeModel(config.models.reasoning, keys),
            structuredMethodFor(config.models.reasoning.provider, config.models.reasoning.model),
          ),
          judgeInvoke: structuredInvoker(
            makeModel(config.models.judge, keys),
            structuredMethodFor(config.models.judge.provider, config.models.judge.model),
          ),
        },
        { target: opts.target },
      );

      process.stdout.write(`\n=== Experiment (${ds.items.length} items) ===\n`);
      for (const v of result.perVariant) {
        process.stdout.write(`\n[${v.label}]\n`);
        for (const [name, val] of Object.entries(v.meanScores)) {
          process.stdout.write(`  ${name}: ${val.toFixed(3)}\n`);
        }
      }
      if (result.verdict) {
        const vd = result.verdict;
        const reg = vd.guardrailRegressions.length ? `; regressions: ${vd.guardrailRegressions.join(", ")}` : "";
        process.stdout.write(
          `\n=== Verdict: candidate ${vd.improved ? "BETTER ✓" : "NOT better ✗"} (${vd.target} Δ=${vd.delta.toFixed(3)})${reg} ===\n`,
        );
        process.stdout.write(
          vd.improved
            ? "  → the version can be promoted (Langfuse label=production) — runbook promote-prompt.\n"
            : "  → reject/iterate the prompt.\n",
        );
      }
    });

  program
    .command("eval")
    .description("Eval-set files from recorded runs")
    .command("export")
    .description("Append a run's Langfuse trace to an experiment dataset file (needs the LANGFUSE_* variables)")
    .requiredOption("--trace <id|url>", "the trace id, or its Langfuse link (report.json traceUrl)")
    .requiredOption("--out <file>", "dataset file (JSON), created when absent")
    .action(async (opts: { trace: string; out: string }) => {
      const { baseUrl, publicKey, secretKey } = loadConfig(process.env).langfuse;
      if (!baseUrl || !publicKey || !secretKey)
        throw new Error("cairn eval export needs LANGFUSE_BASE_URL, LANGFUSE_PUBLIC_KEY and LANGFUSE_SECRET_KEY");
      const { exportTrace } = await import("../eval/export-trace.js");
      const { item, total } = await exportTrace(opts, { baseUrl, publicKey, secretKey });
      process.stdout.write(`Added ${item.id} (trace ${item.trace.id}) → ${opts.out} (total items: ${total})\n`);
    });

  program
    .command("design")
    .description("Explore a page and WRITE test cases in ATC format (.md, with selectors), WITHOUT code")
    .option("--url <url>", "page URL (required unless --env-file gives a baseUrl)")
    .option("--env-file <path>", ENV_FILE_HELP)
    .option("--session <name>", "name of the saved session")
    .option("--session-file <path>", "path to a storageState file")
    .option("--channel <channel>", "system browser channel, e.g. chrome — drives your installed Chrome (no bundled-Chromium download; helps OAuth)")
    .option("--checklist <file>", "checklist file — guides what to test")
    .option("--style <s>", "planning style: happy | negative | coverage | all")
    .option("--fresh", "ignore prior runs for this URL — generate a full set, don't dedupe against past cases")
    .option("--routing <preset>", "role-routing preset: fast (Groq worker) | volume (OpenRouter worker) | volume-fast (Anthropic codegen, cheap judge on OpenRouter) (sets LLM_ROUTING)")
    .option("--critique", "self-critique pass after design: prune weak cases + top up technique gaps (1 extra worker-tier LLM call)")
    .option("--flow", "follow in-app navigation across pages and design multi-page journey cases (opt-in)")
    .option("--max-pages <n>", "max pages to crawl with --flow (page cap; default 3)")
    .option("--setup", "for journeys (--flow): plan + emit starting-state setup (fixture / API seed; manual fallback)")
    .option("--gaps", "suggest cases for the top untested surface (the coverage view is always emitted)")
    .option("--permits <file>", PERMITS_HELP)
    .option("--flows <file>", "#230: saved API flows (JSON) — write data and sign-in preconditions as those flows, not as UI steps")
    .option("--headed", "visible browser (debug)")
    .option("--api-origin <list>", "#229: origins besides --url's whose API requests go into openapi.derived.json (comma-separated, e.g. https://api.example.com); lib backend")
    .option("--decider <provider>", DECIDER_FLAG_HELP)
    .option("--decider-shadow", DECIDER_SHADOW_HELP)
    .action(
      async (opts: {
        url?: string;
        envFile?: string;
        session?: string;
        sessionFile?: string;
        channel?: string;
        checklist?: string;
        style?: string;
        headed?: boolean;
        routing?: string;
        fresh?: boolean;
        critique?: boolean;
        flow?: boolean;
        maxPages?: string;
        setup?: boolean;
        gaps?: boolean;
        flows?: string;
        permits?: string;
        apiOrigin?: string;
        decider?: string;
        deciderShadow?: boolean;
      }) => {
        const config = resolveConfig({ routing: opts.routing, channel: opts.channel, decider: opts.decider, deciderShadow: opts.deciderShadow });
        const checklistText = opts.checklist ? await readInputFile(opts.checklist, "Checklist") : undefined;
        // #80: --style resolves to a house-style pack file (prompts/styles/<v>.md or a path) → {{style}} slot,
        // else the built-in inline hint (happy/negative/coverage). Methodology is never touched.
        const styleText = await resolveStyleText(opts.style);
        const { url, environment } = await environmentForRun({ url: opts.url, envFile: opts.envFile });
        process.stderr.write(`▸ Designing test cases for ${url}${opts.session ? ` (session: ${opts.session})` : ""}…\n`);
        const progress = makeCliProgress({
          write: (s) => void process.stderr.write(s),
          isTTY: Boolean(process.stderr.isTTY),
          now: Date.now,
        });
        const result = await runDesign({
          url,
          environment,
          config,
          sessionName: opts.session,
          sessionFile: opts.sessionFile,
          checklistText,
          style: opts.style,
          styleText,
          headed: opts.headed,
          fresh: opts.fresh,
          critique: opts.critique,
          flow: opts.flow,
          maxPages: opts.flow ? Number(opts.maxPages) || 3 : undefined,
          apiOrigins: opts.apiOrigin,
          setup: opts.setup,
          gaps: opts.gaps,
          apiFlows: opts.flows ? await loadApiFlows(resolve(opts.flows)) : undefined,
          permitsFile: opts.permits,
          onProgress: progress.event,
        }).finally(() => progress.stop());

        process.stdout.write(
          `\n=== ${result.testCases.length} test cases → ${displayPath(result.runDir)}/testcases/ ===\n`,
        );
        for (const tc of result.testCases) {
          const exec = tc.execution === "manual" ? "MTC/manual" : "ATC/auto";
          process.stdout.write(`[${exec} · ${tc.priority}/${tc.type}] ${tc.title}\n`);
        }
        for (const f of result.testCaseFiles) process.stdout.write(`  ${displayPath(f)}\n`);
        if (result.scores.length > 0) {
          process.stdout.write("\n=== Metrics ===  (↑ higher is better · ↓ lower is better)\n");
          for (const s of result.scores) {
            const g = dirGlyph(s.name);
            process.stdout.write(`  ${s.name}${g ? ` ${g}` : ""}: ${s.value.toFixed(2)}${s.comment ? ` — ${s.comment}` : ""}\n`);
          }
        }
        printCost(result.cost);
      },
    );

  // H-05 (ADR-0027): the user's own suite becomes a run that `automate --diff` re-runs.
  program
    .command("ingest")
    .description("Read an existing Playwright suite (cases, steps, locators) into runs/<id>/suite.json, for `automate --run <id> --validate --diff <base>`")
    .requiredOption("--dir <dir>", "the folder of your specs (e.g. tests/)")
    .option("--config <file>", "your playwright.config.* (default: the nearest one from --dir upward)")
    .action(async (opts: { dir: string; config?: string }) => {
      const { runDir, suite } = await createIngestRun({ dir: opts.dir, config: opts.config });
      const tests = suite.files.flatMap((f) => f.tests);
      process.stdout.write(`
=== ${tests.length} test(s) in ${suite.files.length} file(s) → ${displayPath(runDir)}/suite.json ===
`);
      for (const f of suite.files) {
        for (const t of f.tests) process.stdout.write(`  ${f.path}:${t.line} ${[...t.describe, t.title].join(" › ")} — ${t.steps.length} step(s), ${t.locators.length} locator(s)
`);
      }
      process.stdout.write(`
Next: cairn automate --run ${displayPath(runDir)} --validate --diff <base> --app-repo <app>
`);
    });

  program
    .command("automate")
    .description("Generate @playwright/test from ready cases (runs/<id>/testcases/*.md), or from one human-authored case (--case)")
    .option("--run <dir>", "run folder: runs/<id>, a bare <id>, or an absolute path (Git Bash: quote or use /)")
    .option("--case <file>", "ADR-0024: a human-authored case (Markdown: front matter + steps; style: free | gherkin) → a spec whose test.step()s are its steps, in a new run")
    .option("--url <url>", "with --case: the page the case starts on (else --env-file's baseUrl, else the case's url:)")
    .option("--repo <dir>", "with --case: the target repo — its page objects / helpers / step definitions are reused, and a playwright.config.* there takes the spec")
    .option("--app <file>", "#405, with --case: a desktop app with a Chromium window (JSON: exe, args, env, profile) — the spec starts its own copy with a clean profile; no url, session or --env-file")
    .option("--recording <file>", "a browser recording of the case's steps (Plune recording context); default with --run: <run>/recording.json when present")
    .option("--seed <file>", "with --case: the seed spec that bootstraps the environment (auth, fixtures, data); else the case's seed:")
    .option("--validate", "run the generated tests (a session is required)")
    .option("--diff <base>", "K2: with --run --validate, re-run the specs this run delivered and read the app's `git diff <base>..HEAD` (or <base>..<head>) first: drift is repaired, an intended change becomes test.fixme with a diagnosis")
    .option("--app-repo <dir>", "with --diff: the app's git repository (default: the current directory)")
    .option("--apply-repair", "with --diff: write the repaired / fixme-marked spec where it was delivered; without it only runs/<id>/repair.diff is written")
    .option("--clear-quarantine", "with --diff on an ingested suite: forget the quarantined tests (runs/<id>/quarantine.json) before the run")
    .option("--env-file <path>", ENV_FILE_HELP + " — applied for --validate")
    .option("--session <name>", "session name for validation")
    .option("--session-file <path>", "path to storageState for validation")
    .option("--channel <channel>", "system browser channel, e.g. chrome — validate on your installed Chrome (no bundled-Chromium download)")
    .option("--routing <preset>", "role-routing preset: fast (Groq worker) | volume (OpenRouter worker) | volume-fast (Anthropic codegen, cheap judge on OpenRouter) (sets LLM_ROUTING)")
    .option("--into-project [dir]", "write specs into an existing Playwright project's testDir (detect playwright.config.*; respects testDir/naming) instead of runs/<id>/tests")
    .option("--screencast", "with --validate: record a .webm per scenario (with step chapters) → runs/<id>/screencasts/ for the review gate")
    .option("--decider <provider>", DECIDER_FLAG_HELP)
    .option("--decider-shadow", DECIDER_SHADOW_HELP)
    .option("--flows <file>", "#230: saved API flows (JSON) — specs take their data and sign-in from the flows' Playwright fixture (api-flows.fixture.ts, written beside them)")
    .option("--mailbox", MAILBOX_HELP)
    .option("--ui-checks", UI_CHECKS_HELP)
    .option("--strict-exit", `with --validate: ${STRICT_EXIT_HELP}`)
    .option("--allow-mutations", "#230: with --flows, flows that change data may run against the API's address (the flow file's baseUrl, else the run's origin); off: their tests are skipped. #285: with --validate, the tests may send POST/PUT/PATCH/DELETE to the run's origin and that API; off: the write guard blocks them and names them in the run log")
    .option("--permits <file>", PERMITS_HELP)
    .action(
      async (opts: { run?: string; case?: string; url?: string; repo?: string; app?: string; recording?: string; seed?: string; diff?: string; appRepo?: string; applyRepair?: boolean; clearQuarantine?: boolean; envFile?: string; validate?: boolean; session?: string; sessionFile?: string; channel?: string; routing?: string; intoProject?: boolean | string; screencast?: boolean; flows?: string; permits?: string; allowMutations?: boolean; decider?: string; deciderShadow?: boolean; mailbox?: boolean; uiChecks?: boolean; strictExit?: boolean }) => {
        const config = resolveConfig({ routing: opts.routing, channel: opts.channel, decider: opts.decider, deciderShadow: opts.deciderShadow, mailbox: opts.mailbox, uiChecks: opts.uiChecks });
        const mailbox = mailboxForConfig(config);
        if (opts.strictExit && !opts.validate) throw new Error("--strict-exit reports what the validation proved: give it with --validate.");
        if (!opts.run === !opts.case) throw new Error("Give exactly one of --run <dir> or --case <file>.");
        if (opts.run && (opts.url || opts.repo || opts.seed)) process.stderr.write("⚠ --url, --repo and --seed work only with --case; ignored with --run.\n");
        if (opts.app && !opts.case) throw new Error("--app needs --case <file>: the case is automated in the app's window.");
        if (opts.app && (opts.url || opts.channel || opts.envFile)) throw new Error("--app opens the app's own window: --url, --channel and --env-file do not work with it.");
        if (opts.diff !== undefined && (opts.case || !opts.validate)) throw new Error("--diff re-runs the specs a run delivered: give it with --run <dir> --validate.");
        if (opts.diff === undefined && (opts.appRepo || opts.applyRepair)) process.stderr.write("⚠ --app-repo and --apply-repair work only with --diff; ignored.\n");
        // ADR-0024: a human case opens its own run; the rest is the same automate.
        const prepared = opts.case
          ? await prepareCaseRun({
              caseFile: opts.case,
              url: opts.url ?? (opts.envFile ? (await environmentForRun({ envFile: opts.envFile })).url : undefined),
              repoDir: opts.repo,
              seedFile: opts.seed,
              desktop: opts.app !== undefined,
            })
          : undefined;
        const runArg = prepared?.runDir ?? opts.run ?? "";
        process.stderr.write(`▸ Automating ${opts.case ? `the case ${displayPath(opts.case)}` : "cases"} from ${displayPath(runArg)}…\n`);
        if (opts.allowMutations && !opts.flows && !opts.validate) process.stderr.write("⚠ --allow-mutations has no effect without --flows or --validate.\n");
        if (mailbox) process.stderr.write("▸ Mailbox/TOTP steps on (Mailsac; key from MAILSAC_API_KEY)\n");
        const progress = makeCliProgress({
          write: (s) => void process.stderr.write(s),
          isTTY: Boolean(process.stderr.isTTY),
          now: Date.now,
        });
        const environment = opts.validate && !opts.app ? await loadEnvironment({ file: opts.envFile }) : undefined;
        const result = await runAutomate({
          runDir: runArg,
          caseRun: prepared?.caseRun,
          ...(opts.recording ? { recordingFile: opts.recording } : {}),
          ...(opts.app ? { appFile: resolve(opts.app) } : {}),
          config,
          environment,
          validate: opts.validate,
          sessionName: opts.session,
          sessionFile: opts.sessionFile,
          intoProject: opts.intoProject !== undefined && opts.intoProject !== false,
          projectDir: typeof opts.intoProject === "string" ? opts.intoProject : undefined,
          screencast: opts.screencast,
          apiFlows: opts.flows ? await loadApiFlows(resolve(opts.flows)) : undefined,
          permitsFile: opts.permits,
          allowMutations: opts.allowMutations,
          ...(mailbox ? { mailbox } : {}),
          diffRange: opts.diff,
          appRepo: opts.appRepo,
          applyRepair: opts.applyRepair,
          clearQuarantine: opts.clearQuarantine,
          onProgress: progress.event,
        }).finally(() => progress.stop());
        const dest = result.projectTestDir ? displayPath(result.projectTestDir) : `${displayPath(result.runDir)}/tests/`;
        process.stdout.write(
          `\n=== ${result.specFiles.length} spec files → ${dest} ===\n`,
        );
        for (const f of result.specFiles) process.stdout.write(`  ${displayPath(f)}\n`);
        if (result.validation) {
          process.stdout.write(
            `\nValidation: ${Math.round(result.validation.greenRatio * 100)}% green out of ${result.validation.results.length} tests\n`,
          );
        }
        // ADR-0024: scenario step ↔ test.step(), as found in the code (step-map.json in the run).
        if (result.stepMap) {
          process.stdout.write("\nCase steps → test.step():\n");
          for (const e of result.stepMap) {
            process.stdout.write(`  ${e.testStep ? "✓" : "✗"} ${e.index}. ${e.step}${e.testStep ? ` → ${e.file}` : " — no test.step() in the spec"}\n`);
          }
        }
        // #408: said next to the green share, because a spec that lost a check is green too.
        if (result.unmatchedExpected) {
          process.stdout.write("\nExpected results no assertion names — check them by hand:\n");
          for (const e of result.unmatchedExpected) process.stdout.write(`  ✗ ${e}\n`);
        }
        if (result.droppedByRepair) {
          process.stdout.write("\nChecks and actions a repair removed from the spec:\n");
          for (const d of result.droppedByRepair) process.stdout.write(`  attempt ${d.attempt}: ${d.matcher} ${d.before} → ${d.after}; gone: ${d.gone.join(" | ")}\n`);
        }
        // #360: what --repo offered the codegen, and which of it the spec imports.
        if (result.reusables) {
          const used = result.reusables.filter((r) => r.used).length;
          process.stdout.write(`\nReusables from --repo: ${result.reusables.length} found · ${used} imported by the spec\n`);
          for (const r of result.reusables) process.stdout.write(`  ${r.used ? "✓" : "✗"} ${r.file}\n`);
        }
        // ADR-0022: said out loud, so nobody mistakes an unrepaired failure for a test problem.
        if (result.notRepaired?.length) {
          process.stdout.write("\nNot repaired — likely an app bug or a broken environment:\n");
          for (const t of result.notRepaired) {
            process.stdout.write(`  ${t.test} — ${t.category} (confidence ${t.confidence.toFixed(2)})\n`);
          }
        }
        // ADR-0022: no silent replacement — the reviewer sees which tests may now target another element.
        if (result.healed?.length) {
          process.stdout.write("\nLocators healed — offered to the repair, matched exactly once on the page:\n");
          for (const h of result.healed) {
            process.stdout.write(`  ${h.test}: ${h.from} → ${h.to} (confidence ${h.confidence.toFixed(2)})\n`);
          }
        }
        // K2 (ADR-0025): each red test's verdict, and the replay of the drifted ones.
        if (result.diffRepair) {
          const k = result.diffRepair;
          process.stdout.write(`\nApp diff ${k.range}${k.noDiff ? ` — not read (${k.noDiff}); repaired as before` : ""}:\n`);
          for (const v of k.verdicts) {
            const replay = result.validation?.results.find((r) => r.test === v.test)?.status === "passed" ? "✓" : "✗";
            const renames = k.renames?.filter((r) => r.test === v.test);
            const mark = v.verdict !== "drift" ? `fixme ${v.test} — ${v.verdict}` : renames
              ? `${k.replayed && renames.length ? replay : "✎"} ${v.test} — drift, ${renames.length ? renames.map((r) => `"${r.from}" → "${r.to}"`).join(", ") : "no locator text the diff renamed; not repaired"}`
              : k.notKept.includes(v.test) ? `✗ ${v.test} — drift, repair not kept (its file holds a fixme test)` : `${replay} ${v.test} — drift, repaired`;
            process.stdout.write(`  ${mark}: ${v.diagnosis}${v.hunk ? ` [diff: ${v.hunk}]` : ""}\n`);
          }
          // K3 / K4 (ADR-0028): the suite-level cause, each red test's cause, the quarantined tests.
          if (k.suiteFailure) process.stdout.write(`  ⚠ ${k.suiteFailure.reason} — cause: ${k.suiteFailure.cause}\n`);
          if (k.causes?.length) process.stdout.write(`  Causes:\n${k.causes.map((c) => `    ${c.test} — ${c.cause}${c.signal ? ` (${c.signal})` : c.by === "model" ? " (diagnosis)" : ""}\n`).join("")}`);
          if (k.quarantined?.length) process.stdout.write(`  Quarantined (no calls; --clear-quarantine to retry): ${k.quarantined.join(", ")}\n`);
          process.stdout.write(`  Repair diff: ${displayPath(k.diffFile)}${k.applied ? " (applied)" : " (not applied — --apply-repair writes it to the spec)"}\n`);
        }
        if (result.decider) {
          const d = result.decider;
          process.stdout.write(
            `\nDecision layer (${d.provider}): ${d.calls} decisions · ${d.calls - d.fallbacks.length} answered · ${d.fallbacks.length} fallback(s)` +
              `${d.fallbacks.length ? " — the current path ran instead" : ""}\n`,
          );
        }
        printCost(result.cost);
        // L1-04 (Box 4): same consolidated footer as `explore` — pass/fail · cost · budget · path.
        process.stdout.write("\n");
        for (const line of renderRunSummary({
          runDir: result.runDir,
          validation: result.validation,
          cost: result.cost,
          budget: result.budget,
          repair: result.repairBudget,
          stoppedEarly: result.stoppedEarly,
        })) {
          process.stdout.write(`${line}\n`);
        }
        if (opts.strictExit) process.exitCode = strictExitCode(result.validation);
      },
    );

  // Browser setup (0.3.3): install Chromium via CAIRN'S OWN Playwright (matches the version cairn
  // launches), and diagnose the setup. These replace the generic `npx playwright install` guidance.
  program
    .command("install-browsers")
    .description("Download the Chromium build Cairn drives — uses Cairn's OWN Playwright, so the revision always matches")
    .action(async () => {
      const res = await installBrowsers({ onLog: (s) => process.stderr.write(s) });
      if (res.ok) {
        process.stdout.write(`\n✓ Chromium installed for Cairn's Playwright ${res.playwrightVersion}.\n`);
      } else {
        process.stderr.write(
          "\n✗ Browser install failed (see output above). You can also drive system Chrome with --channel chrome.\n",
        );
        process.exitCode = 1;
      }
    });

  program
    .command("doctor")
    .description("Diagnose the setup: Cairn's Playwright and the Chromium it expects (with the fix for a missing build), the decision layer when DECIDER is set, and the test mailbox (MAILSAC_API_KEY)")
    .action(async () => {
      for (const line of doctorReport()) process.stdout.write(`${line}\n`);
      for (const line of await deciderDoctorReport(process.env)) process.stdout.write(`${line}\n`);
      for (const line of await mailboxDoctorReport(process.env)) process.stdout.write(`${line}\n`);
    });

  program
    .command("promote")
    .description("Promote manual MTC case(s) to automatable ATC (.md only; run `automate` to generate code)")
    .requiredOption("--run <dir>", "run folder: runs/<id>, a bare <id>, or an absolute path (Git Bash: quote or use /)")
    .requiredOption("--cases <ids>", "comma-separated MTC ids, e.g. MTC-DEMO-001,MTC-DEMO-003")
    .option("--session <name>", "session for the live selector fallback")
    .option("--session-file <path>", "storageState path for the live selector fallback")
    .action(
      async (opts: { run: string; cases: string; session?: string; sessionFile?: string }) => {
        const config = loadConfig(process.env);
        const runDir = await resolveRunDir(opts.run, { runsBaseDir: defaultRunsBaseDir() });
        const ids = opts.cases.split(",").map((s) => s.trim()).filter(Boolean);

        // Live fallback only when a session is provided (best-effort — see note).
        let collectLive: PromoteDeps["collectLive"];
        let storageState: StorageState | undefined;
        if (opts.sessionFile) storageState = await new SessionStore(resolve(".auth")).loadFile(resolve(opts.sessionFile));
        else if (opts.session) storageState = await new SessionStore(resolve(".auth")).load(opts.session);
        if (storageState) {
          collectLive = async (url: string, refs: string[]): Promise<Map<string, string>> => {
            const gateway = makeGateway({ backend: config.browser.backend, storageState, channel: config.browser.channel });
            try {
              await gateway.observe({ url });
              const verified = await gateway.verify(refs.map((ref) => ({ ref, role: "", name: undefined, interactive: true, rank: 0 })));
              const out = new Map<string, string>();
              for (const v of verified) if (v.verified) out.set(v.ref, locatorFor(v));
              return out;
            } finally {
              await gateway.close();
            }
          };
        }

        process.stderr.write(`▸ Promoting ${String(ids.length)} case(s) from ${displayPath(opts.run)}…\n`);
        for (const id of ids) {
          const res = await promoteCase(runDir, id, { collectLive });
          process.stdout.write(`${res.oldId} → ${res.newId}${res.warning ? ` (⚠ ${res.warning})` : ""}\n`);
        }
        process.stdout.write(`\nDone. Run \`cairn automate --run ${displayPath(runDir)}\` to generate code for the new ATC case(s).\n`);
      },
    );

  program
    .command("view <runDir>")
    .description("Build view.html in a finished run: its screencast video with the steps as chapters (offline, one file)")
    .option("--open", "open the page in the default browser")
    .action(async (runArg: string, opts: { open?: boolean }) => {
      const runDir = await resolveRunDir(runArg, { runsBaseDir: defaultRunsBaseDir() });
      try {
        const file = await writeRunView(runDir);
        process.stdout.write(`${file}\n`);
        if (opts.open) openInBrowser(file);
      } catch (err) {
        process.stderr.write(`✗ ${err instanceof Error ? err.message : String(err)}\n`);
        process.exitCode = 1;
      }
    });

  // `cairn session <capture|ls|rm>` — first-class management of saved login sessions (L1-05).
  const session = program.command("session").description("Manage saved login sessions (.auth/)");

  session
    .command("capture")
    .description("Capture a login session interactively (opens a headed browser; press Enter when logged in)")
    .requiredOption("--url <loginUrl>", "login page URL to open")
    .option("--name <name>", "session name (default: derived from the URL host)")
    .option("--channel <channel>", "browser channel, e.g. chrome (helps with OAuth; default from config)")
    .option("--dir <dir>", "sessions directory", ".auth")
    .action(runCapture);

  session
    .command("ls")
    .description("List saved sessions")
    .option("--dir <dir>", "sessions directory", ".auth")
    .action(async (opts: { dir: string }) => {
      const names = await new SessionStore(resolve(opts.dir)).list();
      if (names.length === 0) {
        process.stdout.write(
          "No saved sessions. Capture one: cairn session capture --url <loginUrl> --name <name>\n",
        );
        return;
      }
      process.stdout.write(`Saved sessions (${opts.dir}):\n`);
      for (const n of names) process.stdout.write(`  ${n}\n`);
    });

  session
    .command("rm <name>")
    .description("Remove a saved session")
    .option("--dir <dir>", "sessions directory", ".auth")
    .action(async (name: string, opts: { dir: string }) => {
      const removed = await new SessionStore(resolve(opts.dir)).remove(name);
      process.stdout.write(removed ? `✓ Removed session "${name}".\n` : `No session "${name}" to remove.\n`);
    });

  // Flat alias: `cairn login` == `cairn session capture` (issue #27 — acceptable shorthand).
  program
    .command("login")
    .description("Alias for `cairn session capture` — capture a login session interactively")
    .requiredOption("--url <loginUrl>", "login page URL to open")
    .option("--name <name>", "session name (default: derived from the URL host)")
    .option("--channel <channel>", "browser channel, e.g. chrome (helps with OAuth; default from config)")
    .option("--dir <dir>", "sessions directory", ".auth")
    .action(runCapture);

  // C1-01: GATED modality stubs (ui|e2e, api, unit, docs). Discoverable placeholders with ZERO
  // generation logic — each dispatches through runModality, which prints the coming-soon notice and
  // exits 0. #21–24 stay gated behind a named-user pull (L-G2 / #25): build by demand, one at a time.
  for (const m of MODALITIES.filter((x) => x.gated)) {
    const c = program
      .command(m.name)
      .description(`${m.summary} — coming soon (gated; see L-G2)`)
      .action(async () => {
        await runModality(m.name, {});
      });
    if (m.aliases?.length) c.aliases(m.aliases);
  }

  program
    .command("mcp")
    .description("run an MCP server (stdio) exposing explore/design as tools for Claude Code / Cursor")
    .action(async () => {
      // Lazy: @modelcontextprotocol/server is an OPTIONAL dependency — keep it off every other code path.
      let startMcpServer: typeof import("../mcp/server.js")["startMcpServer"];
      try {
        ({ startMcpServer } = await import("../mcp/server.js"));
      } catch (e) {
        const { code, message } = e as { code?: string; message?: string };
        // The package name quoted as Node names a missing package, not a path into an installed one whose own import failed.
        if (code !== "ERR_MODULE_NOT_FOUND" || !/['"]@modelcontextprotocol\/(server|core)\b/.test(message ?? "")) throw e;
        // Nothing on stdout: an MCP client reads it as protocol.
        process.stderr.write(
          "[cairn] `cairn mcp` needs the optional MCP server package, which is not installed.\n" +
            "  Install:  npm i @modelcontextprotocol/server\n",
        );
        process.exitCode = 1;
        return;
      }
      await startMcpServer();
    });

  program
    .command("ci")
    .description("CI / PR bot (#50): run cairn on a PR from GitHub Action inputs/env, post a summary comment, optionally open a follow-up PR")
    .action(async () => {
      // Thin wrapper: all config comes from the action's inputs (INPUT_* env) + the GitHub event.
      const { startCi } = await import("../ci/index.js");
      await startCi();
    });

  return program;
}

/**
 * Run the CLI. Shared by the primary `cairn` entry (this file) and the deprecated
 * `lex-bot` alias shim (./lex-bot.ts), so both go through the exact same code path.
 */
export async function runCli(): Promise<void> {
  const program = buildProgram();
  const cliArgs = process.argv.slice(2);
  if (cliArgs.length === 0 && process.stdin.isTTY && process.stdout.isTTY) {
    // No command in an interactive terminal → launch the TUI (lazy: keeps React/Ink
    // out of every other code path, incl. library embedders).
    const { mountTui } = await import("../tui/index.js");
    await mountTui();
  } else if (cliArgs.length === 0) {
    // No command but non-TTY (pipe/CI) → print usage instead of crashing Ink raw-mode.
    program.outputHelp();
  } else {
    await program.parseAsync(process.argv).catch((e: unknown) => {
      process.stderr.write(`${(e as Error).message}\n`);
      process.exitCode = 1;
    });
  }
}

// Auto-run only when invoked directly as the `cairn` bin — NOT when imported by the
// `lex-bot` alias shim (which calls runCli() itself after printing the deprecation notice).
// isMainEntry resolves symlinks, so this still fires under `npm link` and `npm i -g` on
// Linux/macOS (where the global bin is a symlink) — a naive URL compare would silently no-op.
if (isMainEntry(process.argv[1], import.meta.url)) {
  await runCli();
}
