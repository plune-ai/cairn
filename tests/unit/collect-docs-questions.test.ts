import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { StructuredInvoke } from "../../src/llm/index.js";

/** #388: two `collect-docs` runs in a row, on an app that is two ARIA snapshots: no browser, no model. */
const app = vi.hoisted(() => ({ aria: "" }));
vi.mock("../../src/browser/preflight.js", async (real) => ({ ...(await real<object>()), ensureBrowsersInstalled: () => undefined }));
vi.mock("../../src/browser/index.js", async (real) => ({
  ...(await real<object>()),
  makeGateway: () => ({
    observe: async () => ({ url: "http://a.test/", title: "Home", ariaSnapshot: app.aria, screenshotB64: "", capturedBy: "lib", consoleErrors: [] }),
    getState: async () => ({}),
    act: async () => ({ ok: true }),
    close: async () => undefined,
  }),
}));

import { answerOpenQuestions, runCollectDocs } from "../../src/agent/collect-docs.js";
import { loadConfig } from "../../src/config/index.js";
import { parseDocsMd } from "../../src/documentarian/check.js";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "cairn-ask-"));
  app.aria = '- heading "Home" [level=1]\n- text: "SLA 99.9%"\n- button "Refresh"';
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const run = async (out: string) => {
  const prompts: string[] = [];
  const describeInvoke = (async (_schema: unknown, messages: { content: unknown }[]) => {
    prompts.push(String(messages[0]!.content));
    return { purpose: "The home screen.", userMight: [], overlays: [], questions: ['What does the status "Paused" mean?'] };
  }) as unknown as StructuredInvoke;
  const result = await runCollectDocs({
    url: "http://a.test/",
    config: loadConfig({ ANTHROPIC_API_KEY: "test-key-not-used" }),
    out: join(dir, out),
    cacheDir: join(dir, "cache"),
    knowledgeDir: join(dir, "knowledge"),
    describeInvoke,
  });
  return { result, prompts, docs: () => readFile(result.docsFile, "utf8") };
};

it("the first run stores the answer; the second does not ask it, tells the model, and shows it under Answered", async () => {
  const first = await run("first");
  expect(first.result.model.questions).toEqual(['Screen "Home": What does "SLA" mean?', 'Screen "Home": What does the status "Paused" mean?']);
  expect(first.prompts[0]).not.toContain("PROJECT ANSWERS");
  expect(await first.docs()).not.toContain("### Answered");

  const replies = ["Service level agreement", ""];
  const after = await answerOpenQuestions(first.result, async () => replies.shift());
  expect(after.model.questions).toEqual(['Screen "Home": What does the status "Paused" mean?']);
  const md = await first.docs();
  const tail = md.slice(md.indexOf("## Questions"));
  expect(tail).toBe('## Questions\n\n- Screen "Home": What does the status "Paused" mean?\n\n### Answered\n\n- Screen "Home": What does "SLA" mean? Answer: Service level agreement\n');
  expect(parseDocsMd(md).map((s) => s.title)).toEqual(["Home"]); // check-docs reads the same sections as before

  const second = await run("second");
  expect(second.prompts).toHaveLength(1); // the answer is new to the model, so the unchanged screen is described again
  expect(second.prompts[0]).toContain('- Screen "Home": What does "SLA" mean?\n  Answer: Service level agreement');
  const asked: string[] = [];
  await answerOpenQuestions(second.result, async (q) => (asked.push(q), undefined));
  expect(asked).toEqual([]);
  expect(await second.docs()).toBe(md);

  expect((await run("third")).prompts).toHaveLength(0); // nothing new: the description is reused
});

it("a questions file that does not read stops the run before the walk", async () => {
  const { mkdir, writeFile } = await import("node:fs/promises");
  await mkdir(join(dir, "knowledge"));
  await writeFile(join(dir, "knowledge", "questions.json"), "[");
  await expect(run("x")).rejects.toThrow(/questions\.json/);
  await expect(readFile(join(dir, "x", "docs.md"))).rejects.toThrow();
});
