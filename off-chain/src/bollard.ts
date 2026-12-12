// The Bollard client: builds every facility transaction (unsigned) and reads
// facility state. Framework-agnostic: the CLI, the tests and the frontend all
// use it with their own wallet. See spec/bollard.md for the protocol.

import {
  type Asset,
  type BuiltTx,
  type Utxo,
  certificate,
  guard,
  mConStr0,
  mint,
  deserializeDatum,
  networkConfig,
  type NetworkInput,
  output,
  type PartEntry,
  type PlutusScript,
  type PlutusScriptInput,
  referenceInput,
  resolveNativeScriptHash,
  serializeData,
  slotAt,
  spend,
  timeAt,
  TxBuilder,
  type TxWallet,
  type UTxO,
  validity,
  withdrawal,
} from "@meshsdk/core";
import {
  deregisterWithdrawalScript,
  registerWithdrawalScript,
  SETTINGS_TOKEN_NAME,
  walletBurnRedeemer,
  walletCloseRedeemer,
  walletDatumToData,
  walletDepositRedeemer,
  walletMintRedeemer,
  walletSpendRedeemer,
  withdrawalScriptAddress,
} from "@contracts-library/meshjs";
import {
  type Credential,
  decodeFacilityDatum,
  dueAt,
  type FacilityDatum,
  facilityDatumToData,
  facilityId,
  FacilityMint,
  FacilitySpend,
  loanUnit,
  MAX_DATUM_BYTES,
  MAX_INSTALLMENTS,
  originationFee,
  type OutRef,
  outstanding,
  type PlutusJson,
  type ProtocolParams,
} from "./codec.js";
import {
  type BollardCode,
  type ChainProvider,
  findSettingsUtxo,
  getBundledCode,
  type SettingsRef,
} from "./contract.js";
import {
  credentialAddress,
  type FacilityScripts,
  facilityScript,
  facilityScripts,
  scriptAddress,
  scriptHash,
  stakeKeyHash,
  walletAdminScript,
} from "./scripts.js";
import {
  chainSlot,
  chainTime,
  decodeProtocolSettings,
  paymentKeyHash,
  walletConfigAddress,
} from "./settings.js";

/** Lovelace locked with the facility beacon (the validator requires at least 2 ADA; the datum needs a little more). */
export const FACILITY_LOVELACE = 3_000_000n;
/** Lovelace locked in a new smart wallet with its NFT. */
export const WALLET_LOVELACE = 2_000_000n;
/** Label the library's wallet redeemers use for the wallet output. */
const WALLET_OUTPUT = "wallet";
/** Lovelace put on outputs that carry tokens. */
export const TOKEN_OUTPUT_LOVELACE = 1_500_000n;
/** How long built transactions stay valid by default. */
export const DEFAULT_TTL_MS = 10 * 60_000;
/**
 * The same on a custom network (a devnet): the ledger refuses validity bounds
 * past its forecast horizon, which on a devnet with short epochs is only a
 * few minutes (36 hours on preprod and mainnet).
 */
export const DEVNET_TTL_MS = 2 * 60_000;
/**
 * A Fund transaction's validity window. The loan clock starts at its upper
 * bound (the validator cannot know when inside the window the transaction
 * landed, and taking the end never backdates the schedule against the
 * borrower), so the window is kept short.
 */
export const FUND_TTL_MS = 3 * 60_000;

export type Facility = {
  id: string;
  utxo: UTxO;
  datum: FacilityDatum;
  scripts: FacilityScripts;
};

/** Reference-script UTxOs of a facility's wallet and covenant scripts. */
export type WalletScriptRefs = { wallet: OutRef; covenant: OutRef };

/**
 * Whether the builder refused a transaction for exceeding the size limit. A
 * foreclosure does when the wallet was stuffed with tokens: publish the
 * wallet's scripts (`publishWalletScripts`) and foreclose with them.
 */
export function tooLarge(e: unknown): boolean {
  return /bytes, more than the \d+ allowed/.test(e instanceof Error ? e.message : String(e));
}

export type FacilityTerms = {
  /** Loan asset: `""`/`""` for ADA, else a policy id and hex asset name. */
  loanPolicy: string;
  loanName: string;
  principal: bigint;
  installment: bigint;
  installments: bigint;
  intervalMs: bigint;
  graceMs: bigint;
  /** Who the borrower may pay from the wallet while the loan is active. */
  payees: Credential[];
  /** Fix the lender (a bilateral facility); open to any lender if omitted. */
  lender?: Credential;
};

export type Payment = { address: string; amount: bigint };

export type Check = { name: string; ok: boolean; detail: string };

export type BollardInput = {
  provider: ChainProvider;
  network: NetworkInput;
  /** Signs and pays; leave out for a read-only client. */
  wallet?: TxWallet;
  /** The protocol settings instance the facility script is bound to. */
  protocol: SettingsRef;
  /**
   * Where the facility script is published as a reference script (see
   * `publishFacilityScript`). Without it the script is attached to each
   * transaction, and opening a facility exceeds the transaction size limit.
   */
  facilityRef?: OutRef;
  code?: BollardCode;
};

const sameRef = (u: { txHash: string; outputIndex: number }, r: OutRef) =>
  u.txHash === r.txHash && u.outputIndex === r.outputIndex;

