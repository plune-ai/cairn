import { describe, it, expect } from "vitest";
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  configContent,
  screencastsFromRunnerOutput,
  screencastsFromJson,
  withTraceTiming,
  type ScreencastEntry,
} from "../../src/validate/runner.js";
import { stepsFromTrace } from "../../src/validate/trace-chapters.js";
import { existsSync, readFileSync } from "node:fs";

/**
 * #214: the first scenario of a worker - its first step 2 211 ms before the video's first frame. Hand-built with a
 * stored entry, a deflated one and an archive comment; a real Playwright trace is read in tests/integration/screencast-trace.test.ts.
 */
const FIRST_IN_WORKER = join(import.meta.dirname, "../fixtures/trace/first-in-worker.zip");

// A Playwright JSON-reporter result with a recorded video + step timeline. The top-level steps include
// the two fixed hook steps (which advance the clock but are NOT scenario chapters) plus two test.step()s.
const RECORDED_JSON = JSON.stringify({
  suites: [
    {
      specs: [
        {
          title: "login flow",
          tests: [
            {
              results: [
                {
                  status: "passed",
                  steps: [
                    { title: "Before Hooks", duration: 500 },
                    { title: "Navigate to login", duration: 1200 },
                    { title: "Submit credentials", duration: 800 },
                    { title: "After Hooks", duration: 100 },
                  ],
                  attachments: [
                    { name: "video", contentType: "video/webm", path: "/runs/abc/screencasts/login/video.webm" },
                  ],
                },
              ],
            },
          ],
        },
      ],
    },
  ],
});

describe("#94 configContent — opt-in screencast recording", () => {
  it("default (no screencastDir): no video; #256: the output stays inside the run", () => {
    const cfg = configContent("/runs/x");
    expect(cfg).not.toMatch(/video:/);
    expect(cfg).toContain(`outputDir: ${JSON.stringify(join("/runs/x", "test-results"))}`);
  });

  it("enables Playwright video + a stable outputDir when recording is on", () => {
    const cfg = configContent("/runs/x", undefined, undefined, 5, "/runs/x/screencasts");
    expect(cfg).toMatch(/video:\s*'on'/);
    expect(cfg).toMatch(/outputDir:\s*"\/runs\/x\/screencasts"/);
  });

  it("#210: records a trace beside each video, and none without recording", () => {
    expect(configContent("/runs/x", undefined, undefined, 5, "/runs/x/screencasts")).toMatch(/trace:\s*'on'/);
    expect(configContent("/runs/x")).not.toMatch(/trace:/);
  });

  it("#210: no trace when the run carries a session, Basic Auth or typed secrets - the trace would keep them in the clear", () => {
    const basic = { usernameVar: "U", passwordVar: "P", origin: "http://a.test" };
    for (const cfg of [
      configContent("/runs/x", "/auth/s.json", undefined, 5, "/runs/x/screencasts"),
      configContent("/runs/x", undefined, undefined, 5, "/runs/x/screencasts", basic),
      configContent("/runs/x", undefined, undefined, 5, "/runs/x/screencasts", undefined, true),
    ]) {
      expect(cfg).toMatch(/video:\s*'on'/);
      expect(cfg).not.toMatch(/trace:/);
    }
  });
});

