import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { diagnoseFailures, markFixme, parseHunks, readAppDiff, repairDiff, type AppDiff } from "../../src/agent/diff-repair.js";

const DIFF = `diff --git a/src/login.html b/src/login.html
index 1..2 100644
--- a/src/login.html
+++ b/src/login.html
@@ -3,3 +3,3 @@ <form>
-  <button id="login">Log in</button>
+  <button id="sign-in">Log in</button>
diff --git a/src/cart.ts b/src/cart.ts
--- a/src/cart.ts
+++ b/src/cart.ts
@@ -10,2 +10,2 @@ export function total()
-  return sum;
+  return sum * 0.9; // 10% off for everyone
`;

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" }).trim();

describe("parseHunks", () => {
  it("one hunk per @@, each with its file and header", () => {
    const h = parseHunks(DIFF);
    expect(h.map((x) => `${x.file} ${x.header}`)).toEqual(["src/login.html @@ -3,3 +3,3 @@", "src/cart.ts @@ -10,2 +10,2 @@"]);
    expect(h[0]!.text).toContain('+  <button id="sign-in">');
  });
});

describe("readAppDiff (K2: the app's git diff)", () => {
  let repo: string;
  let base: string;
  beforeAll(async () => {
    repo = await mkdtemp(join(tmpdir(), "cairn-diff-"));
    git(repo, "init", "-q");
    await writeFile(join(repo, "login.html"), '<button id="login">Log in</button>\n', "utf8");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "base");
    base = git(repo, "rev-parse", "HEAD");
    await writeFile(join(repo, "login.html"), '<button id="sign-in">Log in</button>\n', "utf8");
    git(repo, "commit", "-qam", "rename");
  });
  afterAll(async () => rm(repo, { recursive: true, force: true }));

  it("base alone means base..HEAD", async () => {
    const d = await readAppDiff(repo, base);
    expect("reason" in d).toBe(false);
    const ok = d as AppDiff;
    expect(ok.range).toBe(`${base}..HEAD`);
    expect(ok.hunks).toHaveLength(1);
    expect(ok.hunks[0]!.text).toContain('id="sign-in"');
  });

  it("says why when there is no repo, no such ref, an option-like ref, or no change", async () => {
    const plain = await mkdtemp(join(tmpdir(), "cairn-nogit-"));
    try {
      expect(await readAppDiff(plain, "main")).toMatchObject({ reason: expect.stringMatching(/git/i) });
    } finally {
      await rm(plain, { recursive: true, force: true });
    }
    expect(await readAppDiff(repo, "no-such-ref")).toMatchObject({ reason: expect.stringContaining("no-such-ref") });
    expect(await readAppDiff(repo, "--output=x")).toMatchObject({ reason: expect.stringContaining("not a git ref") });
    expect(await readAppDiff(repo, "HEAD..HEAD")).toMatchObject({ reason: expect.stringContaining("no change") });
  });
});