function quantity(amount: Asset[], unit: string): bigint {
  return amount
    .filter((a) => a.unit === unit)
    .reduce((n, a) => n + BigInt(a.quantity), 0n);
}

/** `amount` plus `delta` of `unit` (which may be negative); drops zeros. */
function adjust(amount: Asset[], unit: string, delta: bigint): Asset[] {
  const result = amount.map((a) => ({ ...a }));
  const hit = result.find((a) => a.unit === unit);
  if (hit) hit.quantity = (BigInt(hit.quantity) + delta).toString();
  else result.push({ unit, quantity: delta.toString() });
  for (const a of result) {
    if (BigInt(a.quantity) < 0n) throw new Error(`Not enough ${a.unit}`);
  }
  return result.filter((a) => a.unit === "lovelace" || BigInt(a.quantity) !== 0n);
}

function inline(data: Parameters<typeof facilityDatumToData>[0]) {
  return { type: "inline" as const, data: facilityDatumToData(data) };
}

export class Bollard {
  readonly provider: ChainProvider;
  readonly network: NetworkInput;
  readonly networkId: 0 | 1;
  readonly code: BollardCode;
  readonly protocol: SettingsRef;
  readonly facility;
  readonly facilityHash: string;
  readonly facilityAddress: string;
  readonly facilityRef?: OutRef;
  private readonly wallet?: TxWallet;
  private readonly builder: TxBuilder;
  /** How long built transactions stay valid (the borrower's payments, repayments). */
  private readonly ttlMs: number;

  constructor(input: BollardInput) {
    this.provider = input.provider;
    this.network = input.network;
    this.networkId = networkConfig(input.network).networkId === 1 ? 1 : 0;
    this.wallet = input.wallet;
    this.protocol = input.protocol;
    this.code = input.code ?? getBundledCode();
    this.facility = facilityScript(this.code, input.protocol);
    this.facilityHash = scriptHash(this.facility);
    this.facilityAddress = scriptAddress(this.facility, this.networkId);
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
    this.ttlMs = typeof input.network === "object" ? DEVNET_TTL_MS : DEFAULT_TTL_MS;
    this.facilityRef = input.facilityRef;
  }

  /** The facility script for a part: by reference when published. */
  private async facilitySource(): Promise<PlutusScriptInput> {
    if (!this.facilityRef) return this.facility;
    return { reference: await this.findUtxo(this.facilityRef), version: "V3" };
  }

  // ------------------------------------------------------------- reading

  private signer(): TxWallet {
    if (!this.wallet) throw new Error("Connect a wallet first");
    return this.wallet;
  }

  async me(): Promise<{ address: string; keyHash: string; credential: Credential; stakeKeyHash: string | null }> {
    const { changeAddress } = await this.builder.readPayer(this.signer());
    const keyHash = paymentKeyHash(changeAddress);
    return {
      address: changeAddress,
      keyHash,
      credential: { kind: "key", hash: keyHash },
      stakeKeyHash: stakeKeyHash(changeAddress),
    };
  }

  async protocolState(): Promise<{ utxo: UTxO; params: ProtocolParams }> {
    const utxo = await findSettingsUtxo(this.provider, this.protocol);
    if (!utxo) throw new Error(`Protocol settings not found at ${this.protocol.address}`);
    const { state } = decodeProtocolSettings(utxo.output.plutusData!, this.networkId);
    return { utxo, params: state.params };
  }

  /** Decode a UTxO at the facility address; null if it is not a live facility. */
  facilityFrom(utxo: UTxO): Facility | null {
    if (!utxo.output.plutusData) return null;
    let datum: FacilityDatum;
    try {
      datum = decodeFacilityDatum(utxo.output.plutusData);
    } catch {
      return null;
    }
    const id = facilityId(datum.seed);
    if (quantity(utxo.output.amount, this.facilityHash + id) !== 1n) return null;
    const scripts = facilityScripts(
      this.code,
      this.facilityHash,
      datum.seed,
      datum.walletConfig,
      this.networkId,
      datum.walletStake,
    );
    return { id, utxo, datum, scripts };
  }

  /** Every live facility (each carries its beacon). */
  async listFacilities(): Promise<Facility[]> {
    const utxos = await this.provider.fetchAddressUTxOs(this.facilityAddress);
    return utxos.map((u) => this.facilityFrom(u)).filter((f): f is Facility => f !== null);
  }

  async getFacility(id: string): Promise<Facility> {
    const utxos = await this.provider.fetchAddressUTxOs(
      this.facilityAddress,
      this.facilityHash + id,
    );
    for (const u of utxos) {
      const f = this.facilityFrom(u);
      if (f?.id === id) return f;
    }
    throw new Error(`Facility ${id} not found (finished, or not yet confirmed)`);
  }

  async walletUtxo(f: Facility): Promise<UTxO> {
    const utxos = await this.provider.fetchAddressUTxOs(
      f.scripts.walletAddress,
      f.scripts.walletUnit,
    );
    const u = utxos[0];
    if (!u) throw new Error(`The wallet of facility ${f.id} is closed or not found`);
    return u;
  }

