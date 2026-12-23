import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import { chromium } from "@playwright/test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { studyDesktopApp } from "../../src/agent/desktop-case.js";
import { ArtifactStore } from "../../src/artifacts/index.js";
import { DESKTOP_FIXTURE_FILE, withDesktopFixture } from "../../src/validate/desktop-fixture.js";
import { validateSuite, type ValidateOptions } from "../../src/validate/index.js";
import { zipEntries } from "../../src/validate/trace-chapters.js";

// Run directories must live INSIDE the project: spec files resolve @playwright/test via node_modules.
const BASE = join(process.cwd(), "runs", ".itest-desktop-fixture");
const SECRET = "app-env-value-5b1f0c";

/** The app's window: it remembers its visits in its profile, and saves with a POST. */
const PAGE = `<!doctype html><title>Notes</title><h1>Notes</h1><p>visits <output></output></p>
<button onclick="fetch('/save', { method: 'POST', body: 'x' }).catch(() => {}).then(() => { this.textContent = 'Saved'; })">Save</button>
<script>
  localStorage.visits = Number(localStorage.visits ?? 0) + 1;
  document.querySelector('output').textContent = localStorage.visits;
</script>`;

/** The bundled Chromium stands for the app. It tells the server its process id, so a test can see that process gone. */
const REPORT_PID = `
const reportPid = async (page) => {
  const cdp = await page.context().browser().newBrowserCDPSession();
  const { processInfo } = await cdp.send('SystemInfo.getProcessInfo');
  await page.evaluate((id) => fetch('/pid?' + id), processInfo.find((p) => p.type === 'browser').id);
};`;

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("#405 generated specs run against a desktop app", () => {
  let server: Server;
  let url = "";
  let temp = "";
  let appFile = "";
  const requests: string[] = [];
  const pids = (): number[] => requests.flatMap((r) => (r.startsWith("GET /pid?") ? [Number(r.slice(9))] : []));
  const writes = (): string[] => requests.filter((r) => !r.startsWith("GET"));
  /** What the app's own starts left in the temp folder, which these tests have to themselves. */
  const profiles = async (): Promise<string[]> => (await readdir(join(temp, "tmp"))).filter((f) => f.startsWith("cairn-app-"));
  const saved = { TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP, TMP: process.env.TMP };

  const describeApp = async (name: string, app: object): Promise<string> => {
    const file = join(temp, name);
    await writeFile(file, JSON.stringify(app), "utf8");
    return file;
  };
  const chromiumApp = (page: string): object => ({
    exe: chromium.executablePath(),
    args: ["--headless=new", "--no-sandbox", "--remote-debugging-port={port}", "--user-data-dir={profile}", page],
    env: { APP_TOKEN: SECRET },
  });
  const validate = async (name: string, files: { path: string; content: string }[], opts: ValidateOptions = {}) => {
    const run = await new ArtifactStore(BASE).openRun(name);
    await run.writeSuite(withDesktopFixture({ files }));
    return { dir: run.dir, report: await validateSuite(run.dir, { reruns: 1, workers: 1, appFile, ...opts }) };
  };

  beforeAll(async () => {
    await rm(BASE, { recursive: true, force: true });
    temp = await mkdtemp(join(tmpdir(), "cairn-itest-desktop-"));
    await mkdir(join(temp, "tmp"));
    process.env.TMPDIR = process.env.TEMP = process.env.TMP = join(temp, "tmp");
    server = createServer((req, res) => {
      requests.push(`${req.method} ${req.url}`);
      res.setHeader("content-type", "text/html");
      // a frame from another site: Chromium gives it a process of its own
      res.end(req.url === "/framed" ? `<iframe src="${url.replace("127.0.0.1", "localhost")}/"></iframe>` : PAGE);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const addr = server.address();
    url = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
    appFile = await describeApp("app.json", chromiumApp(url));
  });
  beforeEach(() => {
    requests.length = 0;
  });
  afterAll(async () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    await rm(temp, { recursive: true, force: true });
    await rm(BASE, { recursive: true, force: true });
  });

  it("Validate · validateSuite · a right spec is green and a wrong one red on the app's window, with the video, trace and page snapshot; process, profile and env value are gone", async () => {
    const { dir, report } = await validate(
      "green-red",
      [
        {
          path: "notes/notes.spec.ts",
          content: `import { test, expect, type Page } from '@playwright/test';${REPORT_PID}
const visits = (page: Page) => page.getByRole('status');
test('right', async ({ page }) => {
  await reportPid(page);
  await expect(visits(page)).toHaveText('1');
  await page.waitForTimeout(3000); // the browser's first screencast frame comes up to 2.5 s after the page
});
test('wrong', async ({ page }) => {
  await reportPid(page);
  await expect(visits(page)).toHaveText('7', { timeout: 500 });
});
test('stuck', async ({ page }) => {
  await page.getByRole('button', { name: 'Remove' }).click({ timeout: 500 });
});`,
        },
      ],
      { screencast: true },
    );

    expect(report.results.map((r) => [r.test, r.status, r.error])).toEqual([
      ["right", "passed", undefined],
      ["wrong", "failed", expect.stringContaining("toHaveText")],
      ["stuck", "failed", expect.stringContaining("Timeout 500ms exceeded")],
    ]);
    expect(report.results[2]?.pageSnapshot).toContain('heading "Notes"');
    expect(report.screencasts?.map((s) => s.test)).toEqual(["right", "wrong", "stuck"]);
    expect(report.screencasts!.every((s) => s.trace?.endsWith("trace.zip"))).toBe(true);
    expect((await readFile(join(dir, report.screencasts![0]!.video))).length).toBeGreaterThan(0);

    expect(pids()).toHaveLength(2);
    expect(pids().filter(alive)).toEqual([]);
    expect(await profiles()).toEqual([]);

    const files = (await readdir(dir, { recursive: true, withFileTypes: true })).filter((f) => f.isFile());
    expect(files.map((f) => f.name)).toContain(DESKTOP_FIXTURE_FILE);
    for (const f of files) {
      const bytes = await readFile(join(f.parentPath, f.name));
      expect((f.name.endsWith(".zip") ? Buffer.concat([...zipEntries(bytes).values()].map((read) => read())) : bytes).includes(SECRET), f.name).toBe(false);
    }
  }, 120_000);

  it("Automate · studyDesktopApp · a secret of `env` the start window shows is masked before the prompt", async () => {
    const token = "tok-{braces}-5b1f0c";
    const shown = `data:text/html,<h1>Token ${encodeURIComponent(token)}</h1><button>Save</button>`;
    const file = await describeApp("shows-token.json", { ...chromiumApp(shown), env: { APP_TOKEN: token, APP_DEBUG: "1", APP_DIR: "{profile}" } });

    const study = await studyDesktopApp(file);

    expect(study.secrets).toEqual([token]);
    expect(study.ariaSnapshot).toContain("Save");
    expect(study.ariaSnapshot).toContain("Token");
    expect(study.ariaSnapshot).not.toContain(token);
  }, 60_000);

  it("Validate · validateSuite · two specs in parallel have an app and a profile each: neither sees the other's localStorage", async () => {
    const spec = (name: string): { path: string; content: string } => ({
      path: `${name}.spec.ts`,
      content: `import { test, expect } from '@playwright/test';${REPORT_PID}
test('${name}', async ({ page }) => {
  await reportPid(page);
  await page.evaluate(() => { localStorage.mine = '${name}'; });
  // both windows are open and written to before either is read
  await expect.poll(() => page.evaluate(() => fetch('/pid-count').then((r) => r.headers.get('x-pids')))).toBe('2');
  expect(await page.evaluate(() => ({ ...localStorage }))).toEqual({ visits: '1', mine: '${name}' });
});`,
    });
    server.prependListener("request", (_req, res) => res.setHeader("x-pids", String(pids().length)));

    const { report } = await validate("parallel", [spec("one"), spec("two")], { workers: 2 });

    expect(report.results.map((r) => [r.test, r.status, r.error])).toEqual([
      ["one", "passed", undefined],
      ["two", "passed", undefined],
    ]);
    expect(new Set(pids()).size).toBe(2);
    expect(pids().filter(alive)).toEqual([]);
    expect(await profiles()).toEqual([]);
  }, 120_000);

  it("Validate · validateSuite · an app that does not start fails its test with the reason, gets the port the WebView2 way, and leaves no profile", async () => {
    const seen = join(temp, "seen.json");
    const args = ["-e", "require('fs').writeFileSync(process.argv[1], JSON.stringify([process.env.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS, process.argv[2], require('fs').existsSync(process.argv[2])])); process.exit(3)", seen, "{profile}"];
    const broken = await describeApp("broken.json", { exe: process.execPath, args, env: { WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: "--lang=en", APP_TOKEN: SECRET } });
    const absent = await describeApp("absent.json", { exe: "./no-such-app" });
    const notJson = join(temp, "not.json");
    await writeFile(notJson, `{"env":{"APP_TOKEN":${SECRET}`, "utf8");
    const spec = { path: "a.spec.ts", content: "import { test } from '@playwright/test';\ntest('opens', async ({ page }) => { await page.title(); });\n" };
    const errorWith = async (name: string, file: string | undefined): Promise<string> => {
      const { report } = await validate(name, [spec], { appFile: file });
      expect(report.results.map((r) => r.status)).toEqual(["failed"]);
      return report.results[0]!.error!;
    };

    expect(await errorWith("broken", broken)).toMatch(/The app node\S* did not start: it ended with code 3\./);
    const [webview2, profile, existed] = JSON.parse(await readFile(seen, "utf8")) as [string, string, boolean];
    expect(webview2).toMatch(/^--lang=en --remote-debugging-port=\d+$/);
    expect(existed).toBe(true);
    expect(existsSync(profile)).toBe(false);
    expect(await errorWith("absent", absent)).toContain("The app no-such-app did not start: ENOENT.");
    expect(await errorWith("unset", undefined)).toContain("CAIRN_APP_FILE is not set");
    const unreadable = await errorWith("not-json", notJson);
    expect(unreadable).toContain("CAIRN_APP_FILE: not.json cannot be read as JSON.");
    expect(unreadable).not.toContain(SECRET);
    expect(await profiles()).toEqual([]);
  }, 120_000);

  const saves = (): { path: string; content: string } => ({
    path: "saves.spec.ts",
    content: `import { test, expect } from '@playwright/test';
test('saves', async ({ page }) => {
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByRole('button', { name: 'Saved' })).toBeVisible();
});
test('seeds through the page', async ({ page }) => {
  await page.request.post('${url}/seed');
});
test('reads', async ({ page }) => {
  expect((await page.request.get(page.url())).ok()).toBe(true);
});`,
  });

  it("Validate · validateSuite · the write guard stops the POST of the app's page and of page.request, and fails their tests", async () => {
    const log: string[] = [];
    const { report } = await validate("guarded", [saves()], { guardOrigins: [url], log: (l) => log.push(l) });

    expect(writes()).toEqual([]);
    expect(report.results.map((r) => [r.test, r.status])).toEqual([
      ["saves", "failed"],
      ["seeds through the page", "failed"],
      ["reads", "passed"],
    ]);
    expect(report.results[0]?.error).toContain(`The write guard blocked POST ${url}/save`);
    expect(report.results[1]?.error).toContain(`The write guard blocked POST ${url}/seed`);
    expect(log.some((l) => l.includes(`blocked POST ${url}/save`))).toBe(true);
  }, 120_000);

  it("Validate · validateSuite · the write guard lets a Tauri window's commands to its own native part through, and nothing beside them", async () => {
    const log: string[] = [];
    const commands = {
      path: "commands.spec.ts",
      content: `import { test, expect } from '@playwright/test';
test('sends commands', async ({ page }) => {
  await page.evaluate(() => Promise.all(['http://ipc.localhost/save', 'http://ipc.localhost:9/save', 'http://ipc.localhost.example/save']
    .map((u) => fetch(u, { method: 'POST', mode: 'no-cors', body: 'x' }).catch(() => undefined))));
  await expect(page.getByRole('heading')).toHaveText('Notes');
});`,
    };
    await validate("commands", [commands], { guardOrigins: [url], log: (l) => log.push(l) });
    expect(log.join("\n")).toContain("http://ipc.localhost:9");
    expect(log.join("\n")).toContain("http://ipc.localhost.example");
    expect(log.join("\n")).not.toMatch(/http:\/\/ipc\.localhost[ ,]/);
  }, 120_000);

  it("Validate · validateSuite · the write guard stops the POST of a frame that was open in the app before the test attached", async () => {
    const framed = await describeApp("framed.json", chromiumApp(`${url}/framed`));
    const spec = {
      path: "framed.spec.ts",
      content: `import { test } from '@playwright/test';
test('saves in the frame', async ({ page }) => {
  const frame = page.frameLocator('iframe');
  await frame.getByRole('button', { name: 'Save' }).click();
  await frame.getByRole('button', { name: 'Saved' }).waitFor();
});`,
    };

    const { report } = await validate("framed", [spec], { appFile: framed });

    expect(writes()).toEqual([]);
    expect(report.results[0]?.error).toMatch(/The write guard blocked POST http:\/\/localhost:\d+\/save/);
  }, 120_000);

  it("Validate · validateSuite --allow-mutations · the app's writes are sent and the tests pass", async () => {
    const { report } = await validate("allowed", [saves()], { guardOrigins: [url], allowWrites: true });

    expect(report.results.map((r) => [r.test, r.status, r.error])).toEqual([
      ["saves", "passed", undefined],
      ["seeds through the page", "passed", undefined],
      ["reads", "passed", undefined],
    ]);
    expect(writes()).toEqual(["POST /save", "POST /seed"]);
  }, 120_000);

  it("Validate · validateSuite · a spec's own connectOverCDP is refused, under the fixture's function name too; its own browser fixture is guarded", async () => {
    const { report } = await validate(
      "own-connection",
      [
        {
          path: "own.spec.ts",
          content: `import { test, chromium } from '@playwright/test';
const attach = async () => { await chromium.connectOverCDP('http://127.0.0.1:1'); };
test('own connection', async () => { await chromium.connectOverCDP('http://127.0.0.1:1'); });
test('own attach', async () => { await attach(); });
test('own window', async ({ browser }) => {
  const page = await browser.newPage();
  await page.goto('${url}/');
  await page.getByRole('button', { name: 'Save' }).click();
  await page.getByRole('button', { name: 'Saved' }).waitFor();
});`,
        },
      ],
      { guardOrigins: [url] },
    );

    expect(writes()).toEqual([]);
    expect(report.results.map((r) => r.status)).toEqual(["failed", "failed", "failed"]);
    expect(report.results[0]?.error).toContain("refuses chromium.connectOverCDP()");
    expect(report.results[1]?.error).toContain("refuses chromium.connectOverCDP()");
    expect(report.results[2]?.error).toContain(`The write guard blocked POST ${url}/save`);
  }, 120_000);
});
