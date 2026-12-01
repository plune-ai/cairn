import type { GeneratedSuite } from "./schema.js";

/**
 * Opt-in UI checks (#62, ADR-0026): accessibility (axe), measured layout defects and a visual diff, at each breakpoint.
 * They MEASURE; whether a page looks right stays a manual case for a human. Written beside the generated specs, never
 * by the model.
 */
export const UI_CHECKS_FILE = "ui-checks.spec.ts";
/** The layout helper the UI-checks spec imports (self-contained: no cairn install needed in the target project). */
export const LAYOUT_CHECKS_FILE = "layout-checks.ts";
/** Every UI-check test title starts with this; the repair loop leaves such tests alone (a finding, not broken code). */
export const UI_CHECKS_PREFIX = "ui-checks ·";
/** Viewport widths each check runs at (desktop, tablet, phone). */
export const UI_BREAKPOINTS: readonly number[] = [1440, 768, 375];
/** axe rule tags: WCAG 2.0 / 2.1 / 2.2 levels A and AA. */
export const AXE_TAGS: readonly string[] = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];

export type LayoutDefectKind = "clipped-text" | "overlap" | "horizontal-scroll";

export interface LayoutDefect {
  kind: LayoutDefectKind;
  /** A CSS path to the element (up to four levels, or from the nearest id). */
  selector: string;
  /** What was measured, in px. */
  detail: string;
  /** The first characters of the text concerned. */
  text?: string;
}

/**
 * The page-side scan, as source (like `watchScript`), so no bundler helper reaches into it and the generated helper
 * can carry it as a string. Measures, at the current viewport:
 * - clipped-text: a line of text cut by more than a quarter of its font size (min 2 px) by an ancestor with
 *   `overflow: hidden | clip`. A line wholly outside the box is hidden on purpose (carousel, collapsed panel) and
 *   not counted; `text-overflow: ellipsis` and `line-clamp` are intended truncation and not counted; a box of 1 px or
 *   less is the visually-hidden pattern and not counted.
 * - overlap: the centre of a text line in the viewport is covered by an element that is neither the text's element,
 *   inside it, nor around it.
 * - horizontal-scroll: the page is wider than the viewport; the outermost elements past the right edge are named
 *   (elements in a scroller, or fixed, do not widen the page).
 * ponytail: overlap is checked above the fold only (no scrolling); scroll the page per section if that ever matters.
 */
