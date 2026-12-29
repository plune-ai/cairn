import { QA_TESTCASE_FROM_UI } from "./qa-testcase-from-ui.js";
import { QA_MANUAL_TEST_DESIGNER } from "./qa-manual-test-designer.js";
import { QA_CASE_CRITIQUE } from "./qa-case-critique.js";
import { QA_JOURNEY_FROM_FLOW } from "./qa-journey-from-flow.js";
import { QA_SETUP_PLANNER } from "./qa-setup-planner.js";
import { QA_GAP_CASES } from "./qa-gap-cases.js";
import { QA_PLAYWRIGHT_TS_WRITER } from "./qa-playwright-ts-writer.js";
import { IDENTIFY_ELEMENTS } from "./identify-elements.js";
import { JUDGE_TEST_CASES } from "./judge-test-cases.js";
import { JUDGE_TEST_CASES_RUN } from "./judge-test-cases-run.js";
import { JUDGE_CHECKLIST_COVERAGE } from "./judge-checklist-coverage.js";
import { PILOT_REVIEW } from "./pilot-review.js";
import { NAME_OVERLAYS } from "./name-overlays.js";
import { DESCRIBE_SCREEN } from "./describe-screen.js";
import { QA_DATA_CHANGES_DESIGN, QA_DATA_CHANGES_CODEGEN } from "./qa-data-changes.js";
import { QA_BETWEEN_CRITERIA } from "./qa-between-criteria.js";
import { QA_API_FLOWS_DESIGN, QA_API_FLOWS_CODEGEN } from "./qa-api-flows.js";

/** Local prompts (fallback, ADR-0004). Names match the Langfuse prompt names. */
export const LOCAL_PROMPTS: Record<string, string> = {
  "qa-testcase-from-ui": QA_TESTCASE_FROM_UI,
  "qa-manual-test-designer": QA_MANUAL_TEST_DESIGNER,
  "qa-case-critique": QA_CASE_CRITIQUE,
  "qa-journey-from-flow": QA_JOURNEY_FROM_FLOW,
  "qa-setup-planner": QA_SETUP_PLANNER,
  "qa-gap-cases": QA_GAP_CASES,
  "qa-playwright-ts-writer": QA_PLAYWRIGHT_TS_WRITER,
  "identify-elements": IDENTIFY_ELEMENTS,
  "judge-test-cases": JUDGE_TEST_CASES,
  "judge-test-cases-run": JUDGE_TEST_CASES_RUN,
  "judge-checklist-coverage": JUDGE_CHECKLIST_COVERAGE,
  "pilot-review": PILOT_REVIEW,
  "name-overlays": NAME_OVERLAYS,
  "describe-screen": DESCRIBE_SCREEN,
  "qa-data-changes-design": QA_DATA_CHANGES_DESIGN,
  "qa-data-changes-codegen": QA_DATA_CHANGES_CODEGEN,
  "qa-between-criteria": QA_BETWEEN_CRITERIA,
  "qa-api-flows-design": QA_API_FLOWS_DESIGN,
  "qa-api-flows-codegen": QA_API_FLOWS_CODEGEN,
};