  async walletConfigUtxo(policyId: string): Promise<UTxO> {
    const u = await findSettingsUtxo(this.provider, {
      policyId,
      tokenName: SETTINGS_TOKEN_NAME,
      address: walletConfigAddress(policyId, this.networkId),
    });
    if (!u) throw new Error(`Wallet config ${policyId} not found`);
    return u;
  }

  /** The loan asset held in the facility's wallet. */
  async walletBalance(f: Facility): Promise<bigint> {
    return quantity((await this.walletUtxo(f)).output.amount, loanUnit(f.datum));
  }

  /**
   * What a lender should check before funding. The validators cannot see that
   * the wallet named in the datum is really this facility's covenant wallet
   * (its hash is just a field), so the lender rebuilds it from public data.
   */
  async verify(f: Facility): Promise<Check[]> {
    const d = f.datum;
    const s = f.scripts;
    const checks: Check[] = [];
    const add = (name: string, ok: boolean, detail: string) => checks.push({ name, ok, detail });

    add("Facility is open", d.status === "open", `status: ${d.status}`);
    add(
      "Wallet script is this facility's smart wallet",
      s.walletHash === d.wallet,
      "contracts-library smart wallet rebuilt from the seed, the wallet config and " +
        `wallet_admin(facility, id): ${s.walletHash}`,
    );
    let walletOk = false;
    let walletDetail = "no wallet UTxO holding its NFT";
    try {
      const w = await this.walletUtxo(f);
      const raw = w.output.plutusData ? deserializeDatum<PlutusJson>(w.output.plutusData) : null;
      const expected = deserializeDatum<PlutusJson>(
        serializeWalletDatum(s.walletDatum),
      );
      walletOk = JSON.stringify(raw, bigintSafe) === JSON.stringify(expected, bigintSafe);
      walletDetail = walletOk
        ? `the covenant ${s.covenantHash} is its only spender and only depositor`
        : "the wallet's datum does not name exactly the covenant as spender and depositor";
    } catch (e) {
      walletDetail = (e as Error).message;
    }
    add("Covenant guards every spend and deposit", walletOk, walletDetail);
    let members: string[] = [];
    try {
      const cfg = await this.walletConfigUtxo(d.walletConfig);
      const json = deserializeDatum<PlutusJson>(cfg.output.plutusData!);
      const current = json.fields?.[0];
      members = (current?.fields?.[0]?.list ?? []).flatMap((m) => (m.bytes ? [m.bytes] : []));
      const threshold = Number(current?.fields?.[1]?.int ?? 0);
      add(
        "Wallet config found",
        members.length > 0,
        `${threshold}-of-${members.length} signers: ${members.join(", ")}`,
      );
    } catch (e) {
      add("Wallet config found", false, (e as Error).message);
    }
    const total = d.installment * d.installments;
    add(
      "Repayments cover the principal",
      total >= d.principal,
      `${d.installments} × ${d.installment} = ${total} for ${d.principal} lent`,
    );
    add(
      "Payees",
      d.payees.length > 0,
      d.payees.map((p) => `${p.kind}:${p.hash}`).join(", "),
    );
    // A payee that is the borrower, or one of the keys that sign for the
    // wallet, would let the borrower pay itself. The facility refuses the
    // borrower; the wallet config's members only the lender can check.
    const own = new Set([d.borrower.hash, ...members]);
    const selfPaid = d.payees.filter((p) => p.kind === "key" && own.has(p.hash));
    add(
      "No payee is the borrower or one of its signers",
      selfPaid.length === 0,
      selfPaid.length === 0
        ? "none of the payees signs for this wallet"
        : `signs for the wallet: ${selfPaid.map((p) => p.hash).join(", ")}`,
    );
    return checks;
  }

  // -------------------------------------------------------------- helpers

  private async now(): Promise<number> {
    return chainTime(this.provider);
  }

  /** A validity upper bound (slot) and the POSIX time the chain will see. */
  private upperBound(until: number): { slot: number; time: number } {
    const slot = slotAt(this.network, until);
    return { slot, time: timeAt(this.network, slot) };
  }

  private build(parts: PartEntry[], canSelect?: (u: { txHash: string; outputIndex: number }) => boolean) {
    return this.builder.build(parts, { payer: this.signer(), canSelect });
  }

  private async findUtxo(ref: OutRef): Promise<UTxO> {
    const utxos = await this.provider.fetchUTxOs(ref.txHash, ref.outputIndex);
    const u = utxos.find((x) => sameRef(x.input, ref));
    if (!u) throw new Error(`UTxO ${ref.txHash}#${ref.outputIndex} not found (already spent?)`);
    return u;
  }

  private memberGuards(keyHashes: string[]): PartEntry[] {
    return keyHashes.map((keyHash) => guard.pubKey({ keyHash }));
  }