export const LAYOUT_SCAN = String.raw`() => {
  const MAX = 50;
  const out = [];
  const seen = new Set();
  const root = document.documentElement;
  const vw = root.clientWidth;
  const vh = innerHeight;
  const cssPath = (el) => {
    const parts = [];
    let cur = el;
    while (cur && cur !== root && parts.length < 4) {
      if (cur.id) { parts.unshift("#" + CSS.escape(cur.id)); break; }
      const tag = cur.tagName.toLowerCase();
      const parent = cur.parentElement;
      const same = parent ? Array.from(parent.children).filter((c) => c.tagName === cur.tagName) : [];
      parts.unshift(same.length > 1 ? tag + ":nth-of-type(" + (same.indexOf(cur) + 1) + ")" : tag);
      cur = parent;
    }
    return parts.join(" > ") || "html";
  };
  const add = (kind, el, detail, text) => {
    const selector = cssPath(el);
    const key = kind + " " + selector;
    if (seen.has(key) || out.length >= MAX) return false;
    seen.add(key);
    out.push(text ? { kind, selector, detail, text } : { kind, selector, detail });
    return true;
  };
  const clipsX = (s) => s.overflowX === "hidden" || s.overflowX === "clip";
  const clipsY = (s) => s.overflowY === "hidden" || s.overflowY === "clip";
  const truncates = (s) => s.textOverflow === "ellipsis" || (s.webkitLineClamp && s.webkitLineClamp !== "none");

  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const text = (n.textContent || "").replace(/\s+/g, " ").trim();
    const el = n.parentElement;
    if (!text || !el || /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|OPTION)$/.test(el.tagName)) continue;
    if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
    const range = document.createRange();
    range.selectNodeContents(n);
    const lines = Array.from(range.getClientRects()).filter((r) => r.width > 0 && r.height > 0);
    if (lines.length === 0) continue;
    const own = getComputedStyle(el);
    const tol = Math.max(2, (parseFloat(own.fontSize) || 16) * 0.25);
    const snippet = text.slice(0, 60);

    let clipped = false;
    let hidden = false;
    for (let a = el; a && !clipped; a = a.parentElement) {
      const s = getComputedStyle(a);
      const cx = clipsX(s);
      const cy = clipsY(s);
      if (!cx && !cy) continue;
      if (a.clientWidth <= 1 || a.clientHeight <= 1) { hidden = true; break; }
      if (truncates(s) || truncates(own)) break;
      const b = a.getBoundingClientRect();
      const left = b.left + a.clientLeft;
      const top = b.top + a.clientTop;
      const right = left + a.clientWidth;
      const bottom = top + a.clientHeight;
      let cut = 0;
      let side = "";
      for (const r of lines) {
        if (r.right <= left || r.left >= right || r.bottom <= top || r.top >= bottom) continue;
        if (cx && r.right - right > cut) { cut = r.right - right; side = "right"; }
        if (cx && left - r.left > cut) { cut = left - r.left; side = "left"; }
        if (cy && r.bottom - bottom > cut) { cut = r.bottom - bottom; side = "bottom"; }
        if (cy && top - r.top > cut) { cut = top - r.top; side = "top"; }
      }
      if (cut > tol) {
        clipped = true;
        add("clipped-text", el, "text cut by " + Math.round(cut) + "px at the " + side + " by " + (a === el ? "its own box" : cssPath(a)), snippet);
      }
    }
    if (clipped || hidden) continue;

    const first = lines[0];
    const x = first.left + first.width / 2;
    const y = first.top + first.height / 2;
    if (x < 0 || y < 0 || x >= vw || y >= vh) continue;
    const hit = document.elementFromPoint(x, y);
    if (hit && hit !== el && !el.contains(hit) && !hit.contains(el)) {
      add("overlap", el, "text covered by " + cssPath(hit) + " at " + Math.round(x) + "," + Math.round(y), snippet);
    }
  }

  if (root.scrollWidth > vw + 1) {
    let named = 0;
    for (const el of Array.from(document.body.querySelectorAll("*"))) {
      if (named >= 5) break;
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.right <= vw + 1) continue;
      const s = getComputedStyle(el);
      if (s.position === "fixed" || !el.checkVisibility()) continue;
      let inScroller = false;
      let outer = true;
      for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
        if (getComputedStyle(p).overflowX !== "visible") { inScroller = true; break; }
        if (p.getBoundingClientRect().right > vw + 1) outer = false;
      }
      if (inScroller || !outer) continue;
      if (add("horizontal-scroll", el, "right edge at " + Math.round(r.right) + "px, past the " + vw + "px viewport (page is " + root.scrollWidth + "px wide)")) named++;
    }
    if (named === 0) add("horizontal-scroll", root, "page is " + root.scrollWidth + "px wide in a " + vw + "px viewport");
  }
  return out;
}`;

/** The scan as one expression for `page.evaluate`. */
const SCAN_CALL = `(${LAYOUT_SCAN})()`;

/** Measure the layout defects of the page at its current viewport (see {@link LAYOUT_SCAN}). */
export function findLayoutDefects(page: { evaluate(expression: string): Promise<unknown> }): Promise<LayoutDefect[]> {
  return page.evaluate(SCAN_CALL) as Promise<LayoutDefect[]>;
}

