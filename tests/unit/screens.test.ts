import { describe, expect, it } from "vitest";
import { crawlFlow, norm } from "../../src/flow/crawl.js";
import { parseAriaSnapshot } from "../../src/observe/parse-aria.js";
import { MAX_SCREENS, optionsHint, readScreens, screenShape, screensSection, shortAria } from "../../src/observe/screens.js";

const NAV = `- navigation "Main":
  - link "Items":
    - /url: "#/items"
  - link "New booking":
    - /url: "#/new"
  - link "Log out":
    - /url: /logout
  - link "Help":
    - /url: https://help.example.org/
  - link "Export CSV":
    - /url: /api/export`;
const PAGES: Record<string, string> = {
  "http://app/demo": `${NAV}\n- link "Lamp":\n  - /url: "#/items/7"\n- link "Drill":\n  - /url: "#/items/8"`,
  "http://app/demo#/items": NAV,
  "http://app/demo#/new": `${NAV}\n- combobox "Category":\n  - option "Audio" [selected]\n  - option "Tools"\n- textbox "Owner": jane@example.org`,
  "http://app/demo#/items/7": `${NAV}\n- heading "Lamp" [level=2]`,
};
function browser() {
  const opened: string[] = [];
  return {
    opened,
    observe: async ({ url }: { url?: string }) => {
      opened.push(url!);
      if (!PAGES[url!]) throw new Error("page.goto: Download is starting");
      return { url: url!, ariaSnapshot: PAGES[url!]!, screenshotB64: "", capturedBy: "lib" as const, consoleErrors: [] };
    },
  };
}
const start = { url: "http://app/demo", aria: PAGES["http://app/demo"]! };

describe("the screens of an app", () => {
  it("opens one screen of each shape by its address, and nothing that ends the session or leaves the app", async () => {
    const b = browser();
    const read = await readScreens(b as never, start);
    expect(read.map((s) => s.url)).toEqual(["http://app/demo", "http://app/demo#/items", "http://app/demo#/new", "http://app/demo#/items/7"]);
    expect(screensSection(read)).toContain("(the top is that of the start page)");
    expect(b.opened).not.toContain("http://app/logout");
    expect(b.opened.some((u) => u.includes("help.example.org"))).toBe(false);
    expect(b.opened).not.toContain("http://app/demo#/items/8");
    expect((await readScreens(browser() as never, start, { max: 2 })).length).toBe(2);
    expect(MAX_SCREENS).toBeGreaterThan(2);
  });

  it("presses the buttons of the navigation, but none outside it", async () => {
    const aria = '- navigation:\n  - button "Cases"\n  - button "Runs"\n  - button "Sign out"\n- main:\n  - button "Add case"';
    const pressed: string[] = [];
    const names = new Map(parseAriaSnapshot(aria).map((e) => [e.ref, e.name!]));
    let at = "";
    const read = await readScreens(
      {
        observe: async (o: { url?: string }) => { if (o.url) at = ""; return { url: `http://app/demo${at}`, ariaSnapshot: at ? '- link "Release"' : aria, screenshotB64: "", capturedBy: "lib", consoleErrors: [] }; },
        act: async (a: { ref: string }) => { pressed.push(names.get(a.ref)!); if (names.get(a.ref) === "Runs") at = "#/runs"; return { ok: true }; },
      } as never,
      { url: "http://app/demo", aria },
    );
    expect(pressed).toEqual(["Cases", "Runs"]);
    expect(read.map((s) => [s.url, s.via])).toEqual([["http://app/demo", undefined], ["http://app/demo#/runs", "Runs"]]);
  });

  it("tells routes from anchors and records", () => {
    expect(screenShape("http://app/demo#/items/7?x=1")).toBe(screenShape("http://app/demo#/items/8"));
    expect(screenShape("http://app/demo#section")).toBe(screenShape("http://app/demo"));
    expect(screenShape("http://app/items/7")).not.toBe(screenShape("http://app/items"));
    expect(norm("http://app/demo#/runs")).not.toBe(norm("http://app/demo"));
    expect(norm("http://app/demo/#top")).toBe(norm("http://app/demo"));
  });

  it("gives the model the real options, masks personal text and says that records are samples", async () => {
    const text = screensSection(await readScreens(browser() as never, start), (s) => s.replaceAll("Drill", "[secret]"));
    expect(text).toContain('option "Tools"');
    expect(text).toContain('(opened by "New booking")');
    expect(text).not.toContain("jane@example.org");
    expect(text).not.toContain("Drill");
    expect(text).not.toContain("/url");
    expect(screensSection([])).toBe("");
  });

  it("keeps the head and two rows of a long table and says how many are left out", () => {
    const rows = Array.from({ length: 9 }, (_, i) => `  - row "R${i} ${i}":\n    - cell "R${i}"\n    - cell "${i}"`).join("\n");
    const short = shortAria(`- table:\n${rows}\n- button "Next"`);
    expect(short).toContain('cell "R2"');
    expect(short).not.toContain('"R3');
    expect(short).toContain("… 6 more like these");
    expect(short).toContain('button "Next"');
  });

  it("puts the options on the list box's line", () => {
    const [box] = parseAriaSnapshot(PAGES["http://app/demo#/new"]!).filter((e) => e.role === "combobox");
    expect(box!.options).toEqual(["Audio", "Tools"]);
    expect(optionsHint(box!)).toBe(' [options: "Audio", "Tools"]');
    expect(optionsHint({})).toBe("");
  });

  it("--flow follows hash routes as pages", async () => {
    let at = "";
    const links = parseAriaSnapshot(start.aria);
    const gateway = {
      observe: async ({ url }: { url?: string }) => { at = url ?? at; return { url: at, ariaSnapshot: PAGES[at]!, screenshotB64: "", capturedBy: "lib", consoleErrors: [] }; },
      act: async ({ ref }: { ref: string }) => { const u = links.find((e) => e.ref === ref)!.url!; if (!u.startsWith("#")) return { ok: false }; at = `http://app/demo${u}`; return { ok: true }; },
      verify: async (els: object[]) => els.map((e) => ({ ...e, count: 1, verified: true })),
    };
    const graph = await crawlFlow({ url: start.url, study: { url: start.url, ariaYaml: start.aria, screenshotB64: "", capturedBy: "lib", elements: links, consoleErrors: [] } as never, verified: [], transitions: [] }, { gateway: gateway as never }, { maxPages: 3 });
    expect(graph.nodes.map((n) => n.url)).toEqual(["http://app/demo", "http://app/demo#/items", "http://app/demo#/new"]);
  });
});
