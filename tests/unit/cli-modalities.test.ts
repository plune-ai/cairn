import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/**
 * C1-02: CLI parity + back-compat for the umbrella router (C1-01).
 *  - `explore` 1:1 parity: same flags accepted, same option mapping to runExploration, same output.
 *  - Gated stubs (ui|e2e|api|unit|docs): print the coming-soon notice, exit 0, NEVER call a runner.
 *  - Surface lock: snapshot `cairn --help` (now with the 4 stubs) and `cairn explore --help`.
 *
 * No live LLM/browser: the agent runners are mocked.
 */
const { runExploration, runDesign, runAutomate } = vi.hoisted(() => ({
  runExploration: vi.fn(),
  runDesign: vi.fn(),
  runAutomate: vi.fn(),
}));

vi.mock("../../src/agent/index.js", () => ({
  runExploration,
  runDesign,
  runAutomate,
  // re-exported by src/agent/index.ts (graph.js path) — must exist on the mocked module.
  runExploreGraph: vi.fn(),
}));

import { buildProgram } from "../../src/cli/index.js";

/** A minimal-but-complete ExploreResult so the explore renderer exercises every branch. */
const exploreFixture = {
  runId: "run-1",
  runDir: "/runs/run-1",
  study: { url: "https://app.test" },
  analysis: { pageSemantics: "A login page" },
  testCases: [
    {
      id: "tc-1",
      priority: "high",
      technique: "boundary-value",
      title: "Title",
      steps: ["step one"],
      expected: "ok",
      elementRefs: ["e1"],
    },
  ],
  validation: {
    results: [
      { test: "loads", status: "passed" },
      { test: "rejects empty", status: "failed" },
    ],
    greenRatio: 0.5,
    flakyCount: 0,
  },
  scores: [{ name: "grounding", value: 0.9, comment: "good" }],
  pilot: { verdict: "pass", reason: "looks fine", guidance: "ship it" },
  cost: {
    perRole: [
      { role: "worker", models: ["m"], calls: 2, inputTokens: 100, outputTokens: 20, totalTokens: 120, costUsd: 0.01 },
    ],
    totalTokens: 120,
    totalCostUsd: 0.01,
  },
  budget: { used: 5, max: 80 },
  stoppedEarly: false,
  unguarded: [{ title: "Title", why: "no test" }],
  questions: [{ behaviour: "Rounding", question: "66% or 67%?" }],
  testCaseFiles: ["/runs/run-1/testcases/ATC-1.md"],
};

let outChunks: string[];
let errChunks: string[];
let outSpy: ReturnType<typeof vi.spyOn>;
let errSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  outChunks = [];
  errChunks = [];
  outSpy = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    outChunks.push(typeof chunk === "string" ? chunk : chunk.toString());
    return true;
  });
  errSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    errChunks.push(typeof chunk === "string" ? chunk : chunk.toString());
    return true;
  });
  runExploration.mockReset();
  runDesign.mockReset();
  runAutomate.mockReset();
  runExploration.mockResolvedValue(exploreFixture);
  // Deterministic config (independent of any .env): anthropic profile, no routing by default.
  vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-test");
  vi.stubEnv("OPENROUTER_API_KEY", "sk-or-test");
  vi.stubEnv("LLM_PROFILE", "anthropic");
  vi.stubEnv("LLM_ROUTING", "");
  vi.stubEnv("MAILBOX", ""); // #350: mailbox steps off, whatever the developer's environment says
  vi.stubEnv("CAIRN_MAILBOX", undefined);
  vi.stubEnv("MAILSAC_API_KEY", "");
  vi.stubEnv("UI_CHECKS", ""); // #62: UI checks off, whatever the developer's environment says
  vi.stubEnv("CAIRN_UI_CHECKS", undefined);
});

afterEach(() => {
  outSpy.mockRestore();
  errSpy.mockRestore();
  vi.unstubAllEnvs();
});