/** The helper module written beside the UI-checks spec. The scan travels as a string, so the project's tsc never types it. */
export function layoutChecksModule(): string {
  return `// Measured layout defects (cairn --ui-checks, ADR-0026). Written by cairn; rewritten on the next run.
// clipped-text: a text line cut by an overflow: hidden/clip box (ellipsis and line-clamp are not counted).
// overlap: a text line in the viewport covered by another element. horizontal-scroll: the page is wider than the viewport.
import type { Page } from '@playwright/test';

export interface LayoutDefect {
  kind: ${JSON.stringify("clipped-text")} | ${JSON.stringify("overlap")} | ${JSON.stringify("horizontal-scroll")};
  selector: string;
  detail: string;
  text?: string;
}

const SCAN = ${JSON.stringify(SCAN_CALL)};

export function findLayoutDefects(page: Page): Promise<LayoutDefect[]> {
  return page.evaluate(SCAN) as Promise<LayoutDefect[]>;
}
`;
}

/** The UI-checks spec for one page: per breakpoint, an axe test, a layout-defect test and a visual-diff test. */
export function renderUiChecksSpec(url: string, breakpoints: readonly number[] = UI_BREAKPOINTS): string {
  const p = UI_CHECKS_PREFIX;
  return `// UI checks (cairn --ui-checks, ADR-0026). They measure; they do not judge. Whether the page looks right
// stays a manual case for a human. Per breakpoint: accessibility rules (axe, WCAG A/AA), layout defects
// (clipped text, overlap, horizontal scroll) and a visual diff against a baseline.
// Needs @axe-core/playwright in this project: npm i -D @axe-core/playwright
// The first run writes the visual baseline (and says so in an annotation); later runs compare against it.
// To refresh it on purpose: npx playwright test --update-snapshots
import { test, expect } from '@playwright/test';
import { existsSync } from 'node:fs';
import { findLayoutDefects } from './${LAYOUT_CHECKS_FILE.replace(/\.ts$/, "")}';

const URL = ${JSON.stringify(url)};
const BREAKPOINTS = ${JSON.stringify(breakpoints)};
const AXE_TAGS = ${JSON.stringify(AXE_TAGS)};

for (const width of BREAKPOINTS) {
  test.describe(\`\${width}px\`, () => {
    test.use({ viewport: { width, height: 900 } });

    test(\`${p} accessibility (axe) · \${width}px\`, async ({ page }) => {
      const axe = await import('@axe-core/playwright').catch(() => {
        throw new Error('ui-checks: @axe-core/playwright is not installed — npm i -D @axe-core/playwright');
      });
      const AxeBuilder = axe.default;
      await page.goto(URL);
      const { violations } = await new AxeBuilder({ page }).withTags([...AXE_TAGS]).analyze();
      expect(violations.map((v) => \`\${v.id} (\${v.impact}): \${v.help} — \${v.nodes.map((n) => n.target.join(' ')).join(', ')}\`)).toEqual([]);
    });

    test(\`${p} layout defects · \${width}px\`, async ({ page }) => {
      await page.goto(URL);
      const defects = await findLayoutDefects(page);
      expect(defects.map((d) => \`\${d.kind} \${d.selector}: \${d.detail}\`)).toEqual([]);
    });

    test(\`${p} visual diff · \${width}px\`, async ({ page }, testInfo) => {
      await page.goto(URL);
      const name = \`page-\${width}.png\`;
      const baseline = testInfo.snapshotPath(name, { kind: 'screenshot' });
      if (existsSync(baseline)) {
        await expect(page).toHaveScreenshot(name, { fullPage: true });
        return;
      }
      // No baseline yet: write it with toHaveScreenshot's own settings (toHaveScreenshot would fail this run); the next run compares.
      await page.screenshot({ path: baseline, fullPage: true, animations: 'disabled', caret: 'hide', scale: 'css' });
      testInfo.annotations.push({ type: 'visual-baseline', description: \`written: \${name}\` });
    });
  });
}
`;
}

/** The suite with the UI-checks spec and its helper in it (in place of any file of those names the model wrote). */
export function withUiChecks(suite: GeneratedSuite, url: string): GeneratedSuite {
  const ours = new Set([UI_CHECKS_FILE, LAYOUT_CHECKS_FILE]);
  return {
    files: [
      ...suite.files.filter((f) => !ours.has(f.path)),
      { path: LAYOUT_CHECKS_FILE, content: layoutChecksModule() },
      { path: UI_CHECKS_FILE, content: renderUiChecksSpec(url) },
    ],
  };
}
