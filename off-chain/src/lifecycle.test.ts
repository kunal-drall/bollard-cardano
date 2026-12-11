// Every Bollard transaction, built by the real client and checked by the real
// validators (Mesh's local evaluator runs each script before the in-memory
// chain accepts the transaction). No devnet needed: this runs in `just test`
// everywhere. The devnet test (bollard.integration.test.ts) repeats the main
// path against a real node.

import { type Asset, deserializeAddress, MeshWallet } from "@meshsdk/core";
import { beforeAll, describe, expect, it } from "vitest";
import { Bollard, type Facility, type FacilityTerms } from "./bollard.js";
import { dueAt } from "./codec.js";
import { hasBundledBlueprint } from "./contract.js";
import { launchProtocol, launchWalletConfig, ProtocolSettings, protocolRefFor } from "./settings.js";
import { Emulator } from "./testing/emulator.js";

const LOAN_POLICY = "55".repeat(28);
const LOAN_NAME = Buffer.from("tUSD").toString("hex");
const UNIT = LOAN_POLICY + LOAN_NAME;
const ada = (n: number): Asset => ({ unit: "lovelace", quantity: String(n * 1_000_000) });
const usd = (n: number): Asset => ({ unit: UNIT, quantity: String(n) });

type Party = { wallet: MeshWallet; address: string; keyHash: string; bollard: Bollard };

const emu = new Emulator();
let operator: Party;
let borrower: Party;
let lender: Party;
let stranger: Party;
let payee: Party;
let walletConfig: string;
let settings: ProtocolSettings;

async function party(fundWith: Asset[][]): Promise<Omit<Party, "bollard">> {
  const brewed = MeshWallet.brew();
  const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
  const wallet = new MeshWallet({
    networkId: 0,
    fetcher: emu,
    submitter: emu,
    key: { type: "mnemonic", words },
  });
  await wallet.init();
  const address = await wallet.getChangeAddress();
  for (const amount of fundWith) emu.fund(address, amount);
  return { wallet, address, keyHash: deserializeAddress(address).pubKeyHash };
}

const balance = async (address: string, unit = UNIT) =>
  (await emu.fetchAddressUTxOs(address))
    .flatMap((u) => u.output.amount)
    .filter((a) => a.unit === unit)
    .reduce((n, a) => n + BigInt(a.quantity), 0n);

const terms = (over: Partial<FacilityTerms> = {}): FacilityTerms => ({
  loanPolicy: LOAN_POLICY,
  loanName: LOAN_NAME,
  principal: 1_000n,
  installment: 360n,
  installments: 3n,
  intervalMs: 60_000n,
  graceMs: 10_000n,
  payees: [{ kind: "key", hash: payee.keyHash }],
  ...over,
});

async function openFacility(t = terms()): Promise<Facility> {
  const prepared = await borrower.bollard.prepare();
  await emu.send(prepared.built);
  const opened = await borrower.bollard.open({ seed: prepared.seed, walletConfig, terms: t });
  await emu.send(opened.built);
  return borrower.bollard.getFacility(opened.id);
}

const reload = (f: Facility, who: Party = lender) => who.bollard.getFacility(f.id);