describe("explore parity (C1-02)", () => {
  it("accepts exactly the documented flag surface", () => {
    const explore = buildProgram().commands.find((c) => c.name() === "explore");
    expect(explore).toBeDefined();
    const longs = (explore?.options ?? []).map((o) => o.long);
    for (const f of [
      "--url",
      "--env-file",
      "--backend",
      "--channel",
      "--session",
      "--session-file",
      "--headed",
      "--checklist",
      "--goal",
      "--style",
      "--fresh",
      "--routing",
      "--critique",
      "--between",
      "--flow",
      "--max-pages",
      "--setup",
      "--gaps",
      "--into-project",
      "--screencast",
      "--api-origin",
      "--allow-mutations",
      "--decider",
      "--decider-shadow",
      "--mailbox",
      "--ui-checks", "--strict-exit", "--permits",
    ]) {
      expect(longs, `explore should accept ${f}`).toContain(f);
    }
    expect(longs).toHaveLength(28); // + --permits (#387) + --between + --strict-exit (#389) + --ui-checks (#62) + --mailbox (#350) // + --allow-mutations (#285) + --api-origin (#229) + --env-file (#204) + --critique (#82) + --flow / --max-pages (#59) + --setup (#60) + --gaps (#61) + --into-project (#51) + --goal (#63) + --screencast (#94) + --decider / --decider-shadow (ADR-0022)
  });

  it("--decider reaches the config on explore, design and automate — and `off` means no decider", async () => {
    vi.stubEnv("DECIDER_BASE_URL", "http://127.0.0.1:8000");
    await buildProgram().parseAsync(["node", "cairn", "explore", "--url", "https://app.test", "--decider", "laya"]);
    expect(runExploration.mock.calls[0][0].config.decider?.provider).toBe("laya");

    runDesign.mockResolvedValue({ runDir: "/runs/d", testCases: [], testCaseFiles: [], scores: [], cost: { perRole: [], totalTokens: 0, totalCostUsd: 0 } });
    await buildProgram().parseAsync(["node", "cairn", "design", "--url", "https://app.test", "--decider", "laya"]);
    expect(runDesign.mock.calls[0][0].config.decider?.provider).toBe("laya");

    runAutomate.mockResolvedValue({ runDir: "/runs/a", specFiles: [], cost: { perRole: [], totalTokens: 0, totalCostUsd: 0 }, budget: { used: 0, max: 80 }, stoppedEarly: false });
    await buildProgram().parseAsync(["node", "cairn", "automate", "--run", "/runs/a", "--decider", "laya"]);
    expect(runAutomate.mock.calls[0][0].config.decider?.provider).toBe("laya");

    runExploration.mockClear();
    vi.stubEnv("CAIRN_DECIDER", "laya");
    await buildProgram().parseAsync(["node", "cairn", "explore", "--url", "https://app.test", "--decider", "off"]);
    expect("decider" in runExploration.mock.calls[0][0].config).toBe(false); // the flag beats CAIRN_DECIDER
  });

  it("automate prints the tests triage kept out of repair and the decider's fallbacks — nothing when absent", async () => {
    const base = { runDir: "/runs/a", specFiles: [], cost: { perRole: [], totalTokens: 0, totalCostUsd: 0 }, budget: { used: 0, max: 80 }, stoppedEarly: false };
    runAutomate.mockResolvedValue(base);
    await buildProgram().parseAsync(["node", "cairn", "automate", "--run", "/runs/a"]);
    expect(outChunks.join("")).not.toMatch(/not repaired|decision layer/i);

    outChunks.length = 0;
    runAutomate.mockResolvedValue({
      ...base,
      notRepaired: [{ test: "TC-3", category: "app-bug", confidence: 0.91, exclude: true }],
      decider: { provider: "laya", model: "jev-latest", calls: 4, fallbacks: [{ use: "repair-triage", reason: "HTTP 500" }] },
    });
    await buildProgram().parseAsync(["node", "cairn", "automate", "--run", "/runs/a"]);
    const stdout = outChunks.join("");
    expect(stdout).toContain("Not repaired — likely an app bug or a broken environment:");
    expect(stdout).toContain("  TC-3 — app-bug (confidence 0.91)");
    expect(stdout).toContain("Decision layer (laya): 4 decisions · 3 answered · 1 fallback(s) — the current path ran instead");
  });

  it("--decider-shadow turns shadow mode on for explore, design and automate", async () => {
    vi.stubEnv("DECIDER_BASE_URL", "http://127.0.0.1:8000");
    await buildProgram().parseAsync(["node", "cairn", "explore", "--url", "https://app.test", "--decider", "laya", "--decider-shadow"]);
    expect(runExploration.mock.calls[0][0].config.decider?.shadow).toBe(true);

    runDesign.mockResolvedValue({ runDir: "/runs/d", testCases: [], testCaseFiles: [], scores: [], cost: { perRole: [], totalTokens: 0, totalCostUsd: 0 } });
    await buildProgram().parseAsync(["node", "cairn", "design", "--url", "https://app.test", "--decider", "laya", "--decider-shadow"]);
    expect(runDesign.mock.calls[0][0].config.decider?.shadow).toBe(true);

    runAutomate.mockResolvedValue({ runDir: "/runs/a", specFiles: [], cost: { perRole: [], totalTokens: 0, totalCostUsd: 0 }, budget: { used: 0, max: 80 }, stoppedEarly: false });
    await buildProgram().parseAsync(["node", "cairn", "automate", "--run", "/runs/a", "--decider", "laya", "--decider-shadow"]);
    expect(runAutomate.mock.calls[0][0].config.decider?.shadow).toBe(true);
  });

  it("--ui-checks reaches the config on explore and automate; without it the config has no uiChecks key (#62, ADR-0026)", async () => {
    runAutomate.mockResolvedValue({ runDir: "/runs/a", specFiles: [], cost: { perRole: [], totalTokens: 0, totalCostUsd: 0 }, budget: { used: 0, max: 80 }, stoppedEarly: false });
    await buildProgram().parseAsync(["node", "cairn", "explore", "--url", "https://app.test", "--ui-checks"]);
    await buildProgram().parseAsync(["node", "cairn", "automate", "--run", "/runs/a", "--ui-checks"]);
    await buildProgram().parseAsync(["node", "cairn", "explore", "--url", "https://app.test"]);
    expect(runExploration.mock.calls[0][0].config.uiChecks).toBe(true);
    expect(runAutomate.mock.calls[0][0].config.uiChecks).toBe(true);
    expect("uiChecks" in runExploration.mock.calls[1][0].config).toBe(false);
  });

  describe("--mailbox (#350, ADR-0023)", () => {
    const KEY = "mk-cli-NOT-REAL-350";
    const automateResult = { runDir: "/runs/a", specFiles: [], cost: { perRole: [], totalTokens: 0, totalCostUsd: 0 }, budget: { used: 0, max: 80 }, stoppedEarly: false };
    const printed = (): string => [...outChunks, ...errChunks].join("");

    it("turns the MailboxSession on for explore and automate; the key is read from MAILSAC_API_KEY and never printed", async () => {
      vi.stubEnv("MAILSAC_API_KEY", KEY);
      runAutomate.mockResolvedValue(automateResult);
      await buildProgram().parseAsync(["node", "cairn", "explore", "--url", "https://app.test", "--mailbox"]);
      await buildProgram().parseAsync(["node", "cairn", "automate", "--run", "/runs/a", "--mailbox"]);
      for (const arg of [runExploration.mock.calls[0][0], runAutomate.mock.calls[0][0]]) {
        expect(arg.config.mailbox).toBe("mailsac");
        expect(arg.mailbox?.constructor.name).toBe("MailboxSession");
        expect(arg.mailbox.totpSecretEnv).toBe("TOTP_SECRET");
        expect(arg.mailbox.codeSecrets).toContain(KEY); // the generated code is checked against the key
        expect(JSON.stringify(arg.config)).not.toContain(KEY); // the key never enters the config
      }
      expect(printed()).toContain("Mailbox/TOTP steps on (Mailsac; key from MAILSAC_API_KEY)");
      expect(printed()).not.toContain(KEY);
    });

    it("the config key MAILBOX=mailsac does the same as the flag; MAILBOX=off and an unknown value are handled", async () => {
      vi.stubEnv("MAILSAC_API_KEY", KEY);
      vi.stubEnv("MAILBOX", "mailsac");
      await buildProgram().parseAsync(["node", "cairn", "explore", "--url", "https://app.test"]);
      expect(runExploration.mock.calls[0][0].mailbox?.constructor.name).toBe("MailboxSession");
      vi.stubEnv("MAILBOX", "off");
      await buildProgram().parseAsync(["node", "cairn", "explore", "--url", "https://app.test"]);
      expect("mailbox" in runExploration.mock.calls[1][0]).toBe(false);
      vi.stubEnv("MAILBOX", "imap");
      await expect(buildProgram().parseAsync(["node", "cairn", "explore", "--url", "https://app.test"])).rejects.toThrow("Invalid MAILBOX='imap'. Allowed: off | mailsac.");
    });

    it("with the flag and no MAILSAC_API_KEY: stops before the run, naming the variable", async () => {
      vi.stubEnv("MAILSAC_API_KEY", "");
      await expect(buildProgram().parseAsync(["node", "cairn", "explore", "--url", "https://app.test", "--mailbox"])).rejects.toThrow(
        "mailbox: environment variable MAILSAC_API_KEY is not set",
      );
      await expect(buildProgram().parseAsync(["node", "cairn", "automate", "--run", "/runs/a", "--mailbox"])).rejects.toThrow(
        "mailbox: environment variable MAILSAC_API_KEY is not set",
      );
      expect(runExploration).not.toHaveBeenCalled();
      expect(runAutomate).not.toHaveBeenCalled();
    });

    it("without the flag nothing changes: same arguments and the same output as with no key at all", async () => {
      runAutomate.mockResolvedValue(automateResult);
      const run = async (): Promise<{ out: string; explore: unknown; automate: unknown }> => {
        outChunks.length = 0;
        errChunks.length = 0;
        runExploration.mockClear();
        runAutomate.mockClear();
        await buildProgram().parseAsync(["node", "cairn", "explore", "--url", "https://app.test"]);
        await buildProgram().parseAsync(["node", "cairn", "automate", "--run", "/runs/a"]);
        return { out: printed(), explore: runExploration.mock.calls[0][0], automate: runAutomate.mock.calls[0][0] };
      };
      const before = await run();
      vi.stubEnv("MAILSAC_API_KEY", KEY); // a key alone turns nothing on
      const after = await run();
      expect(after.out).toBe(before.out);
      expect(after.out).not.toContain("Mailbox");
      for (const arg of [after.explore, after.automate] as Array<Record<string, unknown> & { config: object }>) {
        expect("mailbox" in arg).toBe(false);
        expect("mailbox" in arg.config).toBe(false);
      }
    });
  });

  it("maps flags to runExploration the same way as before the refactor", async () => {
    await buildProgram().parseAsync([
      "node",
      "cairn",
      "explore",
      "--url",
      "https://app.test",
      "--session",
      "mysess",
      "--style",
      "happy",
      "--backend",
      "cli",
      "--routing",
      "volume",
    ]);

    expect(runExploration).toHaveBeenCalledTimes(1);
    const arg = runExploration.mock.calls[0][0];
    expect(arg.url).toBe("https://app.test");
    expect(arg.sessionName).toBe("mysess");
    expect(arg.sessionFile).toBeUndefined();
    expect(arg.headed).toBeUndefined();
    expect(arg.checklistText).toBeUndefined();
    expect(arg.style).toBe("happy");
    expect(typeof arg.onProgress).toBe("function");
    // --backend / --routing flow through resolveConfig into the AppConfig
    expect(arg.config.browser.backend).toBe("cli");
    expect(arg.config.roles?.worker?.provider).toBe("openrouter");
  });

  it("--fresh flows through to runExploration as fresh:true (and is falsy when absent)", async () => {
    await buildProgram().parseAsync(["node", "cairn", "explore", "--url", "https://app.test", "--fresh"]);
    expect(runExploration.mock.calls[0][0].fresh).toBe(true);

    runExploration.mockClear();
    await buildProgram().parseAsync(["node", "cairn", "explore", "--url", "https://app.test"]);
    expect(runExploration.mock.calls[0][0].fresh).toBeFalsy(); // default: dedupe against prior runs (unchanged)
  });

  it("--goal flows through to runExploration as goal (and is undefined when absent) (#63)", async () => {
    await buildProgram().parseAsync([
      "node", "cairn", "explore", "--url", "https://app.test", "--goal", "test the checkout flow",
    ]);
    expect(runExploration.mock.calls[0][0].goal).toBe("test the checkout flow");

    runExploration.mockClear();
    await buildProgram().parseAsync(["node", "cairn", "explore", "--url", "https://app.test"]);
    expect(runExploration.mock.calls[0][0].goal).toBeUndefined(); // default: blind crawl (unchanged)
  });

  it("prints the same exploration / metrics / cost / summary structure", async () => {
    await buildProgram().parseAsync(["node", "cairn", "explore", "--url", "https://app.test", "--session", "mysess"]);
    const stdout = outChunks.join("");
    const stderr = errChunks.join("");

    expect(stderr).toContain("▸ Exploring https://app.test (session: mysess)");
    expect(stdout).toContain("=== Exploration of https://app.test (run run-1) ===");
    expect(stdout).toContain("Purpose: A login page");
    expect(stdout).toContain("LLM profile: anthropic · test cases: 1");
    expect(stdout).toContain("[tc-1] (high · boundary-value) Title");
    expect(stdout).toContain("    ⇒ ok");
    expect(stdout).toContain("=== Validation: 50% green (flaky: 0) ===");
    expect(stdout).toContain("=== Metrics ===");
    expect(stdout).toContain("grounding ↑"); // direction glyph so the reader can't misread the metric
    expect(stdout).toContain("=== Pilot: PASS ===");
    expect(stdout).toContain("=== Cost (per role) ===");
    expect(stdout).toContain("=== Run summary ===");
    expect(stdout).toContain("Cases (ATC/MTC .md):");
    expect(stdout).toContain("Tip: to review cases BEFORE generating code, run `cairn design` then `cairn automate`.");
  });
});