describe("diagnoseFailures (model stubbed): the code decides what a verdict may do", () => {
  const diff: AppDiff = { range: "a..b", hunks: parseHunks(DIFF) };

  it("a red value nobody can explain may stay without a cause, and the prompt says so", async () => {
    let prompt = "";
    const verdicts = await diagnoseFailures(
      [{ test: "Total", status: "failed", error: "expect(received).toBe(expected)" }],
      { diff, suite: { files: [{ path: "a.spec.ts", content: "test('Total', async () => {});\n" }] } },
      async (_schema, messages) => {
        prompt = String((messages[0] as { content: unknown }).content);
        return { verdicts: [{ test: "Total", verdict: "unclear", hunk: null, diagnosis: "Neither shows why.", cause: "unknown" }] } as never;
      },
    );
    expect(prompt).toContain("Do not guess a cause");
    expect(verdicts).toEqual([{ test: "Total", verdict: "unclear", diagnosis: "Neither shows why." }]);
  });

  it.each([
    ["unclear", null, undefined],
    ["intent-change", null, undefined], // no hunk: the verdict becomes unclear
    ["intent-change", 2, "expectation"],
  ] as const)("%s with hunk %j: the cause `expectation` needs a verdict that rests on the diff", async (verdict, hunk, cause) => {
    const verdicts = await diagnoseFailures(
      [{ test: "Total", status: "failed", error: "expect(received).toBe(expected)" }],
      { diff, suite: { files: [] } },
      async () => ({ verdicts: [{ test: "Total", verdict, hunk, diagnosis: "The value differs.", cause: "expectation" }] }) as never,
    );
    expect(verdicts[0]!.cause).toBe(cause);
  });

  it.each(["unclear", " Drift. ", "intent-change", ""])("a diagnosis that only repeats a verdict (%j) is said to be missing", async (diagnosis) => {
    const verdicts = await diagnoseFailures(
      [{ test: "Total", status: "failed", error: "expect(received).toBe(expected)" }],
      { diff, suite: { files: [] } },
      async () => ({ verdicts: [{ test: "Total", verdict: "unclear", hunk: null, diagnosis, cause: null }] }) as never,
    );
    expect(verdicts[0]!.diagnosis).toBe("the model gave no explanation");
  });

  const suite = { files: [{ path: "login.spec.ts", content: "test('Login', async () => {});\ntest('Total', async () => {});\n" }] };
  const failed = [
    { test: "Login", status: "failed" as const, error: "locator('#login') not found" },
    { test: "Total", status: "failed" as const, error: "expected 100, got 90" },
    { test: "Orphan", status: "failed" as const, error: "boom" },
  ];

  it("drift stays drift; an intent change must name a real hunk, else it is unclear; a test the model skipped is unclear", async () => {
    const prompts: string[] = [];
    const invoke = (async (_s: unknown, messages: { content: string }[]) => {
      prompts.push(messages[0]!.content);
      return {
        verdicts: [
          { test: "Login", verdict: "drift", hunk: 1, diagnosis: "#login renamed to #sign-in" },
          { test: "Total", verdict: "intent-change", hunk: 7, diagnosis: "price rule changed" },
          { test: "Ghost", verdict: "drift", hunk: 1, diagnosis: "not a failing test" },
        ],
      };
    }) as never;
    const v = await diagnoseFailures(failed, { diff, suite }, invoke);
    expect(v).toEqual([
      { test: "Login", verdict: "drift", hunk: "src/login.html @@ -3,3 +3,3 @@", diagnosis: "#login renamed to #sign-in" },
      { test: "Total", verdict: "unclear", diagnosis: "price rule changed (the model named no hunk of the diff)" },
      { test: "Orphan", verdict: "unclear", diagnosis: "no diagnosis for this test" },
    ]);
    expect(prompts[0]).toContain("[1] src/login.html @@ -3,3 +3,3 @@");
    expect(prompts[0]).toContain("locator('#login') not found");
    expect(prompts[0]).toContain("test('Login'");
  });

  it("an intent change with a real hunk names that hunk", async () => {
    const invoke = (async () => ({ verdicts: [{ test: "Total", verdict: "intent-change", hunk: 2, diagnosis: "10% discount" }] })) as never;
    const v = await diagnoseFailures([failed[1]!], { diff, suite }, invoke);
    expect(v).toEqual([{ test: "Total", verdict: "intent-change", hunk: "src/cart.ts @@ -10,2 +10,2 @@", diagnosis: "10% discount" }]);
  });
});

describe("markFixme", () => {
  it("test(...) → test.fixme(...) with the diagnosis and hunk above it; an unknown title is reported", () => {
    const suite = { files: [{ path: "a.spec.ts", content: "import { test } from '@playwright/test';\n  test(\"Total\", async () => {});\ntest('Other', async () => {});\n" }] };
    const r = markFixme(suite, [
      { test: "Total", verdict: "intent-change", hunk: "src/cart.ts @@ -10,2 +10,2 @@", diagnosis: "10% off\n*/ now" },
      { test: "Missing", verdict: "unclear", diagnosis: "x" },
    ]);
    expect(r.suite.files[0]!.content).toContain(
      '  // cairn: fixme (intent-change) — 10% off */ now [diff: src/cart.ts @@ -10,2 +10,2 @@]\n  test.fixme("Total", async',
    );
    expect(r.suite.files[0]!.content).toContain("test('Other'");
    expect(r.unmarked).toEqual(["Missing"]);
  });
});

