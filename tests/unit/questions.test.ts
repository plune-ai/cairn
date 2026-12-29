import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadKnowledge, loadProjectMemory, memoryProgressLine } from "../../src/knowledge/index.js";
import { answersSection, askOpenQuestions, loadQuestions, maskAnswer, questionId, questionsFileIn, recordQuestions, terminalAsk } from "../../src/knowledge/questions.js";

const SLA = 'Screen "Home": What does "SLA" mean?';
const ui = (text: string) => ({ kind: "ui" as const, text });

let dir: string;
let file: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "cairn-questions-"));
  file = questionsFileIn(dir);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

/** A person at the terminal who types these lines, in order; `undefined`: leaves (Ctrl+C). */
const types = (...lines: (string | undefined)[]) => {
  const asked: string[] = [];
  return { asked, ask: (q: string) => (asked.push(q), Promise.resolve(lines.shift())) };
};

describe("the questions file (#388)", () => {
  it("writes each question once, with an id, a kind and a state; a second run adds nothing", async () => {
    await recordQuestions(file, [ui(SLA), ui(SLA)]);
    const first = await readFile(file, "utf8");
    expect(JSON.parse(first)).toEqual({ schemaVersion: 1, questions: [{ id: questionId("ui", SLA), kind: "ui", text: SLA, state: "open" }] });
    await recordQuestions(file, [ui('  Screen "Home":  what does “SLA” mean ')]);
    expect(await readFile(file, "utf8")).toBe(first);
  });

  it("the id is the kind and the words: another kind is another question", () => {
    expect(questionId("ui", SLA)).toMatch(/^q-[0-9a-f]{12}$/);
    expect(questionId("api", SLA)).not.toBe(questionId("ui", SLA));
  });

  it("no question, no file; and no file reads as no questions", async () => {
    await recordQuestions(file, []);
    await expect(readFile(file)).rejects.toThrow();
    expect(await loadQuestions(file)).toEqual([]);
  });

  it("a file that does not read stops the run rather than lose a person's answers", async () => {
    await writeFile(file, "{ not json");
    await expect(recordQuestions(file, [ui(SLA)])).rejects.toThrow(/questions\.json/);
    expect(await readFile(file, "utf8")).toBe("{ not json");
    await writeFile(file, JSON.stringify({ schemaVersion: 1, questions: [{ id: "q-1", kind: "ui", text: "x", state: "answered" }] }));
    await expect(loadQuestions(file)).rejects.toThrow(/answer/);
  });

  it("control characters of a page's text do not reach the terminal or the file", async () => {
    await recordQuestions(file, [ui("What is \u001b[2J\u0007this?\nAnd that?")]);
    expect((await loadQuestions(file))[0]!.text).toBe("What is [2J this? And that?");
  });
});

