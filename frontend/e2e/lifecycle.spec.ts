// The app, end to end in Chromium against a local devnet, with each party's
// keys in a CIP-30 wallet: a borrower opens a facility, a lender funds it, the
// borrower pays a supplier, is refused when paying anyone else, and repays.
// Needs a devnet with Bollard deployed (devnet/scripts/devnet-test.sh runs it
// after rehearsing `just deploy` there).

import { existsSync } from "node:fs";
import { type Browser, expect, type Page, test } from "@playwright/test";
import { topupOnDevnet, YaciProvider } from "bollard-off-chain/node";
import { installWallet, newTestWallet, TEST_WALLET_NAME, type TestWallet } from "./cip30";

const INDEXER_URL = process.env.INDEXER_URL ?? "http://localhost:8080/api/v1/";
const ADMIN_URL = process.env.YACI_ADMIN_URL ?? "http://localhost:10000";
const provider = new YaciProvider(INDEXER_URL, ADMIN_URL);

test.beforeAll(() => {
  if (!existsSync(new URL("../../deployments/devnet.json", import.meta.url))) {
    throw new Error("No deployments/devnet.json: deploy Bollard to the devnet first (BOLLARD_REHEARSE_DEPLOY=1)");
  }
});

test("open, fund, pay a supplier, refuse a stranger, repay: all through a browser wallet", async ({ browser }) => {
  test.setTimeout(20 * 60_000);
  const borrower = await newTestWallet(provider);
  const lender = await newTestWallet(provider);
  const supplier = await newTestWallet(provider);
  // One UTxO each, as a fresh faucet-funded wallet has: opening then also
  // sets a seed aside first.
  expect(await topupOnDevnet(provider, borrower.address, "300")).toBe(true);
  expect(await topupOnDevnet(provider, lender.address, "500")).toBe(true);

  // Borrower: connect, create the wallet config, open a facility.
  const b = await appFor(browser, borrower);
  await b.getByRole("navigation", { name: "Sections" }).getByRole("button", { name: "Open a facility" }).click();
  await b.getByRole("button", { name: "Create your wallet config" }).click();
  await confirmed(b, "Create your wallet config");

  await b.getByLabel("ADA", { exact: true }).check();
  await b.getByLabel("Principal").fill("123");
  await b.getByLabel("Each instalment").fill("42");
  await b.getByLabel("Instalments", { exact: true }).fill("3");
  await b.getByLabel("Every").fill("30");
  await b.getByLabel("Interval unit").selectOption("minutes");
  await b.getByLabel("Grace after each due date").fill("10");
  await b.getByLabel("Grace unit").selectOption("minutes");
  await b.getByLabel("Who the wallet may pay (addresses, one per line)").fill(supplier.address);
  await b.getByRole("button", { name: "Open the facility", exact: true }).click();
  await confirmed(b, "Open the facility");
  await expect(b.getByRole("heading", { name: "123 ADA" })).toBeVisible({ timeout: 90_000 });
  const id = ((await b.locator(".ids").innerText()).match(/[0-9a-f]{56,}/) ?? [""])[0];
  expect(id, "the facility id is shown").not.toBe("");
  // Config, prepare and open, plus setting a seed aside when the wallet had no UTxO to spare.
  expect(borrower.signed.length).toBeGreaterThanOrEqual(3);

  // Lender: find it, see every check pass, fund it.
  const l = await appFor(browser, lender);
  await l.getByRole("navigation", { name: "Sections" }).getByRole("button", { name: "Facilities" }).click();
  await l.locator("button.row", { hasText: "Seeking a lender" }).filter({ hasText: /^123\s*ADA/ }).first().click();
  await expect(l.getByText(`Facility ${id}`)).toBeVisible();
  const fund = l.getByRole("button", { name: "Fund 123 ADA" });
  await expect(fund).toBeEnabled({ timeout: 120_000 });
  await expect(l.locator(".checks .fail")).toHaveCount(0);
  await fund.click();
  await confirmed(l, "Fund");

  // Borrower: pay the supplier from the covenant wallet.
  await b.reload();
  await connect(b);
  await b.getByRole("navigation", { name: "Sections" }).getByRole("button", { name: "Facilities" }).click();
  await b.locator("button.row", { hasText: id.slice(0, 4) }).filter({ hasText: "Repaying" }).first().click({ timeout: 90_000 });
  await b.getByLabel("Payee address").fill(supplier.address);
  await b.getByLabel("Amount (ADA)").fill("10");
  await b.getByRole("button", { name: "Pay supplier" }).click();
  await confirmed(b, "Pay supplier");
  expect(await lovelaceAt(supplier.address)).toBe(10_000_000n);

  // Paying anyone else is refused, and the app says so.
  await b.getByLabel("Payee address").fill(lender.address);
  await b.getByLabel("Amount (ADA)").fill("5");
  await b.getByRole("button", { name: "Pay supplier" }).click();
  await expect(b.getByRole("status")).toContainText("Pay supplier failed:", { timeout: 120_000 });
  expect(await lovelaceAt(supplier.address)).toBe(10_000_000n);

  // Repay the first instalment from the wallet.
  const repay = b.getByRole("button", { name: "Repay 42 ADA from the wallet" });
  await expect(repay).toBeEnabled({ timeout: 60_000 });
  await repay.click();
  await confirmed(b, "Repay");
  await expect(b.locator("button.row", { hasText: id.slice(0, 4) })).toContainText("1 of 3 paid", { timeout: 90_000 });
});

/** A page of the app with `w` installed as its browser wallet, connected. */
async function appFor(browser: Browser, w: TestWallet): Promise<Page> {
  const context = await browser.newContext({ baseURL: test.info().project.use.baseURL });
  await installWallet(context, w);
  const page = await context.newPage();
  page.on("pageerror", (e) => console.log(`[page error] ${e.message}`));
  // A script error on load fails the test at once rather than at its timeout.
  const crashed = new Promise<never>((_, reject) =>
    page.on("pageerror", (e) => reject(new Error(`The app threw: ${e.message}`))),
  );
  crashed.catch(() => {});
  await Promise.race([page.goto("/").then(() => page.getByRole("link", { name: "Bollard home" }).waitFor()), crashed]);
  await connect(page);
  return page;
}

async function connect(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Connect wallet" }).click();
  await page.getByRole("menuitem", { name: TEST_WALLET_NAME }).click();
  await expect(page.locator(".me")).toBeVisible({ timeout: 30_000 });
}

/** Wait for the status line to confirm `label`, failing fast on an error. */
async function confirmed(page: Page, label: string): Promise<void> {
  const status = page.getByRole("status");
  const deadline = Date.now() + 240_000;
  for (;;) {
    const text = await status.innerText();
    if (text.includes(`${label}: confirmed`)) return;
    if (text.includes("failed:")) throw new Error(`${label}: ${text}`);
    if (Date.now() > deadline) throw new Error(`${label} was not confirmed; the status line reads "${text}"`);
    await page.waitForTimeout(1_000);
  }
}

async function lovelaceAt(address: string): Promise<bigint> {
  const utxos = await provider.fetchAddressUTxOs(address);
  return utxos
    .flatMap((u) => u.output.amount)
    .filter((a) => a.unit === "lovelace")
    .reduce((n, a) => n + BigInt(a.quantity), 0n);
}
