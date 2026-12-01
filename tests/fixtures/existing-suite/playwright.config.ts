import { defineConfig } from "@playwright/test";

// A user's own suite, as `npm init playwright` would leave it: the app's address comes from the environment.
export default defineConfig({
  testDir: "./tests",
  use: { baseURL: process.env.APP_URL },
});