  /**
   * Close the wallet: its admin approves, the covenant is unregistered. A
   * reward account can only be unregistered empty, so any balance someone
   * pushed into the covenant's is withdrawn here (the covenant approves any
   * transaction that burns the wallet's NFT). With `refs`, the wallet and
   * covenant scripts come from reference inputs instead of the transaction.
   */
  private async closeWallet(f: Facility, walletUtxo: UTxO, refs?: WalletScriptRefs): Promise<PartEntry[]> {
    const [admin, covenantBalance, walletScript, covenantScript] = await Promise.all([
      this.invokeScript(f.scripts.admin),
      this.rewardBalance(f.scripts.covenant),
      refs ? this.referenced(refs.wallet) : f.scripts.wallet,
      refs ? this.referenced(refs.covenant) : f.scripts.covenant,
    ]);
    return [
      // The library's walletCloseParts, with the wallet script possibly by
      // reference: Close the wallet and burn its NFT.
      spend.plutus({ utxo: walletUtxo, script: walletScript, redeemer: { data: walletCloseRedeemer() } }),
      mint.plutus({ script: walletScript, redeemer: { data: walletBurnRedeemer() }, assets: { [f.id]: -1n } }),
      admin,
      covenantBalance > 0n ? this.withdrawFrom(covenantScript, covenantBalance) : [],
      certificate.stakeDeregistration({
        stake: { type: "SCRIPT", value: f.scripts.covenantHash },
        witness: { plutus: covenantScript, redeemer: { data: mConStr0([]) } },
      }),
    ];
  }

  private async referenced(ref: OutRef): Promise<PlutusScriptInput> {
    return { reference: await this.findUtxo(ref), version: "V3" };
  }

  /**
   * Run a withdraw-0 script. The ledger only accepts a withdrawal of a reward
   * account's whole balance, which is normally 0, but anyone can push ADA
   * into a script's account (a stake pool's deposit refund, for one), so the
   * current balance is read and withdrawn.
   */
  private async invokeScript(script: PlutusScript): Promise<PartEntry> {
    return this.withdrawFrom(script, await this.rewardBalance(script));
  }

  private withdrawFrom(script: PlutusScriptInput, amount: bigint): PartEntry {
    return withdrawal.plutus({ script, redeemer: { data: mConStr0([]) }, amount });
  }

  /**
   * Whether a script's stake credential is registered. Blockfrost-style APIs
   * are read directly: Mesh counts an account as active whenever
   * `active_epoch` is missing, which Yaci Store leaves out even for an
   * account it has never seen. Yaci Store reports no registration state at
   * all, so there the credential is taken as unregistered, the normal case.
   */
  private async isRegistered(script: PlutusScript): Promise<boolean> {
    const address = withdrawalScriptAddress(script, this.networkId);
    const get = (this.provider as { get?: (path: string) => Promise<unknown> }).get?.bind(this.provider);
    if (get) {
      try {
        const account = (await get(`accounts/${address}`)) as { active?: unknown } | null;
        if (account && typeof account === "object") return account.active === true;
      } catch {
        // Not a Blockfrost-style API (Koios), or an account it has never seen.
      }
    }
    try {
      // Koios reports registration state correctly here.
      return (await this.provider.fetchAccountInfo(address))?.active === true;
    } catch {
      return false;
    }
  }

  /** A script's withdrawable rewards; 0 when the provider has no record. */
  private async rewardBalance(script: PlutusScript): Promise<bigint> {
    try {
      const info = await this.provider.fetchAccountInfo(withdrawalScriptAddress(script, this.networkId));
      return BigInt(info?.rewards ?? "0");
    } catch {
      return 0n;
    }
  }

  /**
   * Parts that spend the wallet under the covenant: the members sign, the
   * covenant runs, and the wallet keeps its datum.
   */
  private async walletSpend(
    f: Facility,
    walletUtxo: UTxO,
    signers: string[],
    walletKeeps: Asset[],
    until: number,
  ): Promise<PartEntry[]> {
    const [cfg, rewards] = await Promise.all([
      this.walletConfigUtxo(f.datum.walletConfig),
      this.rewardBalance(f.scripts.covenant),
    ]);
    // Rewards withdrawn here (pushed into the covenant's account by someone
    // else) go to the payer's change: the wallet may not gain value on a
    // spend, and for an ADA loan the covenant counts them as brought in.
    return [
      this.memberGuards(signers),
      this.withdrawFrom(f.scripts.covenant, rewards),
      validity({ invalidHereafter: this.upperBound(until).slot }),
      spend.plutus({
        utxo: walletUtxo,
        script: f.scripts.wallet,
        redeemer: { data: walletSpendRedeemer() },
      }),
      referenceInput({ utxo: cfg }),
      output({
        address: f.scripts.walletAddress,
        value: walletKeeps,
        datum: { type: "inline", data: walletDatumToData(f.scripts.walletDatum) },
      }),
    ];
  }

  /**
   * The library's `walletMintParts`, with more lovelace on the new wallet
   * output: it puts a fixed 1.5 ADA there, which is just short of the minimum
   * once the datum lists a spender and the NFT has a 32-byte name.
   */
  private async walletMint(s: FacilityScripts, seedUtxo: UTxO, covenantRegistered?: boolean): Promise<PartEntry[]> {
    return [
      await this.invokeScript(s.admin),
      // The wallet mint needs the covenant registered here, with its witness.
      // A legacy registration certificate needs none, so a griefer who sees
      // this transaction can register the covenant first and make it fail.
      // The retry unregisters it and registers it again, which the covenant
      // allows when the same transaction re-registers it; the griefer's
      // deposit comes back to the borrower.
      (covenantRegistered ?? (await this.isRegistered(s.covenant))) ? deregisterWithdrawalScript(s.covenant) : [],
      registerWithdrawalScript(s.covenant),
      mint.plutus({
        script: s.wallet,
        redeemer: { data: (tx) => walletMintRedeemer(tx.output(WALLET_OUTPUT)) },
        assets: { [s.id]: 1n },
      }),
      spend.pubKey({ utxo: seedUtxo }),
      output({
        label: WALLET_OUTPUT,
        address: s.walletAddress,
        value: [
          { unit: "lovelace", quantity: WALLET_LOVELACE.toString() },
          { unit: s.walletUnit, quantity: "1" },
        ],
        datum: { type: "inline", data: walletDatumToData(s.walletDatum) },
      }),
    ];
  }