describe("#94 screencastsFromJson — .webm + step chapters", () => {
  it("registers the .webm (relative to runDir) and maps chapters to scenario steps", () => {
    const entries = screencastsFromJson(JSON.parse(RECORDED_JSON), "/runs/abc");
    expect(entries).toHaveLength(1);
    const e = entries[0]!;
    expect(e.test).toBe("login flow");
    // path is stored relative to the run dir so the artifact travels with it - in POSIX form on any OS (#214),
    // so a reader on another OS resolves it (Windows wrote `screencasts\login\video.webm`)
    expect(e.video).toBe("screencasts/login/video.webm");
    // hook steps are dropped from chapters; the two scenario steps remain, in order
    expect(e.chapters.map((c) => c.title)).toEqual(["Navigate to login", "Submit credentials"]);
  });

  it("offsets are cumulative and hook duration still advances the clock (timecodes stay aligned)", () => {
    const e = screencastsFromJson(JSON.parse(RECORDED_JSON), "/runs/abc")[0]!;
    // 'Navigate' starts after the 500ms Before-Hooks; 'Submit' after Before-Hooks + Navigate (1200ms).
    expect(e.chapters[0]!.atMs).toBe(500);
    expect(e.chapters[1]!.atMs).toBe(500 + 1200);
  });

  it("#210: keeps the trace's path relative to the run dir with /, and marks the offsets estimated until the trace is read", () => {
    const json = JSON.parse(RECORDED_JSON);
    json.suites[0].specs[0].tests[0].results[0].attachments.push({ name: "trace", contentType: "application/zip", path: "/runs/abc/screencasts/login/trace.zip" });
    const e = screencastsFromJson(json, "/runs/abc")[0]!;
    expect(e.trace).toBe("screencasts/login/trace.zip");
    expect(e.timing).toBe("estimated");
    expect(screencastsFromJson(JSON.parse(RECORDED_JSON), "/runs/abc")[0]!.trace).toBeUndefined();
  });

  it("skips a test with no video attachment (nothing to link)", () => {
    const json = {
      suites: [{ specs: [{ title: "no recording", tests: [{ results: [{ status: "passed", steps: [] }] }] }] }],
    };
    expect(screencastsFromJson(json, "/runs/abc")).toEqual([]);
  });
});

describe("#94 screencastsFromRunnerOutput — tolerant parsing (recorder failure must not crash)", () => {
  it("returns [] on garbled / empty reporter output instead of throwing", () => {
    expect(screencastsFromRunnerOutput("", "/runs/abc")).toEqual([]);
    expect(screencastsFromRunnerOutput("not json {oops", "/runs/abc")).toEqual([]);
  });

  it("parses the video + chapters out of real reporter stdout", () => {
    const out = screencastsFromRunnerOutput(`noise before json\n${RECORDED_JSON}`, "/runs/abc");
    expect(out[0]?.chapters).toHaveLength(2);
  });
});

describe("#214 chapter offsets from the trace", () => {
  it("counts from the video's first frame: steps before it sit at 0 marked beforeVideo, the next one where it really is", () => {
    // The estimate put «see it added» at 2 231 ms of a 1.2 s video; the trace puts it 20 ms in.
    // #339: a step that began before the first frame is not in the video, and its 0 must say so.
    expect(stepsFromTrace(readFileSync(FIRST_IN_WORKER))).toEqual([
      { title: "open the shop", atMs: 0, beforeVideo: true },
      { title: "add an item", atMs: 0, beforeVideo: true },
      { title: "see it added", atMs: 20 },
    ]);
  });

  it("withTraceTiming: an entry whose trace has the same steps takes its offsets; a different list, a missing trace or none keep the estimate", async () => {
    const runDir = await mkdtemp(join(tmpdir(), "cairn-214-"));
    try {
      await mkdir(join(runDir, "screencasts", "shop"), { recursive: true });
      await copyFile(FIRST_IN_WORKER, join(runDir, "screencasts", "shop", "trace.zip"));
      const estimated = (titles: string[], trace?: string): ScreencastEntry => ({
        test: "shop",
        video: "screencasts/shop/video.webm",
        ...(trace ? { trace } : {}),
        timing: "estimated",
        chapters: titles.map((title, i) => ({ title, atMs: 1000 * i })),
      });
      const steps = ["open the shop", "add an item", "see it added"];
      const [exact, other, gone, none] = await withTraceTiming(
        [
          estimated(steps, "screencasts/shop/trace.zip"),
          estimated(["open the shop", "pay"], "screencasts/shop/trace.zip"),
          estimated(steps, "screencasts/missing/trace.zip"),
          estimated(steps),
        ],
        runDir,
      );
      expect(exact).toMatchObject({ timing: "trace", chapters: [{ atMs: 0, beforeVideo: true }, { atMs: 0, beforeVideo: true }, { title: "see it added", atMs: 20 }] });
      expect(exact!.chapters[2]).not.toHaveProperty("beforeVideo");
      for (const kept of [other, gone, none]) expect(kept!.timing).toBe("estimated");
      expect(other!.chapters.map((c) => c.atMs)).toEqual([0, 1000]);
    } finally {
      await rm(runDir, { recursive: true, force: true });
    }
  });
});

