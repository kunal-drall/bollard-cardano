// The built app loads and renders without a script error. Needs no chain, so
// it runs anywhere: `npx playwright test e2e/smoke.spec.ts`. The deploy script
// runs it against the exact files it is about to upload.

import { expect, test } from "@playwright/test";

test("the built app renders without a script error", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto("/");
  await expect(page.getByRole("link", { name: "Bollard home" })).toBeVisible();
  expect(errors).toEqual([]);
});
