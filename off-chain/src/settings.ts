// Bollard's protocol settings: a contracts-library `settings_typed` instance
// holding `ProtocolSettings { params }` (pause flag, origination fee, treasury,
// minimum grace period). The facility validator reads it as a reference input.
// Changes go through the library's propose -> apply flow, so a delay between
// the two gives users notice (see spec/bollard.md §3).
//
// Also here: the borrower's wallet config, an untyped `settings` instance
// holding the smart wallet's `WalletConfig { members, threshold }`.

import {
  type BuiltTx,
  deserializeAddress,
  deserializeDatum,
  type IFetcher,
  networkConfig,
  type NetworkInput,
  type PlutusScript,
  resolveScriptHash,
  serializeAddressObj,
  toMeshUtxo,
  TxBuilder,
  type TxWallet,
  type UTxO,
} from "@meshsdk/core";
import {
  applyParts,
  launchParts,
  proposalTiming,
  proposeParts,
  SETTINGS_TOKEN_NAME,
  type SettingsDatum,
  type SettingsParams,
  settingsScript,
  settingsScriptAddress,
  settingsTypedScript,
  walletConfigToData,
} from "@contracts-library/meshjs";
import {
  type PlutusJson,
  type ProtocolParams,
  protocolParamsFromJson,
  protocolParamsToData,
} from "./codec.js";
import { type ChainProvider, findSettingsUtxo, type SettingsRef } from "./contract.js";

/** Lovelace locked with a settings NFT. */
export const SETTINGS_LOVELACE = 3_000_000n;

/** How long a proposal transaction stays valid. */
export const PROPOSE_TTL_MS = 180_000;

async function latestBlock(fetcher: IFetcher): Promise<{ time: number; slot: number }> {
  // Providers expose the tip differently; `fetchLatestBlock` where there is
  // one (Blockfrost, Koios, Yaci), else Blockfrost's `blocks/latest` route.
  const block = fetcher.fetchLatestBlock
    ? await fetcher.fetchLatestBlock()
    : await fetcher.get("blocks/latest");
  return { time: Number(block.time), slot: Number(block.slot) };
}

/** The chain's current time (POSIX ms), from its latest block. */
export async function chainTime(fetcher: IFetcher): Promise<number> {
  return (await latestBlock(fetcher)).time * 1000;
}

/** The chain's latest slot. */
export async function chainSlot(fetcher: IFetcher): Promise<number> {
  return (await latestBlock(fetcher)).slot;
}

/** What identifies a settings instance: everything its script is applied to. */
export type SettingsDeployment = {
  seedUtxo: { txHash: string; outputIndex: number };
  authKeyHash: string;
  applyDelay: number;
};

function paramsFor(deployment: SettingsDeployment): SettingsParams {
  const auth = { kind: "key", hash: deployment.authKeyHash } as const;
  return {
    seedUtxo: deployment.seedUtxo,
    proposeAuth: auth,
    applyAuth: auth,
    applyDelay: deployment.applyDelay,
    settingsTokenName: SETTINGS_TOKEN_NAME,
  };
}

export function protocolScriptFor(deployment: SettingsDeployment) {
  return settingsTypedScript(paramsFor(deployment));
}

export function walletConfigScriptFor(deployment: SettingsDeployment) {
  return settingsScript(paramsFor(deployment));
}

function refFor(script: PlutusScript, networkId: number): SettingsRef {
  return {
    policyId: resolveScriptHash(script.code, script.version),
    tokenName: SETTINGS_TOKEN_NAME,
    address: settingsScriptAddress(script, networkId),
  };
}

export function protocolRefFor(deployment: SettingsDeployment, networkId: number): SettingsRef {
  return refFor(protocolScriptFor(deployment), networkId);
}

export function walletConfigRefFor(deployment: SettingsDeployment, networkId: number): SettingsRef {
  return refFor(walletConfigScriptFor(deployment), networkId);
}

/**
 * The wallet config's address from its policy alone, as a facility records
 * it: a settings instance lives at its own script's enterprise address.
 */
export function walletConfigAddress(policyId: string, networkId: number): string {
  return serializeAddressObj(
    {
      constructor: 0,
      fields: [{ constructor: 1, fields: [{ bytes: policyId }] }, { constructor: 1, fields: [] }],
    } as never,
    networkId,
  );
}

export type ProtocolState = {
  params: ProtocolParams;
  pending: { params: ProtocolParams; applyAfter: number } | null;
};

function decodeOption(value: PlutusJson | undefined): PlutusJson | null {
  return Number(value?.constructor) === 0 ? (value?.fields?.[0] ?? null) : null;
}

export function decodeProtocolSettings(
  datumCbor: string,
  networkId: number,
): { state: ProtocolState; datum: SettingsDatum } {
  const json = deserializeDatum<PlutusJson>(datumCbor);
  const [current, next, nextApply] = json.fields ?? [];
  const params = protocolParamsFromJson(current!, networkId);
  const nextValue = decodeOption(next);
  const nextApplyValue = decodeOption(nextApply);
  const pending =
    nextValue && nextApplyValue?.int !== undefined
      ? {
          params: protocolParamsFromJson(nextValue, networkId),
          applyAfter: Number(nextApplyValue.int),
        }
      : null;
  return {
    state: { params, pending },
    datum: {
      current: protocolParamsToData(params),
      next: pending ? protocolParamsToData(pending.params) : null,
      nextApply: pending ? pending.applyAfter : null,
    },
  };
}