  /**
   * Parts that deposit into the wallet. The covenant is its depositor and
   * checks that only ADA and the loan asset enter; it is invoked for its
   * exact reward balance (the library's deposit invokes it for 0, which the
   * ledger refuses once someone has pushed rewards into its account).
   */
  private async walletDeposit(f: Facility, walletUtxo: UTxO, deposit: Asset[]): Promise<PartEntry[]> {
    let value = walletUtxo.output.amount;
    for (const a of deposit) value = adjust(value, a.unit, BigInt(a.quantity));
    return [
      await this.invokeScript(f.scripts.covenant),
      spend.plutus({
        utxo: walletUtxo,
        script: f.scripts.wallet,
        redeemer: { data: (tx) => walletDepositRedeemer(tx.output(WALLET_OUTPUT)) },
      }),
      output({
        label: WALLET_OUTPUT,
        address: f.scripts.walletAddress,
        value,
        datum: { type: "inline", data: walletDatumToData(f.scripts.walletDatum) },
      }),
    ];
  }

  /** A payment to a payee, tagged with the facility id so it counts once. */
  private paymentOutput(f: Facility, unit: string, p: Payment): PartEntry {
    return output({
      address: p.address,
      datum: { type: "inline", data: f.id },
      value:
        unit === "lovelace"
          ? [{ unit, quantity: p.amount.toString() }]
          : [
              { unit: "lovelace", quantity: TOKEN_OUTPUT_LOVELACE.toString() },
              { unit, quantity: p.amount.toString() },
            ],
    });
  }

  // --------------------------------------------------------- transactions

  /**
   * Publish the facility script as a reference script (once per deployment).
   * It is locked at the facility address without a beacon, where the facility
   * validator can never spend it, so the reference cannot disappear.
   */
  async publishFacilityScript(): Promise<{ built: BuiltTx; ref: OutRef }> {
    const bytes = this.facility.code.length / 2;
    // coinsPerUTxOByte (4310) × (script + output overhead), rounded up to whole ADA.
    const lovelace = ((BigInt(bytes + 300) * 4310n) / 1_000_000n + 1n) * 1_000_000n;
    const built = await this.build([
      output({
        address: this.facilityAddress,
        value: [{ unit: "lovelace", quantity: lovelace.toString() }],
        scriptRef: this.facility,
      }),
    ]);
    const out = built.outputs.find((o) => o.address === this.facilityAddress);
    if (!out) throw new Error("Reference output missing");
    return { built, ref: { txHash: built.txHash, outputIndex: out.outputIndex } };
  }

  /**
   * Publish a facility's wallet and covenant scripts as reference scripts at
   * your own address. Needed only to foreclose a wallet someone stuffed with
   * tokens: its refund output then leaves no room for the scripts inline
   * under the transaction size limit. The ADA stays yours; spend those
   * outputs afterwards to get it back.
   */
  async publishWalletScripts(f: Facility): Promise<{ built: BuiltTx; refs: WalletScriptRefs }> {
    const me = await this.me();
    const holding = (s: PlutusScript) =>
      [{ unit: "lovelace", quantity: (((BigInt(s.code.length / 2 + 300) * 4310n) / 1_000_000n + 1n) * 1_000_000n).toString() }];
    const built = await this.build([
      output({ label: "wallet script", address: me.address, value: holding(f.scripts.wallet), scriptRef: f.scripts.wallet }),
      output({ label: "covenant script", address: me.address, value: holding(f.scripts.covenant), scriptRef: f.scripts.covenant }),
    ]);
    const at = (label: string) => {
      const o = built.outputs.find((x) => x.label === label);
      if (!o) throw new Error(`The ${label} output is missing`);
      return { txHash: built.txHash, outputIndex: o.outputIndex };
    };
    return { built, refs: { wallet: at("wallet script"), covenant: at("covenant script") } };
  }

  /**
   * The UTxOs that can be a facility's seed: plain ADA of at least 3 ADA,
   * leaving enough elsewhere in the wallet to pay for Prepare (its 2 ADA
   * deposit and fee).
   */
  private seedCandidates(utxos: readonly Utxo[]): OutRef[] {
    const lovelace = (u: (typeof utxos)[number]) => BigInt(u.value.lovelace ?? 0n);
    const total = utxos.reduce((n, u) => n + lovelace(u), 0n);
    return utxos
      .filter((u) => Object.keys(u.value).length === 1 && lovelace(u) >= 3_000_000n && total - lovelace(u) >= 5_000_000n)
      .map((u) => ({ txHash: u.txHash, outputIndex: u.outputIndex }));
  }

