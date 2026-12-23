import { ChildProcess } from "node:child_process";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DesktopAppSchema, WEBVIEW2_ARGS, loadDesktopApp, loopbackEndpoint, startDesktopApp, startSpec } from "../../src/browser/desktop.js";
import { makeGateway } from "../../src/browser/index.js";
import { buildProgram } from "../../src/cli/index.js";

const app = (over: Record<string, unknown> = {}) => DesktopAppSchema.parse({ exe: "/apps/demo", ...over });

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "desktop-test-"));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

describe("startSpec (#405)", () => {
  it("fills {port} and {profile} in args and env, every occurrence", () => {
    const spec = startSpec(app({ args: ["--port={port}", "{profile}/a:{profile}/b"], env: { DATA: "{profile}", P: "{port}" } }), 4321, "/tmp/p");
    expect(spec).toEqual({ args: ["--port=4321", "/tmp/p/a:/tmp/p/b"], env: { DATA: "/tmp/p", P: "4321" } });
  });

  it("with no {port} gives it to WebView2, after the arguments the file already has for it", () => {
    expect(startSpec(app(), 4321, "/p").env).toEqual({ [WEBVIEW2_ARGS]: "--remote-debugging-port=4321" });
    expect(startSpec(app({ env: { [WEBVIEW2_ARGS]: "--lang=en" } }), 4321, "/p").env).toEqual({ [WEBVIEW2_ARGS]: "--lang=en --remote-debugging-port=4321" });
  });
});

describe("loopbackEndpoint (#405)", () => {
  it.each(["http://127.0.0.1:9222", "http://localhost:9222", "http://[::1]:9222", "ws://127.0.0.1:9222/devtools/browser/x"])("accepts %s", (url) => {
    expect(loopbackEndpoint(url)).toBe(url);
  });

  it.each([
    "http://127.0.0.1.evil.com",
    "http://127.0.0.1@evil.com",
    "http://localhost.evil.com:9222",
    "http://192.168.0.5:9222",
    "http://0.0.0.0:9222",
    "https://127.0.0.1:9222",
    "file:///127.0.0.1",
  ])("refuses %s", (url) => {
    expect(() => loopbackEndpoint(url)).toThrow(/only an address of this computer/);
  });

  it("refuses text that is no address, and says the form", () => {
    expect(() => loopbackEndpoint("9222")).toThrow(/http:\/\/127\.0\.0\.1:<port>/);
  });
});

describe("loadDesktopApp (#405)", () => {
  const load = async (text: string): Promise<unknown> => {
    await writeFile(join(dir, "app.json"), text);
    return loadDesktopApp(join(dir, "app.json")).catch((e: Error) => e.message);
  };

  it("reads a relative exe from the folder of the file", async () => {
    expect(await load('{"exe":"./bin/demo"}')).toMatchObject({ exe: join(dir, "bin", "demo"), args: [], env: {}, startTimeout: 60_000 });
  });

  it.each([
    { how: "a missing quote", text: '{"exe":"a","env":{"T":s3cret}}', says: /not valid JSON/ },
    { how: "a value of the wrong type", text: '{"exe":"a","env":{"T":["s3cret"]}}', says: /env\.T: invalid_type/ },
    { how: "an unknown key", text: '{"exe":"a","s3cret":1}', says: /unrecognized_keys/ },
  ])("a bad file ($how) is refused without repeating what it holds", async ({ text, says }) => {
    const message = await load(text);
    expect(message).toMatch(says);
    expect(message).not.toContain("s3cret");
  });

  it("a missing file is named", async () => {
    await expect(loadDesktopApp(join(dir, "none.json"))).rejects.toThrow(/--app: cannot read .*none\.json/);
  });
});

describe("startDesktopApp: an app that does not start (#405)", () => {
  const profiles = async (): Promise<string[]> => (await readdir(dir)).filter((f) => f.startsWith("cairn-app-"));
  beforeEach(() => {
    for (const name of ["TEMP", "TMP", "TMPDIR"]) vi.stubEnv(name, dir);
  });

  it.each([
    { how: "a missing program", over: { exe: "/no/such/program" }, says: /did not start: .*ENOENT/ },
    { how: "it ends at once", over: { exe: process.execPath, args: ["-e", "process.exit(3)"] }, says: /ended with code 3/ },
    { how: "no window in time", over: { exe: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"], startTimeout: 500 }, says: /no window with a debug port in 500 ms/ },
    { how: "the system refuses the start itself", over: { exe: process.execPath, env: { T: "s3cret\0" } }, says: /cannot be started \(ERR_INVALID_ARG_VALUE\)/ },
  ])("$how: one line, no value of env, no profile left", async ({ over, says }) => {
    const e = await startDesktopApp(app({ env: { T: "s3cret" }, ...over })).then(
      () => undefined,
      (x: Error) => x,
    );
    expect(e?.message).toMatch(says);
    expect(e?.message).not.toMatch(/s3cret|\n/);
    expect(await profiles()).toEqual([]);
  });
});

describe("RunningApp.stop (#405)", () => {
  it("an app that ignores the polite end is killed, and its profile goes", async () => {
    for (const name of ["TEMP", "TMP", "TMPDIR"]) vi.stubEnv(name, dir);
    // Windows has no polite end, so the app that ignores it is made here: a kill() without SIGKILL does nothing.
    const real = ChildProcess.prototype.kill;
    const kill = vi.spyOn(ChildProcess.prototype, "kill").mockImplementation(function (this: ChildProcess, signal) {
      return signal === "SIGKILL" ? real.call(this, signal) : true;
    });
    const script = `require("http").createServer((q, r) => r.end('[{"type":"page"}]')).listen({port}, "127.0.0.1")`;
    const running = await startDesktopApp(app({ exe: process.execPath, args: ["-e", script] }));
    try {
      await running.stop();
      await expect(fetch(running.endpoint)).rejects.toThrow();
      expect((await readdir(dir)).filter((f) => f.startsWith("cairn-app-"))).toEqual([]);
    } finally {
      const child = kill.mock.contexts[0] as ChildProcess | undefined;
      kill.mockRestore();
      child?.kill();
    }
  });
});

describe("cairn observe --app / --cdp: what is refused before anything starts (#405)", () => {
  const cdp = ["--cdp", "http://127.0.0.1:1"];
  it.each([
    { args: [], says: /exactly one of --url, --app, --cdp/ },
    { args: ["--url", "https://app.test", ...cdp], says: /exactly one of --url, --app, --cdp/ },
    { args: ["--app", "a.json", ...cdp], says: /exactly one of --url, --app, --cdp/ },
    { args: [...cdp, "--session", "me"], says: /--session .*desktop app/ },
    { args: ["--app", "a.json", "--channel", "chrome"], says: /--channel .*desktop app/ },
    { args: [...cdp, "--backend", "cli"], says: /cli backend .*desktop app/ },
    { args: ["--cdp", "http://127.0.0.1@evil.com"], says: /only an address of this computer/ },
  ])("$args", async ({ args, says }) => {
    const program = buildProgram();
    program.exitOverride();
    program.commands.find((c) => c.name() === "observe")!.exitOverride();
    await expect(program.parseAsync(["node", "cairn", "observe", ...args])).rejects.toThrow(says);
  });

  it("the cli backend is refused by the gateway itself, whoever builds it", () => {
    expect(() => makeGateway({ backend: "cli", desktop: { cdp: "http://127.0.0.1:1" } })).toThrow(/cli backend/);
  });
});
