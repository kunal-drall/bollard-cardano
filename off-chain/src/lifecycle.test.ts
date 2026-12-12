// Every Bollard transaction, built by the real client and checked by the real
// validators (Mesh's local evaluator runs each script before the in-memory
// chain accepts the transaction). No devnet needed: this runs in `just test`
// everywhere. The devnet test (bollard.integration.test.ts) repeats the main
// path against a real node.

import { walletDepositParts, withdrawalScriptAddress } from "@contracts-library/meshjs";
import { type Asset, DEFAULT_PROTOCOL_PARAMETERS, deserializeAddress, MeshWallet, referenceInput, TxBuilder } from "@meshsdk/core";
import { beforeAll, describe, expect, it } from "vitest";
import { Bollard, type Facility, type FacilityTerms } from "./bollard.js";
import { dueAt } from "./codec.js";
import { getBundledCode, hasBundledBlueprint } from "./contract.js";
import { facilityScripts } from "./scripts.js";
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
  await emu.send(prepared.built!);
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
    // By default the wallet is staked with the borrower's own stake key, so
    // its ADA earns rewards for the borrower without leaving the wallet.
    const borrowerStake = deserializeAddress(borrower.address).stakeCredentialHash;
    expect(borrowerStake).toMatch(/^[0-9a-f]{56}$/);
    expect(f.datum.walletStake).toBe(borrowerStake);
    const walletAt = deserializeAddress((await lender.bollard.walletUtxo(f)).output.address);
    expect(walletAt.scriptHash).toBe(f.datum.wallet);
    expect(walletAt.stakeCredentialHash).toBe(borrowerStake);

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
    // The wallet keeps its address, stake key included, through every spend.
    expect((await lender.bollard.walletUtxo(f)).output.address).toBe(f.scripts.walletAddress);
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

    // Anyone may deposit into the wallet, but the covenant is its depositor:
    // only ADA and the loan asset may enter. Junk tokens would otherwise make
    // the wallet's own spend check outgrow the execution budget (about 100
    // tokens) and freeze it, or price foreclosure out of the limits.
    const junk = Array.from({ length: 100 }, (_, i) => ({
      unit: "70".repeat(28) + i.toString(16).padStart(2, "0"),
      quantity: "1",
    }));
    emu.fund(stranger.address, [ada(80), usd(7), ...junk]);
    const deposit = async (assets: Asset[]) =>
      new TxBuilder({ network: emu.network, provider: emu }).build(
        [
          walletDepositParts({
            script: f.scripts.wallet,
            walletUtxo: await stranger.bollard.walletUtxo(f),
            datum: f.scripts.walletDatum,
            deposit: assets,
            depositorScripts: [f.scripts.covenant],
          }),
          // The covenant reads the facility's terms.
          referenceInput({ utxo: f.utxo }),
        ],
        { payer: stranger.wallet },
      );
    await expect(deposit([ada(40), ...junk])).rejects.toThrow(/withdrawal: script evaluation failed/);
    await expect(deposit([ada(40), junk[0]!])).rejects.toThrow(/withdrawal: script evaluation failed/);
    await emu.send(await deposit([ada(40), usd(7)]));
    expect(await lender.bollard.walletBalance(f)).toBe(442n);
    // So can a balance pushed into the scripts' reward accounts (a stake
    // pool's deposit refund lands wherever its owner says): the accounts can
    // only be unregistered empty, so foreclosure withdraws it.
    emu.rewards.set(withdrawalScriptAddress(f.scripts.covenant, 0), 500_000_000n);
    emu.rewards.set(withdrawalScriptAddress(f.scripts.admin, 0), 500_000_000n);

    // Anyone can foreclose: the lender's share goes to the facility, the
    // rest (the wallet's ADA) back to the borrower. It fits with the wallet's
    // scripts inline; a forecloser may also publish them as reference scripts
    // first (the ADA stays theirs) to keep the transaction small.
    const inline = await stranger.bollard.foreclose(f);
    expect(inline.tx.length / 2).toBeLessThanOrEqual(DEFAULT_PROTOCOL_PARAMETERS.maxTxSize);
    const scripts = await stranger.bollard.publishWalletScripts(f);
    await emu.send(scripts.built);
    const foreclosure = await stranger.bollard.foreclose(f, scripts.refs);
    expect(foreclosure.tx.length).toBeLessThan(inline.tx.length);
    expect(foreclosure.exUnits.mem).toBeLessThanOrEqual(BigInt(DEFAULT_PROTOCOL_PARAMETERS.maxTxExMem));
    expect(foreclosure.exUnits.steps).toBeLessThanOrEqual(BigInt(DEFAULT_PROTOCOL_PARAMETERS.maxTxExSteps));
    const hash = await emu.send(foreclosure);
    emu.rewards.clear();
    // The refund goes to the borrower's key, with no stake credential (one
    // the borrower named could be anyone's).
    const refund = emu.all().find(
      (u) => u.input.txHash === hash && deserializeAddress(u.output.address).pubKeyHash === borrower.keyHash,
    );
    expect(deserializeAddress(refund!.output.address).stakeCredentialHash).toBe("");
    expect(BigInt(refund!.output.amount.find((a) => a.unit === "lovelace")!.quantity)).toBeGreaterThan(40_000_000n);
    f = await reload(f);
    expect(f.datum.walletClosed).toBe(true);
    // All 442 left in the wallet goes to the lender, who is owed 720.
    expect(await balance(lender.bollard.facilityAddress)).toBeGreaterThanOrEqual(360n + 442n);

    const before = await balance(lender.address);
    await emu.send(await lender.bollard.finish(f));
    expect(await balance(lender.address)).toBe(before + 360n + 442n);
    expect((await lender.bollard.listFacilities()).some((x) => x.id === f.id)).toBe(false);
  }, 300_000);

  it("repays in full, releases the wallet, and the lender collects", async () => {
    let f = await openFacility(terms({ installments: 2n, installment: 520n }));
    await emu.send(await lender.bollard.fund(f));
    f = await reload(f);

    // A balance pushed into the covenant's reward account is withdrawn with
    // the next payment instead of blocking every payment.
    emu.rewards.set(withdrawalScriptAddress(f.scripts.covenant, 0), 500_000_000n);
    await emu.send(await borrower.bollard.spend(f, [{ address: payee.address, amount: 10n }]));
    emu.rewards.clear();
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
    expect(await balance(borrower.address)).toBe(borrowerBefore + 985n);
    f = await reload(f);
    await expect(emu.send(await stranger.bollard.finish(f))).rejects.toThrow(/signature|sign/i);
    await emu.send(await lender.bollard.finish(f));
  }, 300_000);

  it("lets a borrower behind on an ADA loan catch up from the wallet", async () => {
    let f = await openFacility(
      terms({
        loanPolicy: "",
        loanName: "",
        principal: 100_000_000n,
        installment: 40_000_000n,
        // Grace longer than an interval: two instalments can fall due
        // before the first one defaults.
        graceMs: 150_000n,
      }),
    );
    await emu.send(await lender.bollard.fund(f));
    f = await reload(f);

    // A balance pushed into the covenant's reward account is withdrawn with
    // the payment and goes to the payer's change (the wallet cannot grow on
    // a spend).
    emu.rewards.set(withdrawalScriptAddress(f.scripts.covenant, 0), 500_000_000n);
    const before = await balance(borrower.address, "lovelace");
    await emu.send(await borrower.bollard.spend(f, [{ address: payee.address, amount: 5_000_000n }]));
    emu.rewards.clear();
    expect(await balance(borrower.address, "lovelace")).toBeGreaterThan(before + 499_000_000n);
    f = await reload(f);

    // Two instalments due: nothing but repayment may leave the wallet...
    emu.advance(Number(dueAt(f.datum, 2n)) - emu.now + 1_000);
    await expect(
      borrower.bollard.spend(f, [{ address: payee.address, amount: 1_000_000n }]),
    ).rejects.toThrow(/instalment is due/);
    // ...and the wallet can repay both, one per transaction.
    await emu.send(await borrower.bollard.repay(f, "wallet"));
    f = await reload(f);
    await emu.send(await borrower.bollard.repay(f, "wallet"));
    f = await reload(f);
    expect(f.datum.paid).toBe(2n);
    expect(f.datum.status).toBe("active");
  }, 300_000);

  it("opens even when someone registered the covenant first", async () => {
    // A registration certificate of the old kind needs no witness, so anyone
    // who sees an Open transaction can register its covenant first and make
    // it fail. The retry unregisters and registers it again in one go.
    const certs = (b: { redeemers: readonly { tag: string }[] }) => b.redeemers.filter((r) => /cert/i.test(r.tag)).length;
    const prepared = await borrower.bollard.prepare();
    await emu.send(prepared.built!);
    const input = { seed: prepared.seed, walletConfig, terms: terms() };
    expect(certs((await borrower.bollard.open(input)).built)).toBe(1);
    const s = facilityScripts(getBundledCode(), borrower.bollard.facilityHash, prepared.seed, walletConfig, 0);
    emu.registered.add(withdrawalScriptAddress(s.covenant, 0));
    const opened = await borrower.bollard.open(input);
    expect(certs(opened.built)).toBe(2);
    await emu.send(opened.built);
    emu.registered.clear();
    expect((await borrower.bollard.getFacility(opened.id)).datum.status).toBe("open");
    // At Prepare, a wallet admin registered first is simply used.
    const seed = (await borrower.bollard.prepare()).seed;
    const admin = facilityScripts(getBundledCode(), borrower.bollard.facilityHash, seed, walletConfig, 0).admin;
    emu.registered.add(withdrawalScriptAddress(admin, 0));
    expect((await borrower.bollard.prepare(seed)).built).toBeUndefined();
    emu.registered.clear();
  }, 300_000);

  it("stakes the wallet with the key the borrower picks, or not at all", async () => {
    const prepared = await borrower.bollard.prepare();
    await emu.send(prepared.built!);
    const open = (walletStake: string | null) =>
      borrower.bollard.open({ seed: prepared.seed, walletConfig, terms: terms(), walletStake });
    await expect(open("b5")).rejects.toThrow(/stake key must be a 28-byte key hash/);

    // Unstaked: an enterprise wallet address, found and funded as usual.
    const unstaked = await open(null);
    await emu.send(unstaked.built);
    let f = await lender.bollard.getFacility(unstaked.id);
    expect(f.datum.walletStake).toBeNull();
    expect(deserializeAddress(f.scripts.walletAddress).stakeCredentialHash).toBeFalsy();
    expect((await lender.bollard.verify(f)).filter((c) => !c.ok)).toEqual([]);
    await emu.send(await lender.bollard.fund(f));
    f = await reload(f);
    expect(await lender.bollard.walletBalance(f)).toBe(995n);

    // Another key the borrower names (the rewards are its to give away).
    const other = deserializeAddress(stranger.address).stakeCredentialHash;
    const next = await borrower.bollard.prepare();
    await emu.send(next.built!);
    const staked = await borrower.bollard.open({ seed: next.seed, walletConfig, terms: terms(), walletStake: other });
    await emu.send(staked.built);
    const g = await lender.bollard.getFacility(staked.id);
    expect(g.datum.walletStake).toBe(other);
    expect(deserializeAddress((await lender.bollard.walletUtxo(g)).output.address).stakeCredentialHash).toBe(other);
  }, 300_000);

  it("sets a seed aside first for a wallet with a single UTxO", async () => {
    // A fresh wallet often holds one UTxO; the seed must stay unspent from
    // Prepare until Open, so the wallet first sends 5 ADA to itself.
    const fresh = await party([[ada(100), usd(10)]]);
    const client = new Bollard({
      provider: emu,
      network: emu.network,
      wallet: fresh.wallet,
      protocol: borrower.bollard.protocol,
      facilityRef: borrower.bollard.facilityRef,
    });
    const cfg = await launchWalletConfig({ provider: emu, wallet: fresh.wallet, network: emu.network });
    await emu.send(cfg.built);
    await expect(client.prepare()).rejects.toThrow(/set one aside/);
    const aside = await client.setAsideSeed();
    expect(aside).toBeDefined();
    await emu.send(aside!);
    expect(await client.setAsideSeed()).toBeUndefined();
    const prepared = await client.prepare();
    await emu.send(prepared.built!);
    const opened = await client.open({ seed: prepared.seed, walletConfig: cfg.ref.policyId, terms: terms() });
    await emu.send(opened.built);
    expect((await client.getFacility(opened.id)).datum.status).toBe("open");
  }, 300_000);

  it("refuses terms the facility would reject, and flags self-paying payees", async () => {
    const prepared = await borrower.bollard.prepare();
    await emu.send(prepared.built!);
    const open = (over: Partial<FacilityTerms>) =>
      borrower.bollard.open({ seed: prepared.seed, walletConfig, terms: terms(over) });
    await expect(open({ installments: 1_001n })).rejects.toThrow(/between 1 and 1000/);
    await expect(open({ payees: [{ kind: "key", hash: borrower.keyHash }] })).rejects.toThrow(/own payees/);
    const many = Array.from({ length: 80 }, (_, i) => ({ kind: "key" as const, hash: i.toString(16).padStart(56, "0") }));
    await expect(open({ payees: many })).rejects.toThrow(/Too many payees/);

    // The facility allows a payee that signs for the wallet (it only knows
    // the borrower), so the lender's checks flag it and fund refuses.
    const signer = { kind: "key" as const, hash: borrower.keyHash };
    const opened = await borrower.bollard.open({
      seed: prepared.seed,
      walletConfig,
      terms: terms({ payees: [{ kind: "key", hash: payee.keyHash }] }),
    });
    await emu.send(opened.built);
    const f = await borrower.bollard.getFacility(opened.id);
    const flagged = { ...f, datum: { ...f.datum, payees: [...f.datum.payees, signer] } };
    const failed = (await lender.bollard.verify(flagged)).filter((c) => !c.ok).map((c) => c.name);
    expect(failed).toEqual(["No payee is the borrower or one of its signers"]);
    await expect(lender.bollard.fund(flagged)).rejects.toThrow(/Not funding: No payee/);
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