  /**
   * Step 0, only when needed: the seed must exist before Prepare and stay
   * unspent until Open, so a wallet with no UTxO to spare for it (a fresh
   * wallet often has a single one) first sends 5 ADA to itself. Returns
   * nothing when the wallet already has a seed to spare.
   */
  async setAsideSeed(): Promise<BuiltTx | undefined> {
    const { utxos, changeAddress } = await this.builder.readPayer(this.signer());
    if (this.seedCandidates(utxos).length > 0) return undefined;
    return this.build([
      output({ label: "seed", address: changeAddress, value: [{ unit: "lovelace", quantity: "5000000" }] }),
    ]);
  }

  /**
   * Step 1 for a borrower: pick the seed and register the facility's wallet
   * admin (a withdraw-0 script must be registered before it can run). The
   * seed is kept out of this transaction so `open` can spend it. `built` is
   * absent when the admin is already registered.
   */
  async prepare(seed?: OutRef): Promise<{ built?: BuiltTx; seed: OutRef; id: string }> {
    const { utxos } = await this.builder.readPayer(this.signer());
    // Picked at random so the facility id (and the scripts derived from it)
    // can't be predicted before Prepare.
    const eligible = this.seedCandidates(utxos);
    const pick = seed ?? eligible[Math.floor(Math.random() * eligible.length)];
    if (!pick) throw new Error("No UTxO to spare as the facility's seed: set one aside first (setAsideSeed)");
    const id = facilityId(pick);
    const admin = walletAdminScript(this.code, this.facilityHash, id);
    // Already registered (by an earlier attempt, or anyone: it can't be
    // unregistered): nothing to prepare, go straight to Open.
    if (await this.isRegistered(admin)) return { seed: pick, id };
    const built = await this.build([registerWithdrawalScript(admin)], (u) => !sameRef(u, pick));
    return { built, seed: pick, id };
  }

  /**
   * Step 2 for a borrower: open the facility. One transaction mints the
   * beacon and the wallet NFT (both named after the facility id), creates the
   * smart wallet with the covenant as its only spender, and registers it.
   */
  async open(input: {
    seed: OutRef;
    walletConfig: string;
    terms: FacilityTerms;
    /**
     * Stake key hash for the wallet's address. The wallet's ADA counts as
     * that key's stake and earns its rewards, without moving or being locked.
     * Defaults to the stake key in the borrower's own address, so the wallet
     * earns with the rest of the borrower's ADA; null leaves it unstaked.
     */
    walletStake?: string | null;
    /**
     * Whether the covenant's stake credential is already registered (someone
     * registered it first). Read from the provider when left out; Yaci Store
     * doesn't report registration state, so say it there.
     */
    covenantRegistered?: boolean;
  }): Promise<{ built: BuiltTx; id: string }> {
    const me = await this.me();
    const walletStake = input.walletStake === undefined ? me.stakeKeyHash : input.walletStake;
    if (walletStake !== null && !/^[0-9a-f]{56}$/.test(walletStake)) {
      throw new Error("The wallet's stake key must be a 28-byte key hash in hex");
    }
    const s = facilityScripts(
      this.code,
      this.facilityHash,
      input.seed,
      input.walletConfig,
      this.networkId,
      walletStake,
    );
    const t = input.terms;
    const datum: FacilityDatum = {
      borrower: me.credential,
      lender: t.lender ?? null,
      wallet: s.walletHash,
      walletStake,
      seed: input.seed,
      walletConfig: input.walletConfig,
      loanPolicy: t.loanPolicy,
      loanName: t.loanName,
      principal: t.principal,
      installment: t.installment,
      installments: t.installments,
      intervalMs: t.intervalMs,
      graceMs: t.graceMs,
      payees: t.payees,
      fundedAt: 0n,
      paid: 0n,
      status: "open",
      walletClosed: false,
    };
    // What the facility refuses, refused here with a clearer message.
    if (t.installments < 1n || t.installments > MAX_INSTALLMENTS) {
      throw new Error(`A facility has between 1 and ${MAX_INSTALLMENTS} instalments`);
    }
    if (t.payees.some((p) => p.kind === datum.borrower.kind && p.hash === datum.borrower.hash)) {
      throw new Error("The borrower cannot be one of its own payees");
    }
    if (serializeData(facilityDatumToData(datum), "Mesh").length / 2 > MAX_DATUM_BYTES) {
      throw new Error(`Too many payees: the facility's terms must fit in ${MAX_DATUM_BYTES} bytes`);
    }
    const [seedUtxo, { utxo: protocolUtxo }] = await Promise.all([
      this.findUtxo(input.seed),
      this.protocolState(),
    ]);
    const parts: PartEntry[] = [
      // Whoever is named as borrower signs (the facility checks it).
      this.memberGuards([me.credential.hash]),
      await this.walletMint(s, seedUtxo, input.covenantRegistered),
      mint.plutus({
        script: await this.facilitySource(),
        redeemer: { data: FacilityMint.create(input.seed) },
        assets: { [s.id]: 1n },
      }),
      output({
        address: this.facilityAddress,
        value: [
          { unit: "lovelace", quantity: FACILITY_LOVELACE.toString() },
          { unit: this.facilityHash + s.id, quantity: "1" },
        ],
        datum: inline(datum),
      }),
      referenceInput({ utxo: protocolUtxo }),
    ];
    return { built: await this.build(parts), id: s.id };
  }

