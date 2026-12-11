// End-to-end against a real local devnet (Yaci DevKit): the protocol is
// deployed, a borrower opens a facility, a lender verifies and funds it, the
// borrower pays a supplier and an instalment from the covenant wallet, misses
// the next one, and anyone forecloses. Gated like the scaffold's test: it
// runs only when a devnet is up (INDEXER_URL) and the blueprint is built, so
// `just test` stays green without one. The devnet component's `just test`
// starts a throwaway devnet and runs this.

import { existsSync } from "node:fs";
import { config as loadDotenv } from "dotenv";
import { withdrawalScriptAddress } from "@contracts-library/meshjs";
import { type BuiltTx, certificate, deserializeAddress, MeshWallet, type PlutusScript, TxBuilder, YaciProvider } from "@meshsdk/core";
import { describe, expect, it } from "vitest";
import { Bollard } from "./bollard.js";
import { dueAt } from "./codec.js";
import { getBundledCode, hasBundledBlueprint } from "./contract.js";
import { facilityScripts } from "./scripts.js";
import { resolveNetwork, topupOnDevnet, waitForTx, waitUntil } from "./node.js";
import { chainTime, launchProtocol, launchWalletConfig, protocolRefFor } from "./settings.js";

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}
const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "" && hasBundledBlueprint();
const requireDevnet = (process.env.CARDANO_INIT_REQUIRE_DEVNET ?? "").trim() !== "";

