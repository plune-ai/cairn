import { spawn, type ChildProcess } from "node:child_process";
import { cp, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";

/**
 * #405: a desktop app whose window is Chromium (WebView2, Electron), described in a JSON file (`--app <file>`).
 * `{port}` and `{profile}` in `args` and `env` are filled in at each start: a free debug port and a new empty folder.
 * With no `{port}` anywhere the port goes to WebView2 the way Playwright documents it.
 */
export const DesktopAppSchema = z
  .object({
    /** The program; a relative path is read from the folder of the JSON file. */
    exe: z.string().min(1),
    args: z.array(z.string()).default([]),
    env: z.record(z.string(), z.string()).default({}),
    /** A folder whose files each new `{profile}` starts with (saved data a case needs); relative as `exe`. Never written to. */
    profile: z.string().min(1).optional(),
    /** How long the window may take to show, in ms. */
    startTimeout: z.number().int().positive().default(60_000),
  })
  .strict();
export type DesktopApp = z.infer<typeof DesktopAppSchema>;

/** What a run drives instead of a browser of its own: an app it starts, or one already running. */
export type DesktopTarget = { app: DesktopApp } | { cdp: string };

export const WEBVIEW2_ARGS = "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS";

export async function loadDesktopApp(file: string): Promise<DesktopApp> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(file, "utf8"));
  } catch (e) {
    // A JSON error quotes the text around the mistake, which may be a secret of `env`.
    throw new Error(`--app: cannot read ${file}: ${e instanceof SyntaxError ? "it is not valid JSON" : (e as Error).message}`);
  }
  const parsed = DesktopAppSchema.safeParse(raw);
  // The issue's path and code only: a value may be a secret of `env`.
  if (!parsed.success) throw new Error(`--app: ${file} is not an app description: ${parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.code}`).join("; ")}`);
  const from = dirname(resolve(file));
  const { exe, profile } = parsed.data;
  return { ...parsed.data, exe: resolve(from, exe), ...(profile ? { profile: resolve(from, profile) } : {}) };
}

/** A debug port gives full control of the app, so only this computer's is accepted. */
export function loopbackEndpoint(url: string): string {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new Error("--cdp: give the address as http://127.0.0.1:<port>.");
  }
  const loopback = u.hostname === "localhost" || u.hostname === "[::1]" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(u.hostname);
  if (!["http:", "ws:"].includes(u.protocol) || !loopback) throw new Error("--cdp: only an address of this computer is accepted (http://127.0.0.1:<port>).");
  return url;
}

export interface RunningApp {
  endpoint: string;
  /** Ends the app this call started and removes its profile folder. */
  stop(): Promise<void>;
}

const freePort = (): Promise<number> =>
  new Promise((ok, fail) => {
    const s = createServer().once("error", fail);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address() as { port: number };
      s.close(() => ok(port));
    });
  });

/** The command line and environment of one start. Pure, so the placeholders are unit-tested without a process. */
export function startSpec(app: DesktopApp, port: number, profile: string): { args: string[]; env: Record<string, string> } {
  const fill = (s: string): string => s.replaceAll("{port}", String(port)).replaceAll("{profile}", profile);
  const named = [...app.args, ...Object.values(app.env)].some((s) => s.includes("{port}"));
  const env = Object.fromEntries(Object.entries(app.env).map(([k, v]) => [k, fill(v)]));
  if (!named) env[WEBVIEW2_ARGS] = [env[WEBVIEW2_ARGS], `--remote-debugging-port=${port}`].filter(Boolean).join(" ");
  return { args: app.args.map(fill), env };
}

export async function startDesktopApp(app: DesktopApp): Promise<RunningApp> {
  const port = await freePort();
  const profile = await mkdtemp(join(tmpdir(), "cairn-app-"));
  try {
    if (app.profile) await cp(app.profile, profile, { recursive: true });
  } catch (e) {
    await rm(profile, { recursive: true, force: true });
    throw new Error(`--app: the profile folder ${app.profile} cannot be copied (${(e as NodeJS.ErrnoException).code ?? "unknown error"}).`);
  }
  const { args, env } = startSpec(app, port, profile);
  let child: ChildProcess;
  try {
    child = spawn(app.exe, args, { env: { ...process.env, ...env }, stdio: "ignore" });
  } catch (e) {
    // A .cmd file on Windows, for one. The code only: the message can quote a value of `env`.
    await rm(profile, { recursive: true, force: true });
    throw new Error(`--app: ${app.exe} cannot be started (${(e as NodeJS.ErrnoException).code ?? "unknown error"}).`);
  }
  let ended: string | undefined;
  child.once("error", (e) => (ended = e.message));
  child.once("exit", (code, signal) => (ended ??= `it ended with ${signal ?? `code ${code}`}`));
  const stop = async (): Promise<void> => {
    if (ended === undefined) {
      const gone = new Promise<void>((ok) => child.once("exit", () => ok()));
      child.kill();
      await Promise.race([gone, new Promise((ok) => setTimeout(ok, 5_000).unref())]);
      // An app may ask "save changes?" or ignore the signal: its window must not outlive the run.
      if (ended === undefined) {
        child.kill("SIGKILL");
        await Promise.race([gone, new Promise((ok) => setTimeout(ok, 2_000).unref())]);
      }
    }
    // The webview lets go of its files a moment after the app ends.
    await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => undefined);
  };
  const endpoint = `http://127.0.0.1:${port}`;
  const until = Date.now() + app.startTimeout;
  for (;;) {
    const pages = await fetch(`${endpoint}/json/list`, { signal: AbortSignal.timeout(2_000) })
      .then((r) => r.json() as Promise<{ type?: string }[]>)
      .catch(() => []);
    if (pages.some((p) => p.type === "page")) return { endpoint, stop };
    if (ended !== undefined || Date.now() > until) {
      const why = ended ?? `no window with a debug port in ${app.startTimeout} ms`;
      await stop();
      throw new Error(`--app: ${app.exe} did not start: ${why}. An app that already runs may hand over to that window and end.`);
    }
    await new Promise((ok) => setTimeout(ok, 200));
  }
}
