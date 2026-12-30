import type { BrowserGateway } from "../browser/gateway.js";
import type { ElementRef } from "../browser/types.js";
import { isDestructiveLink, sameOrigin } from "../flow/crawl.js";
import { maskPersonal } from "./mask.js";
import { parseAriaSnapshot } from "./parse-aria.js";

/** A screen of the app as it is now: what a test that leaves the start page will meet. */
export interface Screen {
  url: string;
  /** The link that names it; absent for the start page. */
  via?: string;
  aria: string;
}

/** The start page and the screens its links lead to. Beyond this the prompt grows faster than its use. */
export const MAX_SCREENS = 8;
const MAX_LINES = 90;
/** Rows, list items and options that repeat: a few show the pattern, the rest only costs. */
const MAX_ALIKE = 2;

/** `#/items/7` and `#/items/8` are one screen with other data: numbers and long ids are not part of its shape. */
export const screenShape = (url: string): string => {
  const u = new URL(url);
  return (u.origin + u.pathname + (u.hash.startsWith("#/") || u.hash.startsWith("#!") ? u.hash.replace(/\?.*$/, "") : ""))
    .replace(/(?<=[/#])(?:\d+|[0-9a-f]{8,}(?:-[0-9a-f]+)*)(?=\/|$)/gi, ":id")
    .replace(/\/$/, "");
};

/** The buttons inside a navigation landmark, with the refs `parseAriaSnapshot` gives them. */
function navButtons(aria: string): ElementRef[] {
  let nav = -1;
  const names = new Set<string>();
  for (const line of aria.split(/\r?\n/)) {
    const indent = line.length - line.trimStart().length;
    if (indent <= nav) nav = -1;
    if (/^\s*- navigation\b/.test(line)) nav = indent;
    const name = nav >= 0 ? /^- button "((?:[^"\\]|\\.)*)"(?!.*\[(?:disabled|expanded))/.exec(line.trimStart())?.[1] : undefined;
    if (name) names.add(name);
  }
  return parseAriaSnapshot(aria).filter((e) => e.role === "button" && e.name && names.has(e.name) && !isDestructiveLink(e.name));
}

/**
 * Open the screens the start page links to, and those they link to, one of each shape. Links are opened by their address;
 * the only thing pressed is a button of the start page's navigation, which many apps have in place of links. What names a
 * deletion or a sign-out, another origin and a download are left out. No model call.
 */
export async function readScreens(gateway: Pick<BrowserGateway, "observe" | "act">, start: Screen, opts: { max?: number; onProgress?: (e: string) => void } = {}): Promise<Screen[]> {
  const max = opts.max ?? MAX_SCREENS;
  const out: Screen[] = [start];
  const seen = new Set([screenShape(start.url)]);
  /** A redirect to a screen we have, a way out of the app or the same content under another address adds nothing. */
  const add = (obs: { url: string; ariaSnapshot: string }, via: string | undefined): void => {
    const known = out.some((s) => s.aria === obs.ariaSnapshot || (s !== start && screenShape(s.url) === screenShape(obs.url)));
    seen.add(screenShape(obs.url));
    if (sameOrigin(start.url, obs.url) && !known) out.push({ url: obs.url, ...(via ? { via } : {}), aria: obs.ariaSnapshot });
  };
  for (const b of navButtons(start.aria)) {
    if (out.length >= max) break;
    try {
      await gateway.observe({ url: start.url });
      if ((await gateway.act({ kind: "click", ref: b.ref })).ok) add(await gateway.observe({}), b.name);
    } catch {
      // a button that does not answer names no screen
    }
  }
  for (let i = 0; i < out.length && out.length < max; i += 1) {
    const from = out[i]!;
    for (const link of parseAriaSnapshot(from.aria)) {
      if (out.length >= max) break;
      if (link.role !== "link" || !link.url || isDestructiveLink(link.name) || isDestructiveLink(link.url)) continue;
      let url: string;
      try {
        url = new URL(link.url, from.url).toString();
      } catch {
        continue;
      }
      if (!/^https?:/.test(url) || !sameOrigin(start.url, url) || seen.has(screenShape(url))) continue;
      seen.add(screenShape(url));
      try {
        add(await gateway.observe({ url }), link.name);
      } catch {
        // a download or a page that does not open is no screen
      }
    }
  }
  opts.onProgress?.(`screens — read ${out.length}: ${out.map((s) => new URL(s.url).pathname + new URL(s.url).hash).join(", ")}`);
  return out;
}