describe("#341 a video with no frame of the test, and chapters past the video's end", () => {
  /** A trace whose context never got a screencast frame: a short test that ended before the browser's first one. */
  const NO_FRAME = join(import.meta.dirname, "../fixtures/trace/no-frame.zip");
  /** What Playwright writes for such a test: 1.00 s of blank padding. */
  const BLANK_1S = join(import.meta.dirname, "../fixtures/trace/blank-1s.webm");

  it("a test whose trace has no frame ships no .webm, and its entry says why", async () => {
    const runDir = await mkdtemp(join(tmpdir(), "cairn-341-"));
    try {
      await mkdir(join(runDir, "screencasts", "shop"), { recursive: true });
      await copyFile(NO_FRAME, join(runDir, "screencasts", "shop", "trace.zip"));
      await copyFile(BLANK_1S, join(runDir, "screencasts", "shop", "video.webm"));
      const [entry] = await withTraceTiming(
        [{ test: "shop", video: "screencasts/shop/video.webm", trace: "screencasts/shop/trace.zip", timing: "estimated", chapters: [{ title: "open the shop", atMs: 0 }, { title: "see it added", atMs: 1658 }] }],
        runDir,
      );
      expect(entry!.noVideo).toMatch(/no frame/);
      expect(entry!.chapters).toEqual([]);
      expect(existsSync(join(runDir, "screencasts", "shop", "video.webm"))).toBe(false);
    } finally {
      await rm(runDir, { recursive: true, force: true });
    }
  });

  it("an estimated chapter past the video's end sits at the end, marked afterVideo; one inside it is kept", async () => {
    const runDir = await mkdtemp(join(tmpdir(), "cairn-341-"));
    try {
      await mkdir(join(runDir, "screencasts", "shop"), { recursive: true });
      await copyFile(BLANK_1S, join(runDir, "screencasts", "shop", "video.webm"));
      const [entry] = await withTraceTiming(
        [{ test: "shop", video: "screencasts/shop/video.webm", timing: "estimated", chapters: [{ title: "open the shop", atMs: 0 }, { title: "see it added", atMs: 1658 }] }],
        runDir,
      );
      expect(entry!.chapters).toEqual([
        { title: "open the shop", atMs: 0 },
        { title: "see it added", atMs: 1000, afterVideo: true },
      ]);
      expect(entry!.noVideo).toBeUndefined();
    } finally {
      await rm(runDir, { recursive: true, force: true });
    }
  });
});

describe("screencast entries name their case by stableId, not by test title", () => {
  // A spec as the JSON reporter writes it: `annotations` sit on the test, beside its results.
  const spec = (title: string, file: string, annotations: { type: string; description?: string }[]) => ({
    title,
    file,
    tests: [
      {
        annotations,
        results: [{ status: "passed", steps: [], attachments: [{ name: "video", path: `/runs/r/screencasts/${file}/video.webm` }] }],
      },
    ],
  });

  it("a generated spec's entry carries the stableId its annotation names; a hand-written one gets none", () => {
    const [generated, handWritten] = screencastsFromJson(
      {
        suites: [
          {
            specs: [
              spec("opens the cart", "cart.spec.ts", [{ type: "stableId", description: "c-1a2b" }]),
              spec("my own check", "mine.spec.ts", [{ type: "issue", description: "x" }]),
            ],
          },
        ],
      },
      "/runs/r",
    );
    expect(generated).toMatchObject({ test: "opens the cart", stableId: "c-1a2b" });
    expect(handWritten).not.toHaveProperty("stableId");
    expect(handWritten!.test).toBe("my own check");
  });

  it("two tests with the same title in different cases keep distinct ids", () => {
    const entries = screencastsFromJson(
      {
        suites: [
          { specs: [spec("submits the form", "a.spec.ts", [{ type: "stableId", description: "c-aaa" }])] },
          { specs: [spec("submits the form", "b.spec.ts", [{ type: "stableId", description: "c-bbb" }])] },
        ],
      },
      "/runs/r",
    );
    expect(entries.map((e) => [e.test, e.stableId])).toEqual([
      ["submits the form", "c-aaa"],
      ["submits the form", "c-bbb"],
    ]);
  });
});