describe("gated modality stubs (C1-02)", () => {
  // `api` is no longer gated — it ships OpenAPI ingest in API-1 (#22); see api-modality.test.ts.
  // Nor is `docs`: it is the alias of `collect-docs` (#24); see collect-docs-cli.test.ts.
  for (const name of ["ui", "e2e", "unit"]) {
    it(`cairn ${name} prints coming-soon, exits 0, and calls NO runner`, async () => {
      await buildProgram().parseAsync(["node", "cairn", name]);
      expect(outChunks.join("")).toContain("coming soon — gated (see L-G2). Build by demand, one at a time.");
      expect(runExploration).not.toHaveBeenCalled();
      expect(runDesign).not.toHaveBeenCalled();
      expect(runAutomate).not.toHaveBeenCalled();
      expect(process.exitCode ?? 0).toBe(0);
    });
  }

  it("the ui stub additionally points at today's path (cairn explore)", async () => {
    await buildProgram().parseAsync(["node", "cairn", "ui"]);
    expect(outChunks.join("")).toContain("For UI test generation today, use: cairn explore --url <url> · from a human-authored case: cairn automate --case <file>");
  });
});

describe("CLI surface lock (C1-02)", () => {
  it("cairn --help lists the gated stubs (coming-soon) plus the real api command", () => {
    const program = buildProgram();
    program.configureHelp({ helpWidth: 80 });
    const help = program.helpInformation();
    expect(help).toContain("ui|e2e");
    expect(help).toContain("api"); // now a real command (API-1, #22), not a gated stub
    expect(help).toContain("unit");
    expect(help).toContain("collect-docs|docs"); // a real command since #24, `docs` its alias
    expect(help).toMatch(/coming soon|gated/i);
    expect(help).toMatchSnapshot();
  });

  it("cairn explore --help is stable (flags unchanged)", () => {
    const explore = buildProgram().commands.find((c) => c.name() === "explore");
    explore?.configureHelp({ helpWidth: 80 });
    expect(explore?.helpInformation()).toMatchSnapshot();
  });
});