describe("repairDiff", () => {
  it("a unified diff of before → after, by file path; empty when nothing changed", async () => {
    const before = { files: [{ path: "a.spec.ts", content: "click('#login')\n" }] };
    const after = { files: [{ path: "a.spec.ts", content: "click('#sign-in')\n" }] };
    const d = await repairDiff(before, after);
    expect(d).toContain("--- a/a.spec.ts");
    expect(d).toContain("-click('#login')");
    expect(d).toContain("+click('#sign-in')");
    expect(await repairDiff(before, before)).toBe("");
  });
});

describe("run summary (K2)", () => {
  it("shows the repair calls used / max next to the run's LLM calls", async () => {
    const { renderRunSummary } = await import("../../src/agent/summary.js");
    const lines = renderRunSummary({ runDir: "runs/x", budget: { used: 3, max: 80 }, repair: { used: 2, max: 3 } });
    expect(lines).toContain("  Repair:    2 / 3 LLM calls (diff diagnosis + repair attempts) · 1 left");
    expect(renderRunSummary({ runDir: "runs/x" }).some((l) => l.includes("Repair:"))).toBe(false);
  });
});

describe("review fixes", () => {
  it("a deleted file's hunk keeps its old name", () => {
    const h = parseHunks("diff --git a/old.ts b/old.ts\ndeleted file mode 100644\n--- a/old.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-x\n");
    expect(h.map((x) => x.file)).toEqual(["old.ts"]);
  });

  it("a report title with a Playwright project suffix still finds its test()", () => {
    const suite = { files: [{ path: "a.spec.ts", content: "test('Total', async () => {});\n" }] };
    const r = markFixme(suite, [{ test: "Total [chromium]", verdict: "unclear", diagnosis: "x" }]);
    expect(r.unmarked).toEqual([]);
    expect(r.suite.files[0]!.content).toContain("test.fixme('Total'");
  });
});

describe("second review fixes", () => {
  it("lines inside a hunk that look like headers stay content; a second @@ starts a new hunk", () => {
    const h = parseHunks("diff --git a/q.sql b/q.sql\n--- a/q.sql\n+++ b/q.sql\n@@ -1,2 +1,2 @@\n--- old comment\n+++ new comment\n@@ -9 +9 @@\n-x\n+y\n");
    expect(h.map((x) => x.file)).toEqual(["q.sql", "q.sql"]);
    expect(h[0]!.text).toContain("--- old comment\n+++ new comment\n");
  });

  it("repairDiff keeps a real folder named before/after inside a path", async () => {
    const d = await repairDiff({ files: [{ path: "data/before/x.ts", content: "a\n" }] }, { files: [{ path: "data/before/x.ts", content: "b\n" }] });
    expect(d).toContain("--- a/data/before/x.ts");
    expect(d).toContain("+++ b/data/before/x.ts");
  });

  it("keepHeldFiles: a regenerated file under a new path keeps the whole delivered suite", async () => {
    const { keepHeldFiles } = await import("../../src/agent/diff-repair.js");
    const delivered = { files: [{ path: "a.spec.ts", content: "test('Total', async () => {});\n" }] };
    const repaired = { files: [{ path: "a.spec.ts", content: "test('Other', async () => {});\n" }, { path: "moved.spec.ts", content: "test('Total!', async () => {});\n" }] };
    expect(keepHeldFiles(delivered, repaired, ["Total"]).suite).toBe(delivered);
  });

  it("sameDir: one folder by real path; letter case does not matter on Windows", async () => {
    const { sameDir } = await import("../../src/agent/diff-repair.js");
    const dir = await mkdtemp(join(tmpdir(), "cairn-same-"));
    try {
      expect(await sameDir(dir, join(dir, "x", ".."))).toBe(true);
      if (process.platform === "win32") expect(await sameDir(dir, dir.toUpperCase())).toBe(true);
      expect(await sameDir(dir, join(dir, "other"))).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