(hasBundledBlueprint() ? describe : describe.skip)("Bollard lifecycle (emulated chain)", () => {
  beforeAll(async () => {
    const base = [[ada(5)], [ada(2_000)], [ada(2_000)]];
    const o = await party(base);
    const b = await party([...base, [ada(5), usd(5_000)]]);
    const l = await party([...base, [ada(5), usd(1_000_000)]]);
    const s = await party(base);
    const p = await party([[ada(5)]]);
    const launch = await launchProtocol({
      provider: emu,
      wallet: o.wallet,
      network: emu.network,
      params: { paused: false, feeBps: 50, treasury: o.address, minGraceMs: 1_000 },
    });
    await emu.send(launch.built);
    const protocol = protocolRefFor(launch.deployment, 0);
    const publisher = new Bollard({ provider: emu, network: emu.network, wallet: o.wallet, protocol });
    const published = await publisher.publishFacilityScript();
    await emu.send(published.built);
    const client = (w: MeshWallet) =>
      new Bollard({
        provider: emu,
        network: emu.network,
        wallet: w,
        protocol,
        facilityRef: published.ref,
      });
    operator = { ...o, bollard: client(o.wallet) };
    borrower = { ...b, bollard: client(b.wallet) };
    lender = { ...l, bollard: client(l.wallet) };
    stranger = { ...s, bollard: client(s.wallet) };
    payee = { ...p, bollard: client(p.wallet) };
    settings = new ProtocolSettings({
      provider: emu,
      wallet: o.wallet,
      network: emu.network,
      deployment: launch.deployment,
    });
    const cfg = await launchWalletConfig({ provider: emu, wallet: b.wallet, network: emu.network });
    await emu.send(cfg.built);
    walletConfig = cfg.ref.policyId;
  }, 120_000);

  it("opens, funds, spends under the covenant, defaults and forecloses", async () => {
    let f = await openFacility();
    expect(f.datum.status).toBe("open");

    // The lender rebuilds the wallet from public data before funding.
    const checks = await lender.bollard.verify(f);
    expect(checks.filter((c) => !c.ok)).toEqual([]);

    await emu.send(await lender.bollard.fund(f));
    f = await reload(f);
    expect(f.datum.status).toBe("active");
    expect(f.datum.lender).toEqual({ kind: "key", hash: lender.keyHash });
    // 0.5% origination fee: 995 to the wallet, 5 to the treasury.
    expect(await lender.bollard.walletBalance(f)).toBe(995n);
    expect(await balance(operator.address)).toBe(5n);

    // Use of proceeds: an approved payee can be paid...
    await emu.send(await borrower.bollard.spend(f, [{ address: payee.address, amount: 200n }]));
    expect(await balance(payee.address)).toBe(200n);
    // ...the borrower itself or anyone else cannot.
    const covenantRejects = /withdrawal: script evaluation failed/;
    await expect(
      borrower.bollard.spend(f, [{ address: borrower.address, amount: 10n }]),
    ).rejects.toThrow(covenantRejects);
    await expect(
      borrower.bollard.spend(f, [{ address: stranger.address, amount: 10n }]),
    ).rejects.toThrow(covenantRejects);
    // Reserve: the next instalment (360) must stay in the wallet.
    await expect(
      borrower.bollard.spend(f, [{ address: payee.address, amount: 436n }]),
    ).rejects.toThrow(covenantRejects);

    // Repayment straight from the wallet (795 → 435, still above the reserve).
    await emu.send(await borrower.bollard.repay(f, "wallet"));
    f = await reload(f);
    expect(f.datum.paid).toBe(1n);
    expect(await lender.bollard.walletBalance(f)).toBe(435n);

    // Not in default before the due date plus grace...
    await expect(stranger.bollard.markDefault(f)).rejects.toThrow(/Not in default/);
    // ...and once overdue, nothing can leave the wallet until it is repaid
    // (the covenant's own test of this is in on-chain/validators/covenant_test.ak).
    emu.advance(Number(dueAt(f.datum, f.datum.paid + 1n)) - emu.now + 1_000);
    await expect(
      borrower.bollard.spend(f, [{ address: payee.address, amount: 1n }]),
    ).rejects.toThrow(/instalment is due/);
    await expect(stranger.bollard.markDefault(f)).rejects.toThrow(/Not in default/);
    emu.advance(Number(f.datum.graceMs));
    await emu.send(await stranger.bollard.markDefault(f));
    f = await reload(f);
    expect(f.datum.status).toBe("defaulted");

    // Anyone can foreclose: the lender's share goes to the facility, the
    // rest (here the wallet's ADA) back to the borrower.
    await emu.send(await stranger.bollard.foreclose(f));
    f = await reload(f);
    expect(f.datum.walletClosed).toBe(true);
    expect(await balance(lender.bollard.facilityAddress)).toBeGreaterThanOrEqual(360n + 435n);

    const before = await balance(lender.address);
    await emu.send(await lender.bollard.finish(f));
    expect(await balance(lender.address)).toBe(before + 360n + 435n);
    expect((await lender.bollard.listFacilities()).some((x) => x.id === f.id)).toBe(false);
  }, 300_000);

  it("repays in full, releases the wallet, and the lender collects", async () => {
    let f = await openFacility(terms({ installments: 2n, installment: 520n }));
    await emu.send(await lender.bollard.fund(f));
    f = await reload(f);

    await emu.send(await borrower.bollard.repay(f, "payer"));
    f = await reload(f);
    // The lender may collect what has been repaid so far.
    const before = await balance(lender.address);
    await emu.send(await lender.bollard.claim(f));
    expect(await balance(lender.address)).toBe(before + 520n);
    f = await reload(f);

    await emu.send(await borrower.bollard.repay(f, "payer"));
    f = await reload(f);
    expect(f.datum.status).toBe("repaid");

    // Repaid: the covenant no longer applies and the borrower releases the
    // wallet, keeping what is left in it.
    const borrowerBefore = await balance(borrower.address);
    await emu.send(await borrower.bollard.release(f));
    expect(await balance(borrower.address)).toBe(borrowerBefore + 995n);
    f = await reload(f);
    await expect(emu.send(await stranger.bollard.finish(f))).rejects.toThrow(/signature|sign/i);
    await emu.send(await lender.bollard.finish(f));
  }, 300_000);

  it("lets only the borrower cancel an unfunded facility", async () => {
    const f = await openFacility();
    // A stranger can build the transaction but cannot sign for the borrower.
    await expect(emu.send(await stranger.bollard.cancel(f))).rejects.toThrow(/signature|sign/i);
    await emu.send(await borrower.bollard.cancel(f));
    await expect(borrower.bollard.getFacility(f.id)).rejects.toThrow(/not found/);
  }, 300_000);

  it("refuses to fund while the protocol is paused", async () => {
    const f = await openFacility();
    const proposal = await settings.propose({ paused: true }, emu.now);
    await emu.send(proposal.built);
    emu.advance(proposal.applyAfter - emu.now + 1_000);
    await emu.send(await settings.apply(emu.now));
    await expect(lender.bollard.fund(f)).rejects.toThrow(/paused/);

    const back = await settings.propose({ paused: false }, emu.now);
    await emu.send(back.built);
    emu.advance(back.applyAfter - emu.now + 1_000);
    await emu.send(await settings.apply(emu.now));
    await emu.send(await lender.bollard.fund(f));
  }, 300_000);
});
