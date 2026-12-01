import { describe, it, expect } from "vitest";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadKnowledge, loadApiCreds, loadProjectMemory, memoryProgressLine, parseMemoryRules } from "../../src/knowledge/index.js";

describe("loadKnowledge", () => {
  it("includes global (no url) + those whose url pattern is in the URL; skips the rest", async () => {
    const dir = await mkdtemp(join(tmpdir(), "qa-know-"));
    try {
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "global.md"), "Креденшели: admin@test / secret");
      await writeFile(join(dir, "gen.md"), "---\nurl: /generate\n---\nSubmit вимкнено доки email невалідний");
      await writeFile(join(dir, "other.md"), "---\nurl: /admin\n---\nЛише для адмінів");

      const text = await loadKnowledge(dir, { url: "https://app/generate" });
      expect(text).toContain("Креденшели"); // global always
      expect(text).toContain("Submit вимкнено"); // /generate matches
      expect(text).not.toContain("Лише для адмінів"); // /admin does not match
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("no directory → ''", async () => {
    expect(await loadKnowledge(join(tmpdir(), "no-knowledge-xyz"), { url: "https://x" })).toBe("");
  });

  // BORROW-03 (#92): scope-aware injection — web | api | all.
  describe("scope-aware injection (#92)", () => {
    async function fixture(): Promise<string> {
      const dir = await mkdtemp(join(tmpdir(), "qa-know-scope-"));
      await mkdir(join(dir, "api"), { recursive: true });
      // base dir → web by default; explicit scope: all for shared creds; api subdir → api by default.
      await writeFile(join(dir, "web-page.md"), "---\nurl: /generate\n---\nWEB-ONLY note");
      await writeFile(join(dir, "creds.md"), "---\nscope: all\n---\nSHARED creds admin@test/secret");
      await writeFile(join(dir, "api", "users.md"), "---\nendpoint: /users\n---\nAPI-ONLY note");
      return dir;
    }

    it("web run injects web+all, NOT api", async () => {
      const dir = await fixture();
      try {
        const text = await loadKnowledge(dir, { scope: "web", url: "https://app/generate" });
        expect(text).toContain("WEB-ONLY"); // web file matched
        expect(text).toContain("SHARED creds"); // all available to web
        expect(text).not.toContain("API-ONLY"); // api hidden from web
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("api run injects api+all, NOT web", async () => {
      const dir = await fixture();
      try {
        const text = await loadKnowledge(dir, { scope: "api", endpoint: "https://app/api/users" });
        expect(text).toContain("API-ONLY"); // api file matched by endpoint
        expect(text).toContain("SHARED creds"); // all available to api
        expect(text).not.toContain("WEB-ONLY"); // web hidden from api
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("a base-dir file without scope: stays web (back-compat default)", async () => {
      const dir = await mkdtemp(join(tmpdir(), "qa-know-bc-"));
      try {
        await writeFile(join(dir, "legacy.md"), "---\nurl: /generate\n---\nLEGACY note");
        // visible to a web run…
        expect(await loadKnowledge(dir, { url: "https://app/generate" })).toContain("LEGACY");
        // …and NOT to an api run (it is web-scoped by default, not all).
        expect(await loadKnowledge(dir, { scope: "api", endpoint: "/generate" })).not.toContain("LEGACY");
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("an unknown/empty scope: value falls back to the directory default", async () => {
      const dir = await mkdtemp(join(tmpdir(), "qa-know-bad-"));
      try {
        await writeFile(join(dir, "weird.md"), "---\nscope: nonsense\n---\nWEIRD note");
        // unknown scope → directory default (base = web)
        expect(await loadKnowledge(dir, { scope: "web" })).toContain("WEIRD");
        expect(await loadKnowledge(dir, { scope: "api" })).not.toContain("WEIRD");
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  });

  // API-3 (#133): auth/headers for an api run, from api/all-scope `header.*` front-matter.
  describe("loadApiCreds (#133)", () => {
    it("collects header.* from api+all scope, resolves ${ENV}, skips web-scoped files", async () => {
      const dir = await mkdtemp(join(tmpdir(), "qa-creds-"));
      process.env.API_TOKEN = "tok-123";
      try {
        await mkdir(join(dir, "api"), { recursive: true });
        await writeFile(join(dir, "creds.md"), "---\nscope: all\nheader.Authorization: Bearer ${API_TOKEN}\n---\nshared creds");
        await writeFile(join(dir, "api", "users.md"), "---\nendpoint: /users\nheader.X-Api-Key: abc\n---\napi note");
        await writeFile(join(dir, "web.md"), "---\nheader.X-Web: nope\n---\nweb file");

        const creds = await loadApiCreds(dir, { endpoint: "https://api.test/users" });
        expect(creds["Authorization"]).toBe("Bearer tok-123"); // all-scope + env-resolved
        expect(creds["X-Api-Key"]).toBe("abc"); // api-scope, endpoint matched
        expect(creds["X-Web"]).toBeUndefined(); // web-scoped file ignored on an api run
      } finally {
        delete process.env.API_TOKEN;
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("an endpoint-keyed creds file only applies when its key is in the target", async () => {
      const dir = await mkdtemp(join(tmpdir(), "qa-creds2-"));
      try {
        await mkdir(join(dir, "api"), { recursive: true });
        await writeFile(join(dir, "api", "admin.md"), "---\nendpoint: /admin\nheader.X-Admin: 1\n---\nadmin");
        expect(await loadApiCreds(dir, { endpoint: "https://api.test/users" })).toEqual({});
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  });
});

// ADR-0021 §4: the project's memory file, in the exact shape the platform exports it.
const RULES_MD = [
  "# Project memory",
  "",
  "The rules a person accepted for this project in Plune. Exported from Plune; change them there - a new export replaces this file.",
  "",
  "## rule-1",
  "",
  "> Sign in through the API fixture, never through the login form.",
  "",
  "Source: answer `q-1`. Accepted by `user-a` on 2026-11-30.",
  "",
  "## rule-2",
  "",
  "> Checkout has three steps.",
  ">",
  "> ## Not a heading: the coupon field is on step two.",
  "",
  "Source: decline `p-7`. Accepted by `user-b` on 2026-12-01.",
  "",
].join("\n");

describe("project memory (plune/memory/rules.md, CAIRN.md)", () => {
  it("parses the exported rules.md: one rule per heading, quoted lines only, metadata left out", () => {
    expect(parseMemoryRules(RULES_MD)).toEqual([
      "Sign in through the API fixture, never through the login form.",
      "Checkout has three steps.\n\n## Not a heading: the coupon field is on step two.",
    ]);
    expect(parseMemoryRules(RULES_MD.replace(/\n/g, "\r\n"))).toHaveLength(2);
    expect(parseMemoryRules("# Project memory\n\nThe rules ...\n\nNo rules yet.\n")).toEqual([]);
  });

  it("loads rules.md and CAIRN.md from the repo into one prompt section and says so in one line", async () => {
    const repo = await mkdtemp(join(tmpdir(), "cairn-memory-"));
    try {
      await mkdir(join(repo, "plune", "memory"), { recursive: true });
      await writeFile(join(repo, "plune", "memory", "rules.md"), RULES_MD);
      await writeFile(join(repo, "CAIRN.md"), "Page objects live in e2e/pages.\n");
      const m = await loadProjectMemory(repo);
      expect(m.rules).toHaveLength(2);
      expect(m.section).toContain("- Sign in through the API fixture, never through the login form.");
      expect(m.section).toContain("  ## Not a heading"); // a rule's own lines stay inside its list item
      expect(m.section).toContain("Page objects live in e2e/pages.");
      expect(m.section).not.toContain("Accepted by");
      expect(memoryProgressLine(m)).toBe("project memory: 2 rule(s) from plune/memory/rules.md + CAIRN.md");
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  it("absent files → no rules, empty section, the line says the file is not there", async () => {
    const m = await loadProjectMemory(join(tmpdir(), "no-memory-repo-xyz"));
    expect(m).toEqual({ found: false, rules: [], cairnMd: false, section: "" });
    expect(memoryProgressLine(m)).toBe("project memory: no plune/memory/rules.md");
  });
});