export function paymentKeyHash(address: string): string {
  const { pubKeyHash } = deserializeAddress(address);
  if (!pubKeyHash) throw new Error("The wallet's change address has no payment key");
  return pubKeyHash;
}

export type SettingsInput = {
  provider: ChainProvider;
  wallet: TxWallet;
  network: NetworkInput;
};

const networkIdOf = (network: NetworkInput): 0 | 1 =>
  networkConfig(network).networkId === 1 ? 1 : 0;

async function launch(
  input: SettingsInput,
  current: ReturnType<typeof protocolParamsToData>,
  scriptFor: (d: SettingsDeployment) => PlutusScript,
  applyDelay: number,
): Promise<{ built: BuiltTx; deployment: SettingsDeployment }> {
  const builder = new TxBuilder({ network: input.network, provider: input.provider });
  const { utxos, changeAddress } = await builder.readPayer(input.wallet);
  const seed = utxos[0];
  if (seed === undefined) throw new Error("No UTxOs found in wallet");
  const authKeyHash = paymentKeyHash(changeAddress);
  const deployment: SettingsDeployment = {
    seedUtxo: { txHash: seed.txHash, outputIndex: seed.outputIndex },
    authKeyHash,
    applyDelay,
  };
  const parts = launchParts({
    script: scriptFor(deployment),
    seedUtxo: toMeshUtxo(seed),
    datum: { current, next: null, nextApply: null },
    applyAuth: { kind: "key", hash: authKeyHash },
    networkId: networkIdOf(input.network),
    // Room for a larger datum than the library's default sizing assumes.
    minUtxoLovelace: SETTINGS_LOVELACE,
  });
  const built = await builder.build(parts, { payer: input.wallet });
  return { built, deployment };
}

/** Launch the protocol settings, owned by the payer's key. */
export function launchProtocol(
  input: SettingsInput & { params: ProtocolParams; applyDelay?: number },
) {
  return launch(input, protocolParamsToData(input.params), protocolScriptFor, input.applyDelay ?? 0);
}

/**
 * Launch a borrower's wallet config: who must sign the smart wallet's spends.
 * Defaults to the payer's key alone (1-of-1).
 */
export async function launchWalletConfig(
  input: SettingsInput & { members?: string[]; threshold?: number },
): Promise<{ built: BuiltTx; deployment: SettingsDeployment; ref: SettingsRef }> {
  const builder = new TxBuilder({ network: input.network, provider: input.provider });
  const { changeAddress } = await builder.readPayer(input.wallet);
  const members = input.members ?? [paymentKeyHash(changeAddress)];
  const result = await launch(
    input,
    walletConfigToData({ members, threshold: input.threshold ?? 1 }),
    walletConfigScriptFor,
    0,
  );
  return {
    ...result,
    ref: walletConfigRefFor(result.deployment, networkIdOf(input.network)),
  };
}

/** A launched protocol settings instance: read it, propose a change, apply it. */
export class ProtocolSettings {
  readonly ref: SettingsRef;
  private readonly input: SettingsInput;
  private readonly deployment: SettingsDeployment;
  private readonly builder: TxBuilder;
  private readonly networkId: number;

  constructor(input: SettingsInput & { deployment: SettingsDeployment }) {
    this.input = input;
    this.deployment = input.deployment;
    this.networkId = networkIdOf(input.network);
    this.ref = protocolRefFor(input.deployment, this.networkId);
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
  }

  async fetch(): Promise<{ utxo: UTxO; state: ProtocolState; datum: SettingsDatum }> {
    const utxo = await findSettingsUtxo(this.input.provider, this.ref);
    if (utxo === undefined) {
      throw new Error(
        `Protocol settings not found at ${this.ref.address}. Launch them first (\`just protocol-init\`).`,
      );
    }
    return { utxo, ...decodeProtocolSettings(utxo.output.plutusData!, this.networkId) };
  }

  async read(): Promise<ProtocolState> {
    return (await this.fetch()).state;
  }

  /** Propose new params. Returns the unsigned tx and when it can be applied. */
  async propose(
    update: Partial<ProtocolParams>,
    now?: number,
  ): Promise<{ built: BuiltTx; applyAfter: number }> {
    const validFrom = now ?? (await chainTime(this.input.provider));
    const { utxo, datum, state } = await this.fetch();
    const timing = { validFrom, applyDelay: this.deployment.applyDelay, ttlMs: PROPOSE_TTL_MS };
    const parts = proposeParts({
      ...timing,
      script: protocolScriptFor(this.deployment),
      settingsUtxo: utxo,
      datum,
      newValue: protocolParamsToData({ ...state.params, ...update }),
      proposeAuth: { kind: "key", hash: this.deployment.authKeyHash },
    });
    const built = await this.builder.build(parts, { payer: this.input.wallet });
    return { built, applyAfter: proposalTiming(timing).nextApply };
  }

  /** Make the pending proposal current. */
  async apply(now?: number): Promise<BuiltTx> {
    const validFrom = now ?? (await chainTime(this.input.provider));
    const { utxo, datum } = await this.fetch();
    const parts = applyParts({
      script: protocolScriptFor(this.deployment),
      settingsUtxo: utxo,
      datum,
      validFrom,
      applyAuth: { kind: "key", hash: this.deployment.authKeyHash },
    });
    return this.builder.build(parts, { payer: this.input.wallet });
  }
}
