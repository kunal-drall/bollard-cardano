// Unit tests only: the browser tests in e2e/ run under Playwright.
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: { include: ["src/**/*.test.ts", "test/**/*.test.js"] },
});
