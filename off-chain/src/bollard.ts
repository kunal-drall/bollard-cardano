// The Bollard client: builds every facility transaction (unsigned) and reads
// facility state. Framework-agnostic: the CLI, the tests and the frontend all
// use it with their own wallet. See spec/bollard.md for the protocol.

import {
  type Asset,
  type BuiltTx,
  guard,
  mint,
  deserializeDatum,
  networkConfig,
  type NetworkInput,
  output,
  type PartEntry,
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
} from "@meshsdk/core";
import {
  authorizationParts,
  invokeWithdrawalScript,
  registerWithdrawalScript,
  SETTINGS_TOKEN_NAME,
  walletCloseParts,
  walletDatumToData,
  walletDepositParts,
  walletMintRedeemer,
  walletSpendRedeemer,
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

  async me(): Promise<{ address: string; keyHash: string; credential: Credential }> {
    const { changeAddress } = await this.builder.readPayer(this.signer());
    const keyHash = paymentKeyHash(changeAddress);
    return { address: changeAddress, keyHash, credential: { kind: "key", hash: keyHash } };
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
        ? `the covenant ${s.covenantHash} is its only spender; no depositor scripts`
        : "the wallet's datum is not exactly [covenant]";
    } catch (e) {
      walletDetail = (e as Error).message;
    }
    add("Covenant is the wallet's only delegated spender", walletOk, walletDetail);
    try {
      const cfg = await this.walletConfigUtxo(d.walletConfig);
      const json = deserializeDatum<PlutusJson>(cfg.output.plutusData!);
      const current = json.fields?.[0];
      const members = (current?.fields?.[0]?.list ?? []).map((m) => m.bytes);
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

  private closeWallet(f: Facility, walletUtxo: UTxO): PartEntry[] {
    return walletCloseParts({
      script: f.scripts.wallet,
      walletTokenName: f.id,
      walletUtxo,
      admin: { kind: "script", hash: f.scripts.adminHash },
      authorizer: { scriptCbor: f.scripts.admin.code },
      deregisterScripts: [f.scripts.covenant],
    });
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
    const cfg = await this.walletConfigUtxo(f.datum.walletConfig);
    return [
      this.memberGuards(signers),
      invokeWithdrawalScript(f.scripts.covenant),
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
  private walletMint(s: FacilityScripts, seedUtxo: UTxO): PartEntry[] {
    return [
      authorizationParts(
        { kind: "script", hash: s.adminHash },
        { scriptCbor: s.admin.code },
      ),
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

  private paymentOutput(unit: string, p: Payment): PartEntry {
    return output({
      address: p.address,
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
   * Step 1 for a borrower: pick the seed and register the facility's wallet
   * admin (a withdraw-0 script must be registered before it can run). The
   * seed is kept out of this transaction so `open` can spend it.
   */
  async prepare(seed?: OutRef): Promise<{ built: BuiltTx; seed: OutRef; id: string }> {
    const { utxos } = await this.builder.readPayer(this.signer());
    const pick =
      seed ??
      utxos
        .filter((u) => Object.keys(u.value).length === 1)
        .sort((a, b) => Number(BigInt(a.value.lovelace ?? 0n) - BigInt(b.value.lovelace ?? 0n)))
        .map((u) => ({ txHash: u.txHash, outputIndex: u.outputIndex }))
        .find((r) => BigInt(utxos.find((u) => sameRef(u, r))!.value.lovelace ?? 0n) >= 3_000_000n);
    if (!pick) throw new Error("Need a plain-ADA UTxO of at least 3 ADA to use as the seed");
    const id = facilityId(pick);
    const admin = walletAdminScript(this.code, this.facilityHash, id);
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
  }): Promise<{ built: BuiltTx; id: string }> {
    const me = await this.me();
    const s = facilityScripts(
      this.code,
      this.facilityHash,
      input.seed,
      input.walletConfig,
      this.networkId,
    );
    const t = input.terms;
    const datum: FacilityDatum = {
      borrower: me.credential,
      lender: t.lender ?? null,
      wallet: s.walletHash,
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
    const [seedUtxo, { utxo: protocolUtxo }] = await Promise.all([
      this.findUtxo(input.seed),
      this.protocolState(),
    ]);
    const parts: PartEntry[] = [
      this.walletMint(s, seedUtxo),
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
    const fee = originationFee(d.principal, params.feeBps);
    const bound = this.upperBound(until ?? now + FUND_TTL_MS);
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
      walletDepositParts({
        script: f.scripts.wallet,
        walletUtxo,
        datum: f.scripts.walletDatum,
        deposit: [{ unit, quantity: (d.principal - fee).toString() }],
      }),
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
    let until = now + DEFAULT_TTL_MS;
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
      payments.map((p) => this.paymentOutput(unit, p)),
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
      let until = now + DEFAULT_TTL_MS;
      if (next.status === "active") until = Math.min(until, Number(dueAt(next, paid + 1n)) - 1);
      const keeps = adjust(walletUtxo.output.amount, unit, -d.installment);
      parts.push(await this.walletSpend(f, walletUtxo, signers ?? [me.keyHash], keeps, until));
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
  async foreclose(f: Facility): Promise<BuiltTx> {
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
      this.closeWallet(f, walletUtxo),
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
      this.closeWallet(f, walletUtxo),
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
      this.closeWallet(f, walletUtxo),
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