if (requireDevnet && indexerUrl !== "" && !hasBundledBlueprint()) {
  describe("Bollard on a Yaci devnet", () => {
    it("must run under CARDANO_INIT_REQUIRE_DEVNET (devnet is live)", () => {
      throw new Error("Devnet is live but no bundled blueprint: build the on-chain component first.");
    });
  });
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Every step logs its start and end with the elapsed time and has its own
// timeout, so a stall on the devnet says where it happened.
const started = Date.now();
const log = (msg: string) => console.log(`[devnet +${Math.round((Date.now() - started) / 1000)}s] ${msg}`);
async function step<T>(name: string, run: () => Promise<T>, timeoutMs = 240_000): Promise<T> {
  log(`${name} ...`);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      run(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${name}: no result after ${timeoutMs / 1000} s`)), timeoutMs);
      }),
    ]);
    log(`${name}: done`);
    return result;
  } finally {
    clearTimeout(timer);
  }
}

async function poll<T>(fn: () => Promise<T>, ok: (v: T) => boolean, tries = 60): Promise<T> {
  let last!: T;
  for (let i = 0; i < tries; i++) {
    last = await fn();
    if (ok(last)) return last;
    await wait(1000);
  }
  throw new Error("timed out waiting for the devnet");
}

(canRun ? describe : describe.skip)("Bollard on a Yaci devnet", () => {
  it("runs a facility from opening to foreclosure", async () => {
    const provider = new YaciProvider(indexerUrl, adminUrl);

    const newParty = async () => {
      const brewed = MeshWallet.brew();
      const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
      const wallet = new MeshWallet({
        networkId: 0,
        fetcher: provider,
        submitter: provider,
        key: { type: "mnemonic", words },
      });
      await wallet.init();
      const address = await wallet.getChangeAddress();
      // Yaci tops up in ADA: a small UTxO for collateral, larger ones to spend.
      await topupOnDevnet(provider, address, "10");
      await topupOnDevnet(provider, address, "5000");
      await topupOnDevnet(provider, address, "5000");
      await poll(() => provider.fetchAddressUTxOs(address), (u) => u.length >= 3);
      return { wallet, address, keyHash: deserializeAddress(address).pubKeyHash };
    };
    const [operator, borrower, lender, payee] = await step("fund four wallets from the faucet", async () => [
      await newParty(),
      await newParty(),
      await newParty(),
      await newParty(),
    ]);
    const network = await step("read the devnet's slot timing", () =>
      resolveNetwork({ network: "preview", provider: { kind: "yaci", url: indexerUrl, adminUrl } }, provider),
    );
    if (typeof network === "object") {
      log(`slot clock ${JSON.stringify(network.slotConfig)}`);
    }
    log(`chain time ${new Date(await chainTime(provider)).toISOString()}, local time ${new Date().toISOString()}`);
    const send = (label: string, build: () => Promise<BuiltTx>) =>
      step(label, async () => {
        const built = await build();
        await built.sign();
        await built.submit();
        log(`${label}: submitted ${built.txHash}`);
        await waitForTx(provider, built.txHash);
        return built.txHash;
      });

    // Operator: protocol settings (0.5% fee, 1 s minimum grace) and the
    // facility script published as a reference script.
    const launch = await launchProtocol({
      provider,
      wallet: operator.wallet,
      network,
      params: { paused: false, feeBps: 50, treasury: operator.address, minGraceMs: 1_000 },
    });
    await send("launch the protocol settings", async () => launch.built);
    const protocol = protocolRefFor(launch.deployment, 0);
    const publisher = new Bollard({ provider, network, wallet: operator.wallet, protocol });
    const published = await publisher.publishFacilityScript();
    await send("publish the facility script", async () => published.built);
    const client = (wallet: MeshWallet) =>
      new Bollard({ provider, network, wallet, protocol, facilityRef: published.ref });
    const b = client(borrower.wallet);
    const l = client(lender.wallet);
    const anyone = client(operator.wallet);

    // The lender holds a test stablecoin.
    const minted = await l.mintTestToken(Buffer.from("tUSD").toString("hex"), 1_000_000n);
    await send("mint tUSD", async () => minted.built);

    // Borrower: wallet config, then prepare + open.
    const cfg = await launchWalletConfig({ provider, wallet: borrower.wallet, network });
    await send("launch the borrower's wallet config", async () => cfg.built);
    const prepared = await b.prepare();
    const account = async (script: PlutusScript) => {
      const at = (path: string) => provider.get(path).catch((e: unknown) => String(e));
      const address = withdrawalScriptAddress(script, 0);
      return JSON.stringify([await at(`accounts/${address}`), await at(`accounts/${address}/registrations`)]).slice(0, 500);
    };
    const s = facilityScripts(getBundledCode(), b.facilityHash, prepared.seed, cfg.ref.policyId, 0);
    log(`admin account before Prepare: ${await account(s.admin)}`);
    expect(prepared.built).toBeDefined();
    await send("prepare the facility", async () => prepared.built!);
    log(`admin account after Prepare: ${await account(s.admin)}`);
    // A griefer registers the facility's covenant first, with a legacy
    // certificate that needs no witness. Open still goes through: it
    // unregisters the covenant and registers it again (and the borrower gets
    // the griefer's deposit).
    const covenant = s.covenantHash;
    await send("register the covenant first (griefer)", () =>
      new TxBuilder({ network, provider }).build(
        [certificate.legacyStakeRegistration({ stake: { type: "SCRIPT", value: covenant } })],
        { payer: operator.wallet },
      ),
    );
    log(`covenant account after the griefer: ${await account(s.covenant)}`);
    const opened = await b.open({
      seed: prepared.seed,
      walletConfig: cfg.ref.policyId,
      terms: {
        loanPolicy: minted.policyId,
        loanName: Buffer.from("tUSD").toString("hex"),
        principal: 1_000n,
        installment: 360n,
        installments: 3n,
        intervalMs: 30_000n,
        graceMs: 5_000n,
        payees: [{ kind: "key", hash: payee.keyHash }],
      },
    });
    await send("open the facility", async () => opened.built);
    let f = await b.getFacility(opened.id);

    // Lender: verify, then fund (a short validity window starts the clock soon).
    expect((await l.verify(f)).filter((c) => !c.ok)).toEqual([]);
    await send("fund", async () => l.fund(f, (await chainTime(provider)) + 40_000));
    f = await l.getFacility(f.id);
    expect(f.datum.status).toBe("active");
    expect(await l.walletBalance(f)).toBe(995n);

    // Borrower pays a supplier, cannot pay itself, and repays from the wallet.
    await send("pay the supplier", () => b.spend(f, [{ address: payee.address, amount: 200n }]));
    await expect(b.spend(f, [{ address: borrower.address, amount: 10n }])).rejects.toThrow();
    await send("repay from the wallet", () => b.repay(f, "wallet"));
    f = await l.getFacility(f.id);
    expect(f.datum.paid).toBe(1n);

    // The second instalment is missed: anyone marks the default and forecloses.
    const deadline = Number(dueAt(f.datum, 2n) + f.datum.graceMs) + 2_000;
    log(`instalment 2 plus grace ends ${new Date(deadline).toISOString()}`);
    await step("wait for instalment 2 and its grace to pass", () => waitUntil(provider, deadline, 300_000), 320_000);
    await send("mark the default", () => anyone.markDefault(f));
    f = await l.getFacility(f.id);
    expect(f.datum.status).toBe("defaulted");
    await send("foreclose", () => anyone.foreclose(f));
    f = await l.getFacility(f.id);
    expect(f.datum.walletClosed).toBe(true);

    // The lender takes what was recovered and ends the facility.
    await send("finish", () => l.finish(f));
    await expect(l.getFacility(f.id)).rejects.toThrow(/not found/);
  }, 1_500_000);
});