  /**
   * A lender funds the facility: the principal (net of the protocol fee) goes
   * into the borrower's wallet, never to the borrower directly.
   */
  async fund(f: Facility, until?: number): Promise<BuiltTx> {
    const me = await this.me();
    const d = f.datum;
    const unit = loanUnit(d);
    const [{ utxo: protocolUtxo, params }, walletUtxo, now] = await Promise.all([
      this.protocolState(),
      this.walletUtxo(f),
      this.now(),
    ]);
    if (params.paused) throw new Error("The protocol is paused");
    // The checks a lender should see pass, run again on fresh data.
    const failed = (await this.verify(f)).filter((c) => !c.ok);
    if (failed.length > 0) throw new Error(`Not funding: ${failed.map((c) => c.name).join("; ")}`);
    const fee = originationFee(d, params.feeBps);
    const bound = this.upperBound(until ?? now + Math.min(FUND_TTL_MS, this.ttlMs));
    const next: FacilityDatum = {
      ...d,
      lender: me.credential,
      fundedAt: BigInt(bound.time),
      status: "active",
    };
    const parts: PartEntry[] = [
      validity({ invalidHereafter: bound.slot }),
      spend.plutus({
        utxo: f.utxo,
        script: await this.facilitySource(),
        redeemer: { data: FacilitySpend.fund(me.credential) },
      }),
      output({ address: this.facilityAddress, value: f.utxo.output.amount, datum: inline(next) }),
      await this.walletDeposit(f, walletUtxo, [{ unit, quantity: (d.principal - fee).toString() }]),
      referenceInput({ utxo: protocolUtxo }),
    ];
    if (fee > 0n) {
      parts.push(
        output({
          address: params.treasury,
          value:
            unit === "lovelace"
              ? [{ unit, quantity: (fee > TOKEN_OUTPUT_LOVELACE ? fee : TOKEN_OUTPUT_LOVELACE).toString() }]
              : [
                  { unit: "lovelace", quantity: TOKEN_OUTPUT_LOVELACE.toString() },
                  { unit, quantity: fee.toString() },
                ],
          datum: { type: "inline", data: f.id },
        }),
      );
    }
    return this.build(parts);
  }

  /** The borrower pays approved payees from the wallet. */
  async spend(f: Facility, payments: Payment[], signers?: string[]): Promise<BuiltTx> {
    const d = f.datum;
    const unit = loanUnit(d);
    const [walletUtxo, now, me] = await Promise.all([this.walletUtxo(f), this.now(), this.me()]);
    let until = now + this.ttlMs;
    if (d.status === "active") {
      const due = Number(dueAt(d, d.paid + 1n));
      if (now >= due) throw new Error("An instalment is due: repay it before spending");
      until = Math.min(until, due - 1);
    }
    const total = payments.reduce((n, p) => n + p.amount, 0n);
    const keeps = adjust(walletUtxo.output.amount, unit, -total);
    return this.build([
      await this.walletSpend(f, walletUtxo, signers ?? [me.keyHash], keeps, until),
      referenceInput({ utxo: f.utxo }),
      payments.map((p) => this.paymentOutput(f, unit, p)),
    ]);
  }

  /**
   * Pay the next instalment into the facility. `from: "wallet"` pays it out
   * of the smart wallet (the covenant allows it), `"payer"` from the signer's
   * own funds.
   */
  async repay(f: Facility, from: "wallet" | "payer" = "wallet", signers?: string[]): Promise<BuiltTx> {
    const d = f.datum;
    const unit = loanUnit(d);
    const paid = d.paid + 1n;
    const next: FacilityDatum = {
      ...d,
      paid,
      status: paid === d.installments ? "repaid" : "active",
    };
    const parts: PartEntry[] = [
      spend.plutus({ utxo: f.utxo, script: await this.facilitySource(), redeemer: { data: FacilitySpend.repay() } }),
      output({
        address: this.facilityAddress,
        value: adjust(f.utxo.output.amount, unit, d.installment),
        datum: inline(next),
      }),
    ];
    if (from === "wallet") {
      const [walletUtxo, now, me] = await Promise.all([this.walletUtxo(f), this.now(), this.me()]);
      // The covenant allows a repayment alone at any time, with no reserve:
      // it only moves money to the lender.
      const keeps = adjust(walletUtxo.output.amount, unit, -d.installment);
      parts.push(await this.walletSpend(f, walletUtxo, signers ?? [me.keyHash], keeps, now + this.ttlMs));
    }
    return this.build(parts);
  }

  /** Anyone may record a default once an instalment is past due plus grace. */
  async markDefault(f: Facility): Promise<BuiltTx> {
    const d = f.datum;
    const slot = await chainSlot(this.provider);
    const deadline = Number(dueAt(d, d.paid + 1n) + d.graceMs);
    if (timeAt(this.network, slot) <= deadline) {
      throw new Error(`Not in default until ${new Date(deadline).toISOString()}`);
    }
    return this.build([
      validity({ invalidBefore: slot }),
      spend.plutus({
        utxo: f.utxo,
        script: await this.facilitySource(),
        redeemer: { data: FacilitySpend.markDefault() },
      }),
      output({
        address: this.facilityAddress,
        value: f.utxo.output.amount,
        datum: inline({ ...d, status: "defaulted" }),
      }),
    ]);
  }

