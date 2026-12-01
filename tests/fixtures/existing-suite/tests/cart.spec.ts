import { test, expect } from "@playwright/test";

test("shows the total", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("#total")).toHaveText("Total: 10");
});
