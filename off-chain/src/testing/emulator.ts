// A small in-memory chain for tests: it serves UTxOs, the clock and protocol
// parameters to Mesh, and applies each submitted transaction. Mesh's builder
// runs every Plutus script in the transaction with its local evaluator
// (Scalus) before the transaction is accepted here, so a test that submits
// through this emulator exercises the real validators. Ledger rules beyond
// that (deposits, registration state, signatures) are not checked: the devnet
// integration test covers those.

import { randomBytes } from "node:crypto";
import {
  type AccountInfo,
  type Asset,
  type BuiltTx,
  DEFAULT_PROTOCOL_PARAMETERS,
  DEFAULT_V1_COST_MODEL_LIST,
  DEFAULT_V2_COST_MODEL_LIST,
  DEFAULT_V3_COST_MODEL_LIST,
  type IFetcher,
  type ISubmitter,
  type Protocol,
  resolveTxHash,
  signedKeyHashes,
  slotAt,
  toMeshUtxo,
  type UTxO,
} from "@meshsdk/core";

const key = (txHash: string, ix: number) => `${txHash}#${ix}`;

export class Emulator implements IFetcher, ISubmitter {
  readonly network = "preprod" as const;
  now: number;
  private readonly utxos = new Map<string, UTxO>();
  private readonly tracked = new Map<string, BuiltTx>();

  constructor(now = Date.now()) {
    this.now = Math.floor(now / 1000) * 1000;
  }

  advance(ms: number): void {
    this.now += ms;
  }

  /** Create a UTxO out of thin air (genesis funds). */
  fund(address: string, amount: Asset[]): UTxO {
    const utxo: UTxO = {
      input: { txHash: randomBytes(32).toString("hex"), outputIndex: 0 },
      output: { address, amount },
    };
    this.utxos.set(key(utxo.input.txHash, 0), utxo);
    return utxo;
  }

  /** Sign and submit: the transaction is applied once its scripts passed. */
  async send(built: BuiltTx): Promise<string> {
    this.tracked.set(built.txHash, built);
    await built.sign();
    await built.submit();
    return built.txHash;
  }

  async submitTx(cbor: string): Promise<string> {
    const hash = resolveTxHash(cbor);
    const built = this.tracked.get(hash);
    if (!built) throw new Error("Emulator: submit transactions through `send`");
    const signed = await signedKeyHashes(cbor);
    for (const k of built.signers.keyHashes) {
      if (!signed.includes(k)) throw new Error(`Emulator: missing a signature from ${k}`);
    }
    for (const input of built.inputs) {
      const k = key(input.txHash, input.outputIndex);
      if (!this.utxos.has(k)) throw new Error(`Emulator: input ${k} is already spent`);
    }
    for (const input of built.inputs) this.utxos.delete(key(input.txHash, input.outputIndex));
    for (const out of built.outputs) {
      this.utxos.set(key(out.txHash, out.outputIndex), toMeshUtxo(out));
    }
    return hash;
  }

  all(): UTxO[] {
    return [...this.utxos.values()];
  }

  async fetchAddressUTxOs(address: string, asset?: string): Promise<UTxO[]> {
    return this.all().filter(
      (u) =>
        u.output.address === address &&
        (asset === undefined || u.output.amount.some((a) => a.unit === asset)),
    );
  }

  async fetchUTxOs(hash: string, index?: number): Promise<UTxO[]> {
    return this.all().filter(
      (u) => u.input.txHash === hash && (index === undefined || u.input.outputIndex === index),
    );
  }

  async fetchProtocolParameters(): Promise<Protocol> {
    return DEFAULT_PROTOCOL_PARAMETERS;
  }

  async fetchCostModels(): Promise<number[][]> {
    return [DEFAULT_V1_COST_MODEL_LIST, DEFAULT_V2_COST_MODEL_LIST, DEFAULT_V3_COST_MODEL_LIST];
  }

  /** Reward balances by reward address, for tests that push rewards into one. */
  readonly rewards = new Map<string, bigint>();
  /**
   * Reward addresses to report as registered, for tests of a credential
   * registered beforehand. Others read as unregistered; the emulator does not
   * track certificates itself.
   */
  readonly registered = new Set<string>();

  async fetchAccountInfo(address: string): Promise<AccountInfo> {
    const rewards = (this.rewards.get(address) ?? 0n).toString();
    return { active: this.registered.has(address), balance: rewards, rewards, withdrawals: "0" };
  }

  async get(url: string): Promise<unknown> {
    if (url === "blocks/latest") {
      return { slot: slotAt(this.network, this.now), time: Math.floor(this.now / 1000), height: 1 };
    }
    // Blockfrost's account answer, as the client reads it.
    const account = /^accounts\/([a-z0-9_]+)$/.exec(url);
    if (account) {
      const address = account[1]!;
      const rewards = (this.rewards.get(address) ?? 0n).toString();
      return { stake_address: address, active: this.registered.has(address), withdrawable_amount: rewards };
    }
    throw new Error(`Emulator: GET ${url} is not supported`);
  }

  private unsupported(name: string): never {
    throw new Error(`Emulator: ${name} is not supported`);
  }

  fetchAddressTxs(): never { return this.unsupported("fetchAddressTxs"); }
  fetchAssetAddresses(): never { return this.unsupported("fetchAssetAddresses"); }
  fetchAssetMetadata(): never { return this.unsupported("fetchAssetMetadata"); }
  fetchBlockInfo(): never { return this.unsupported("fetchBlockInfo"); }
  fetchCollectionAssets(): never { return this.unsupported("fetchCollectionAssets"); }
  fetchTxInfo(): never { return this.unsupported("fetchTxInfo"); }
  fetchGovernanceProposal(): never { return this.unsupported("fetchGovernanceProposal"); }
}