  /**
   * Anyone may foreclose a defaulted facility: the lender's share (up to what
   * is owed) moves into the facility, the rest goes back to the borrower, and
   * the wallet closes.
   */
  async foreclose(f: Facility, refs?: WalletScriptRefs): Promise<BuiltTx> {
    const d = f.datum;
    const unit = loanUnit(d);
    const walletUtxo = await this.walletUtxo(f);
    const held = quantity(walletUtxo.output.amount, unit);
    const owed = outstanding(d);
    const taken = held < owed ? held : owed;
    const rest = adjust(adjust(walletUtxo.output.amount, unit, -taken), f.scripts.walletUnit, -1n);
    return this.build([
      spend.plutus({
        utxo: f.utxo,
        script: await this.facilitySource(),
        redeemer: { data: FacilitySpend.foreclose() },
      }),
      output({
        address: this.facilityAddress,
        value: adjust(f.utxo.output.amount, unit, taken),
        datum: inline({ ...d, walletClosed: true }),
      }),
      await this.closeWallet(f, walletUtxo, refs),
      output({
        address: credentialAddress(d.borrower, this.networkId),
        value: rest,
        datum: { type: "inline", data: f.id },
      }),
    ]);
  }

  /** The borrower closes the wallet after repaying in full and keeps what is left. */
  async release(f: Facility): Promise<BuiltTx> {
    const d = f.datum;
    const walletUtxo = await this.walletUtxo(f);
    return this.build([
      this.memberGuards(d.borrower.kind === "key" ? [d.borrower.hash] : []),
      spend.plutus({ utxo: f.utxo, script: await this.facilitySource(), redeemer: { data: FacilitySpend.release() } }),
      output({
        address: this.facilityAddress,
        value: f.utxo.output.amount,
        datum: inline({ ...d, walletClosed: true }),
      }),
      await this.closeWallet(f, walletUtxo),
    ]);
  }

  /** The lender collects repayments so far; the facility keeps its state. */
  async claim(f: Facility): Promise<BuiltTx> {
    const d = f.datum;
    if (!d.lender) throw new Error("Not funded");
    const unit = loanUnit(d);
    const held = quantity(f.utxo.output.amount, unit);
    const keep =
      unit === "lovelace"
        ? adjust(f.utxo.output.amount, unit, FACILITY_LOVELACE - held)
        : adjust(f.utxo.output.amount, unit, -held);
    return this.build([
      this.memberGuards(d.lender.kind === "key" ? [d.lender.hash] : []),
      spend.plutus({ utxo: f.utxo, script: await this.facilitySource(), redeemer: { data: FacilitySpend.claim() } }),
      output({ address: this.facilityAddress, value: keep, datum: inline(d) }),
    ]);
  }

  /** The lender ends a settled facility: burns the beacon and takes the rest. */
  async finish(f: Facility): Promise<BuiltTx> {
    const d = f.datum;
    if (!d.lender) throw new Error("Not funded");
    return this.build([
      this.memberGuards(d.lender.kind === "key" ? [d.lender.hash] : []),
      spend.plutus({ utxo: f.utxo, script: await this.facilitySource(), redeemer: { data: FacilitySpend.finish() } }),
      mint.plutus({
        script: await this.facilitySource(),
        redeemer: { data: FacilityMint.burn() },
        assets: { [f.id]: -1n },
      }),
    ]);
  }

  /** The borrower withdraws an unfunded facility and closes its wallet. */
  async cancel(f: Facility): Promise<BuiltTx> {
    const d = f.datum;
    const walletUtxo = await this.walletUtxo(f);
    return this.build([
      this.memberGuards(d.borrower.kind === "key" ? [d.borrower.hash] : []),
      spend.plutus({ utxo: f.utxo, script: await this.facilitySource(), redeemer: { data: FacilitySpend.cancel() } }),
      mint.plutus({
        script: await this.facilitySource(),
        redeemer: { data: FacilityMint.burn() },
        assets: { [f.id]: -1n },
      }),
      await this.closeWallet(f, walletUtxo),
    ]);
  }

  /**
   * Mint a test stablecoin under a policy only the signer's key controls
   * (demo and test networks only; a real facility lends a real stablecoin).
   */
  async mintTestToken(name: string, amount: bigint): Promise<{ built: BuiltTx; policyId: string; unit: string }> {
    const me = await this.me();
    const script = { type: "sig" as const, keyHash: me.keyHash };
    const policyId = resolveNativeScriptHash(script);
    const built = await this.build([
      mint.native({ script, assets: { [name]: amount } }),
      output({
        address: me.address,
        value: [
          { unit: "lovelace", quantity: TOKEN_OUTPUT_LOVELACE.toString() },
          { unit: policyId + name, quantity: amount.toString() },
        ],
      }),
    ]);
    return { built, policyId, unit: policyId + name };
  }
}

function serializeWalletDatum(d: FacilityScripts["walletDatum"]): string {
  return serializeData(walletDatumToData(d), "Mesh");
}

const bigintSafe = (_k: string, v: unknown) => (typeof v === "bigint" ? v.toString() : v);