/** The snapshot without link targets, and with at most MAX_ALIKE neighbours of the same kind (rows, items, links in them). */
export function shortAria(aria: string): string {
  const out: string[] = [];
  /** per indentation: the role of the last line there and how many of it came in a row */
  const runs = new Map<number, { role: string; n: number }>();
  let skip = Infinity;
  let left = 0;
  const flush = (): void => {
    if (left > 0) out.push(`${" ".repeat(skip)}- … ${left} more like these`);
    left = 0;
    skip = Infinity;
  };
  for (const line of aria.split(/\r?\n/)) {
    if (!line.trim() || /^\s*- \/(?:url|placeholder)\b/.test(line)) continue;
    const indent = line.length - line.trimStart().length;
    if (indent > skip) continue;
    const role = /^- '?([\w-]+)/.exec(line.trimStart())?.[1] ?? "";
    for (const k of [...runs.keys()]) if (k > indent) runs.delete(k);
    const run = runs.get(indent);
    const n = run?.role === role ? run.n + 1 : 1;
    runs.set(indent, { role, n });
    const repeats = role === "row" || role === "listitem" || role === "article" || role === "option";
    // the head of a table is a row too
    const limit = role === "option" ? 12 : role === "row" ? MAX_ALIKE + 1 : MAX_ALIKE;
    if (repeats && n > limit) {
      skip = indent;
      left += 1;
      continue;
    }
    flush();
    out.push(line);
  }
  flush();
  return out.length > MAX_LINES ? [...out.slice(0, MAX_LINES), `… ${out.length - MAX_LINES} more lines not shown`].join("\n") : out.join("\n");
}

/** The prompt section: the screens in the words of the accessibility tree. "" when only the start page is known and nothing is gained. */
export function screensSection(screens: readonly Screen[], mask: (s: string) => string = (s) => s): string {
  if (screens.length === 0) return "";
  const text = screens.map((s) => shortAria(s.aria).split("\n"));
  /** The header and the menu are the same on every screen: said once. */
  const body = (i: number): string => {
    const same = i === 0 ? 0 : text[i]!.findIndex((l, k) => l !== text[0]![k]);
    return same > 3 ? ["(the top is that of the start page)", ...text[i]!.slice(same)].join("\n") : text[i]!.join("\n");
  };
  return [
    `Screens of the app, read just now (accessibility tree; "…" marks what was left out). Names, options, columns and labels on them are REAL, like the elements above: a step or a locator on another screen uses exactly these. Records shown are samples: do not rely on them.
- A combobox with options is a list to choose from: pick one of the options shown (in code: selectOption({ label })), never type into it and never invent an option.
- What a screen shows only after an action (a message, a new row, another button) is not here.
- A new record can land on another page of a long list, or be hidden by a filter: when the screen has a search field, search for the record first; else page through.`,
    ...screens.map((s, i) => `### ${s.url}${i > 0 ? (s.via ? ` (opened by "${s.via}")` : "") : " (the start page)"}\n${maskPersonal(mask(body(i)))}`),
  ].join("\n\n");
}

/** The options of a list box, for the line of the element: without them the model types into it or makes some up. */
export function optionsHint(e: Pick<ElementRef, "options">): string {
  if (!e.options?.length) return "";
  const shown = e.options.slice(0, 12).map((o) => `"${o}"`).join(", ");
  return ` [options: ${shown}${e.options.length > 12 ? `, … ${e.options.length - 12} more` : ""}]`;
}
