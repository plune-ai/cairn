import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { assessSuite, type AssessedCase, type AssessReport } from "./assess.js";
import { scan } from "./lint.js";
import type { GeneratedSuite } from "./schema.js";
import { LAYOUT_CHECKS_FILE, UI_CHECKS_FILE } from "./ui-checks.js";
import { FLOW_FIXTURE_FILE } from "../api/flows.js";
import { DESKTOP_FIXTURE_FILE } from "../validate/desktop-fixture.js";
import { MAILBOX_FIXTURE_FILE } from "./mailbox.js";

export type { AssessedCase } from "./assess.js";

/** Written by cairn, not by the model. */
const OWN_FILES = new Set([UI_CHECKS_FILE, LAYOUT_CHECKS_FILE, FLOW_FIXTURE_FILE, MAILBOX_FIXTURE_FILE, DESKTOP_FIXTURE_FILE]);

/** #390: `assess.json` of the kept suite, and one progress line when it has something to say. */
export async function writeAssessment(
  runDir: string,
  suite: GeneratedSuite,
  cases: readonly AssessedCase[],
  onProgress: (line: string) => void,
  droppedByRepair?: AssessReport["droppedByRepair"],
): Promise<AssessReport> {
  const report: AssessReport = {
    ...assessSuite({ files: suite.files.filter((f) => !OWN_FILES.has(f.path)) }, cases, scan),
    ...(droppedByRepair?.length ? { droppedByRepair } : {}),
  };
  await writeFile(join(runDir, "assess.json"), JSON.stringify(report, null, 2), "utf8");
  const n = (level: string): number => report.findings.filter((f) => f.level === level).length;
  const unchecked = report.criteria.filter((c) => c.assertions === 0 && !c.viaHelper).length;
  if (report.findings.length || unchecked) {
    onProgress(`assess — ${n("error")} error(s), ${n("warning")} warning(s) in the spec; ${unchecked} of ${report.criteria.length} case(s) with no assertion found → assess.json`);
  }
  return report;
}