describe("asking (#388)", () => {
  it("one answer typed, one skipped: both are stored, and neither is asked again", async () => {
    await recordQuestions(file, [ui(SLA), ui("What is Tier 2?")]);
    const person = types(" Service level agreement ", "");
    expect(await askOpenQuestions(file, person.ask)).toMatchObject({ answered: 1, skipped: 1, masked: 0 });
    expect(person.asked).toHaveLength(2);
    expect(person.asked[0]).toContain(SLA);
    expect(await loadQuestions(file)).toEqual([
      { id: questionId("ui", SLA), kind: "ui", text: SLA, state: "answered", answer: "Service level agreement", source: "answered locally" },
      { id: questionId("ui", "What is Tier 2?"), kind: "ui", text: "What is Tier 2?", state: "skipped" },
    ]);

    await recordQuestions(file, [ui(SLA), ui("What is Tier 2?")]); // the next run meets the same two
    const again = types("another answer", "another answer");
    expect(await askOpenQuestions(file, again.ask)).toMatchObject({ answered: 0, skipped: 0 });
    expect(again.asked).toEqual([]);
  });

  it("a person who leaves part-way keeps the answers given; the rest stay open", async () => {
    await recordQuestions(file, [ui("One?"), ui("Two?"), ui("Three?")]);
    await askOpenQuestions(file, types("1st", undefined).ask);
    expect((await loadQuestions(file)).map((q) => q.state)).toEqual(["answered", "open", "open"]);
  });

  it("says that a secret is answered with where it is kept", async () => {
    await recordQuestions(file, [ui("One?")]);
    const said: string[] = [];
    await askOpenQuestions(file, types("x").ask, (l) => said.push(l));
    expect(said.join("\n")).toContain("say where it is kept, not the value");
  });

  it("a typed secret is masked before it is stored, and the person is told", async () => {
    await recordQuestions(file, [ui("How do I sign in?")]);
    const said: string[] = [];
    expect(await askOpenQuestions(file, types("As admin, password: Qwerty123!").ask, (l) => said.push(l))).toMatchObject({ masked: 1 });
    expect(await readFile(file, "utf8")).not.toContain("Qwerty123");
    expect((await loadQuestions(file))[0]!.answer).toBe("As admin, password: ‹redacted›");
    expect(said.join("\n")).toMatch(/masked/);
  });

  it.each([
    ["What is the admin password?", "qwerty", "‹redacted›"],
    ["How do I sign in?", "the password is qwerty", "the password is ‹redacted›"],
    ["Which address?", "https://me:s3cr3t@app.test/x", "https://‹redacted›@app.test/x"],
    ["What does the number mean?", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl", "‹redacted›"],
    ["What does the number mean?", "9f86d081884c7d659a2feaa0c55ad015", "‹redacted›"],
    ["Which key?", "the value of the run: hunter-in-env", "the value of the run: ‹redacted›"],
    // where it is kept stays readable
    ["What is the admin password?", "kept in 1Password, vault QA", "kept in 1Password, vault QA"],
    ["What is the admin password?", "in the env variable TEST_PASSWORD", "in the env variable TEST_PASSWORD"],
    ['What does "SLA" mean?', "Service level agreement, 99.9% a month (ISO27001)", "Service level agreement, 99.9% a month (ISO27001)"],
  ])("%s ← %s", (question, answer, stored) => {
    expect(maskAnswer(question, answer, { DEMO_PASSWORD: "hunter-in-env" })).toBe(stored);
    expect(maskAnswer(question, stored, {})).toBe(stored);
  });
});

describe("the terminal (#388)", () => {
  const stream = (isTTY: boolean) => Object.assign(new PassThrough(), { isTTY });

  it("without a TTY there is nobody to ask: it returns at once", async () => {
    expect(await terminalAsk(stream(false), stream(true))).toBeUndefined();
    expect(await terminalAsk(stream(true), stream(false))).toBeUndefined();
  });

  it("reads a line, then another; a closed input is a person who left", async () => {
    const input = stream(true);
    const output = stream(true);
    const t = (await terminalAsk(input, output))!;
    const first = t.ask("One? ");
    input.write("yes\n");
    expect(await first).toBe("yes");
    const second = t.ask("Two? ");
    input.end();
    expect(await second).toBeUndefined();
    expect(await t.ask("Three? ")).toBeUndefined();
    t.close();
    // All of it: from Node 26 one `read()` gives one chunk.
    output.end();
    expect((await output.toArray()).join("")).toContain("One? ");
  });
});

describe("the answers in a later run's prompt (#388)", () => {
  const answered = async (knowledgeDir: string): Promise<void> => {
    await mkdir(knowledgeDir, { recursive: true });
    await recordQuestions(questionsFileIn(knowledgeDir), [ui(SLA), ui("Still open?")]);
    await askOpenQuestions(questionsFileIn(knowledgeDir), types("Service level agreement").ask);
  };

  it("the knowledge that goes into design carries the answered questions, and only those", async () => {
    await answered(dir);
    await writeFile(join(dir, "a.md"), "A rule.");
    const text = await loadKnowledge(dir, { url: "http://a.test" });
    expect(text).toMatch(/^A rule\.\n\nPROJECT ANSWERS/);
    expect(text).toContain(`- ${SLA}\n  Answer: Service level agreement`);
    expect(text).not.toContain("Still open?");
  });

  it("the project memory that goes into the codegen carries them too, and its line says so", async () => {
    await answered(join(dir, "knowledge"));
    const m = await loadProjectMemory(dir);
    expect(m.section).toContain("Answer: Service level agreement");
    expect(memoryProgressLine(m)).toBe("project memory: no plune/memory/rules.md + 1 answered question(s)");
  });

  it("with no answer the section is empty; a secret written into the file by hand is masked here", () => {
    expect(answersSection([{ id: "q", kind: "ui", text: "One?", state: "open" }])).toBe("");
    expect(answersSection([{ id: "q", kind: "ui", text: "One?", state: "answered", answer: "password: Qwerty123!" }])).not.toContain("Qwerty123");
  });
});
