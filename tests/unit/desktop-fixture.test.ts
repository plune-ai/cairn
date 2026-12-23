import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect } from "vitest";
import { writeAssessment } from "../../src/codegen/assess-file.js";
import { MAILBOX_FIXTURE, MAILBOX_FIXTURE_FILE } from "../../src/codegen/mailbox.js";
import { DESKTOP_FIXTURE, DESKTOP_FIXTURE_FILE, withDesktopFixture } from "../../src/validate/desktop-fixture.js";

const rewritten = (content: string, path = "a.spec.ts"): string => withDesktopFixture({ files: [{ path, content }] }).files[0]!.content;

describe("#405 withDesktopFixture", () => {
  it.each([
    ["test and expect", "import { test, expect } from '@playwright/test';\ntest('a');", "import { test, expect } from './desktop.fixture';\ntest('a');"],
    ["double quotes, no semicolon, several lines", 'import {\n  test, // the runner\n  expect,\n} from "playwright/test"\n', "import { test, expect } from './desktop.fixture';\n"],
    [
      "types and other names stay",
      "import { test, expect, type Page, devices } from '@playwright/test';",
      "import { test, expect } from './desktop.fixture';\nimport { type Page, devices } from '@playwright/test';",
    ],
    ["another name", "import { test as base, expect } from '@playwright/test';", "import { test as base, expect } from './desktop.fixture';"],
    ["the default export, which is test", "import it, { expect } from '@playwright/test';", "import { test as it, expect } from './desktop.fixture';"],
    ["a re-export", "export { test, expect } from '@playwright/test';", "export { test, expect } from './desktop.fixture';"],
    ["a type import", "import type { Page } from '@playwright/test';", "import type { Page } from '@playwright/test';"],
    ["nothing to move", "import { devices } from '@playwright/test';", "import { devices } from '@playwright/test';"],
    ["another module", "import { test } from './helpers';", "import { test } from './helpers';"],
    ["a comment", "// import { test } from '@playwright/test';", "// import { test } from '@playwright/test';"],
  ])("Codegen · withDesktopFixture · %s", (_, from, to) => {
    expect(rewritten(from)).toBe(to);
    expect(rewritten(to)).toBe(to); // a repaired suite goes through it again
  });

  it("Codegen · withDesktopFixture · a nested spec gets the path up to the fixture, whatever path the model wrote", () => {
    for (const from of ["@playwright/test", "./desktop.fixture", "../desktop.fixture.ts"]) {
      expect(rewritten(`import { test } from '${from}';`, "notes/edit/a.spec.ts")).toBe("import { test } from '../../desktop.fixture';");
    }
  });

  it("Codegen · withDesktopFixture · cairn's own fixture extends the app's test, and a desktop fixture the model wrote is replaced", () => {
    const { files } = withDesktopFixture({
      files: [
        { path: MAILBOX_FIXTURE_FILE, content: MAILBOX_FIXTURE },
        { path: `./${DESKTOP_FIXTURE_FILE}`, content: "made up" },
      ],
    });
    expect(files.map((f) => f.path)).toEqual([MAILBOX_FIXTURE_FILE, DESKTOP_FIXTURE_FILE]);
    expect(files[0]!.content).toContain("import { test as base, expect } from './desktop.fixture';");
    expect(files[1]!.content).toBe(DESKTOP_FIXTURE);
  });

  it("Codegen · writeAssessment · the desktop fixture is cairn's own file, so it is not assessed", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cairn-assess-"));
    const falseGreen = "import { test, expect } from '@playwright/test';\ntest('t', async ({ page }) => { expect(page.getByText('a')).toBeVisible(); });";
    const findings = async (path: string): Promise<number> =>
      (await writeAssessment(dir, { files: [{ path, content: falseGreen }] }, [], () => undefined)).findings.length;
    try {
      expect(await findings("a.spec.ts")).toBeGreaterThan(0);
      expect(await findings(DESKTOP_FIXTURE_FILE)).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
