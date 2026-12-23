import { makeGateway } from "../browser/index.js";
import { loadDesktopApp } from "../browser/desktop.js";
import { redact } from "../environment/redact.js";
import { parseAriaSnapshot } from "../observe/parse-aria.js";
import type { GeneratedSuite } from "../codegen/index.js";
import type { TestResult } from "../validate/index.js";

/** #405: what `automate --app` reads from the app's window before the codegen. */
export interface DesktopStudy {
  /** The address the window shows (`http://tauri.localhost/`): the origin the write guard watches. */
  url: string;
  ariaSnapshot: string;
  elements: number;
  /** Values of the app's `env` that may be secrets, for the run's redaction. */
  secrets: string[];
}

const SNAPSHOT_LIMIT = 12_000;

/**
 * The values of the app's `env` a run masks. A short one ("1", "true") is a switch, and masking it would blot out half of
 * every message; one with a placeholder is a port or a folder of ours.
 */
export const appSecrets = (env: Record<string, string>): string[] =>
  Object.values(env).filter((v) => v.length >= 8 && !v.includes("{port}") && !v.includes("{profile}"));

/** Starts the app with a clean profile, reads its first window and ends it. The snapshot comes redacted: it goes to a model. */
export async function studyDesktopApp(appFile: string): Promise<DesktopStudy> {
  const app = await loadDesktopApp(appFile);
  const secrets = appSecrets(app.env);
  const gateway = makeGateway({ backend: "lib", desktop: { app } });
  try {
    const seen = await gateway.observe({});
    const ariaSnapshot = redact(seen.ariaSnapshot, secrets, false);
    return {
      url: seen.url,
      ariaSnapshot,
      elements: parseAriaSnapshot(ariaSnapshot).length,
      secrets,
    };
  } finally {
    await gateway.close();
  }
}

/** The codegen's rules for a desktop app: they override the ones written for a page at an address. */
export function desktopCodegenSection(study: Pick<DesktopStudy, "ariaSnapshot">): string {
  const cut = study.ariaSnapshot.length > SNAPSHOT_LIMIT;
  return [
    "DESKTOP APP (strict): this is the window of a desktop app, not a web site. It overrides every rule above about navigation.",
    "- `page` is the app's window, already open on its start screen, in a new copy of the app with a clean profile for each test.",
    "- Never call page.goto(), page.reload(), context.newPage() or browser.*: the window has no address to open. A case step that says to start or open the app only asserts that the start screen is visible.",
    "- Import test and expect from '@playwright/test' as usual; do not start or connect to the app yourself.",
    "- The app's own questions and dialogs are elements of the page: read and answer them with getByRole('dialog') or getByRole('alertdialog') and the buttons in it. page.waitForEvent('dialog') and page.once('dialog') see only alert(), confirm() and prompt(); use them only when the case names one of those.",
    "- Native menus, system dialogs and other windows are out of reach: do not write steps for them.",
    `ARIA snapshot of the start screen${cut ? " (its beginning)" : ""}. Take roles and names from it; a dialog a step opens is not in it:`,
    "```yaml",
    study.ariaSnapshot.slice(0, SNAPSHOT_LIMIT),
    "```",
  ].join("\n");
}

const FAILURE_LIMIT = 4_000;
/** A line without what differs only in writing: Playwright's refs and cursors, and the colon before children. */
const bare = (line: string): string => line.replace(/ \[(?:ref|cursor)=[^\]]*\]/g, "").replace(/:?\s*$/, "");
/** Plain containers, which the start snapshot leaves out: only their text says anything. */
const PLAIN = /^- (?:generic|text)(?:: "?(.*?)"?)?$/;

/**
 * What the window showed when each test failed and the start screen did not: a dialog a step opened, with the real names
 * of its buttons. The codegen reads only the start screen, so a repair could otherwise do no more than guess again.
 * The snapshots come redacted, as the errors do.
 */
export function windowAtFailure(results: readonly TestResult[], startSnapshot: string): string {
  const start = new Set(startSnapshot.split("\n").map((l) => bare(l).trim()));
  return results
    .flatMap((r) => {
      if (r.status === "passed" || !r.pageSnapshot) return [];
      const fresh = r.pageSnapshot.split("\n").map(bare).filter((l) => {
        const plain = PLAIN.exec(l.trim());
        return plain ? !!plain[1] && !startSnapshot.includes(plain[1]) : !start.has(l.trim());
      }).join("\n");
      return fresh ? [`In the window when "${r.test}" failed, not on the start screen (ARIA lines):\n${fresh.slice(0, FAILURE_LIMIT)}`] : [];
    })
    .join("\n");
}

/**
 * What a repair of a desktop spec starts from. A repair writes the whole spec again, and past its first screen it has
 * only what earlier attempts found: without them it forgets one dialog while it learns the next.
 */
export function desktopRepairSection(previous: GeneratedSuite | undefined, windows: readonly string[]): string {
  return [
    ...(windows.length ? ["WINDOWS SEEN by the attempts so far, oldest first. Take roles, names and texts from them, not from the wording of the case:", ...windows] : []),
    ...(previous
      ? [
          "PREVIOUS SPEC: keep every line that ran before the failure, and change only from the line that failed on. Never weaken or drop a check of the case to get past it. When a step opens a window that is not listed, let the next check fail on it: the next attempt is shown it. No loops, no conditions and no toPass() around a guess.",
          ...previous.files.map((f) => `\`\`\`ts\n// ${f.path}\n${f.content}\n\`\`\``),
        ]
      : []),
  ].join("\n");
}
