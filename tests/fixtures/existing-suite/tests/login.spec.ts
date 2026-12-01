import { test, expect } from "@playwright/test";

test.describe("login", () => {
  test("signs in", async ({ page }) => {
    await test.step("open the page", async () => {
      await page.goto("/");
    });
    await test.step("submit the form", async () => {
      await page.getByLabel("Email").fill("user@example.com");
      await page.getByRole("button", { name: "Sign in" }).click();
    });
    await expect(page.getByText("Welcome")).toBeVisible();
  });
});
