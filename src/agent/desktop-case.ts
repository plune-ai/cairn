import { makeGateway } from "../browser/index.js";
import { loadDesktopApp } from "../browser/desktop.js";
import { parseAriaSnapshot } from "../observe/parse-aria.js";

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

/** Starts the app with a clean profile, reads its first window and ends it. */
export async function studyDesktopApp(appFile: string): Promise<DesktopStudy> {
  const app = await loadDesktopApp(appFile);
  const gateway = makeGateway({ backend: "lib", desktop: { app } });
  try {
    const { url, ariaSnapshot } = await gateway.observe({});
    return {
      url,
      ariaSnapshot,
      elements: parseAriaSnapshot(ariaSnapshot).length,
      // A short value ("1", "true") is a switch, and masking it would blot out half of every message.
      secrets: Object.values(app.env).filter((v) => v.length >= 8 && !v.includes("{")),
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
    "- Native menus, system dialogs and other windows are out of reach: do not write steps for them.",
    `ARIA snapshot of the start screen${cut ? " (its beginning)" : ""}. Take roles and names from it; a dialog a step opens is not in it:`,
    "```yaml",
    study.ariaSnapshot.slice(0, SNAPSHOT_LIMIT),
    "```",
  ].join("\n");
}
