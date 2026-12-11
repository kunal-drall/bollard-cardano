// Node-only helpers: configuration from the environment, deployment files,
// and a provider + wallet from a mnemonic. Browser code imports the package
// root instead and brings its own wallet.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { config as loadDotenv } from "dotenv";
import {
  BlockfrostProvider,
  customNetwork,
  KoiosProvider,
  MeshWallet,
  type NetworkInput,
  YaciProvider,
} from "@meshsdk/core";
import { Bollard } from "./bollard.js";
import type { ChainProvider } from "./contract.js";
import { protocolRefFor, type SettingsDeployment } from "./settings.js";

const NETWORK_IDS = { preview: 0, preprod: 0, mainnet: 1 } as const;
export type Network = keyof typeof NETWORK_IDS;

const here = dirname(fileURLToPath(import.meta.url));
/** Repository root (this file is off-chain/src/node.ts or off-chain/dist/node.js). */
export const REPO_ROOT = resolve(here, "..", "..");

// Demeter's Blockfrost-compatible API, authenticated by the key in the hostname.
const demeterUrl = (network: Network, apiKey: string) =>
  `https://${apiKey}.cardano-${network}.blockfrost-m1.demeter.run/api/v0`;

// How this project reaches the chain, from ../.env and off-chain/.env.local:
//   • INDEXER_URL set → a local devnet (Yaci DevKit); no key needed.
//   • else BLOCKFROST_PROJECT_ID → Blockfrost (the key selects the network).
//   • else DEMETER_API_KEY → Demeter's Blockfrost-compatible API.
//   • else KOIOS_API_KEY → Koios.
export type ProviderConfig =
  | { kind: "yaci"; url: string; adminUrl?: string }
  | { kind: "blockfrost"; projectId: string }
  | { kind: "demeter"; url: string }
  | { kind: "koios"; network: Network; apiKey: string };

export type BollardEnv = {
  network: Network;
  networkId: 0 | 1;
  provider: ProviderConfig;
  mnemonic: string[];
};

export type EnvResult = { ok: true; env: BollardEnv } | { ok: false; missing: string[] };

export function loadEnv(envFiles = ["../.env", ".env.local", ".env"]): EnvResult {
  for (const path of envFiles) {
    if (existsSync(path)) loadDotenv({ path, override: false });
  }
  const network = (process.env.CARDANO_NETWORK ?? "preprod") as Network;
  const mnemonicRaw = process.env.MNEMONIC ?? "";
  const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
  const blockfrost = (process.env.BLOCKFROST_PROJECT_ID ?? "").trim();
  const demeter = (process.env.DEMETER_API_KEY ?? "").trim();
  const missing: string[] = [];

  if (!(network in NETWORK_IDS)) missing.push("CARDANO_NETWORK (one of preview|preprod|mainnet)");

  let provider: ProviderConfig;
  if (indexerUrl) {
    const adminUrl = (process.env.YACI_ADMIN_URL ?? "").trim();
    provider = { kind: "yaci", url: indexerUrl, adminUrl: adminUrl || undefined };
  } else if (blockfrost) {
    provider = { kind: "blockfrost", projectId: blockfrost };
  } else if (demeter) {
    provider = {
      kind: "demeter",
      url: demeterUrl(network in NETWORK_IDS ? network : "preprod", demeter),
    };
  } else {
    const apiKey = (process.env.KOIOS_API_KEY ?? "").trim();
    if (!apiKey) {
      missing.push("BLOCKFROST_PROJECT_ID (or KOIOS_API_KEY, DEMETER_API_KEY, or a local devnet)");
    }
    provider = { kind: "koios", network, apiKey };
  }
  if (!mnemonicRaw.trim()) missing.push("MNEMONIC");
  if (missing.length > 0) return { ok: false, missing };
  return {
    ok: true,
    env: {
      network,
      networkId: NETWORK_IDS[network],
      provider,
      mnemonic: mnemonicRaw.trim().split(/\s+/),
    },
  };
}

export function createProvider(config: ProviderConfig): ChainProvider {
  if (config.kind === "yaci") {
    return config.adminUrl
      ? new YaciProvider(config.url, config.adminUrl)
      : new YaciProvider(config.url);
  }
  if (config.kind === "blockfrost") return new BlockfrostProvider(config.projectId);
  if (config.kind === "koios") {
    return new KoiosProvider(config.network === "mainnet" ? "api" : config.network, config.apiKey);
  }
  return new BlockfrostProvider(config.url);
}

/**
 * The network to build for. A devnet has its own slot clock, derived from its
 * genesis and latest block; public networks are known to Mesh by name.
 */
export async function resolveNetwork(
  env: Pick<BollardEnv, "network" | "provider">,
  provider: ChainProvider,
): Promise<NetworkInput> {
  if (env.provider.kind !== "yaci") return env.network;
  let slotLengthMs = 1000;
  let epochLength = 432000;
  let magic: number | undefined;
  let fromGenesis = false;
  try {
    const genesis = await provider.get("genesis");
    if (Number(genesis?.slot_length) > 0) {
      slotLengthMs = Number(genesis.slot_length) * 1000;
      fromGenesis = true;
    }
    if (Number(genesis?.epoch_length) > 0) epochLength = Number(genesis.epoch_length);
    if (Number.isSafeInteger(genesis?.network_magic)) magic = genesis.network_magic;
  } catch {
    // No genesis endpoint: measure the slot length from two blocks below.
  }
  const block = await provider.get("blocks/latest");
  const slot = Number(block?.slot);
  const time = Number(block?.time);
  const height = Number(block?.height);
  if (!Number.isFinite(slot) || !Number.isFinite(time)) {
    throw new Error("The devnet returned no latest block to derive its slot timing");
  }
  if (!fromGenesis && height > 10) {
    try {
      const earlier = await provider.get(`blocks/${height - 10}`);
      const dSlot = slot - Number(earlier?.slot);
      const dTime = time - Number(earlier?.time);
      if (dSlot > 0 && dTime > 0) slotLengthMs = Math.round((dTime * 1000) / dSlot);
    } catch {
      // keep 1 s slots
    }
  }
  return customNetwork({
    name: "devnet",
    magic,
    systemStart: time * 1000 - slot * slotLengthMs,
    slotLengthMs,
    epochLength,
  });
}

// ----------------------------------------------------------- deployments

/** Public facts about a deployment, committed for public networks. */
export type Deployment = {
  network: string;
  protocol: SettingsDeployment;
  /** The facility script's reference-script UTxO. */
  facilityRef?: { txHash: string; outputIndex: number };
  /** Derived, for reference (README, frontend). */
  scripts?: { protocolPolicy: string; facilityHash: string; facilityAddress: string };
  testToken?: { policyId: string; name: string; ticker: string };
  /** Deployment transactions: protocolLaunch, facilityScript, testTokenMint. */
  txs?: Record<string, string>;
};

/** Where a network's deployment lives: deployments/<network>.json. */
export function deploymentPath(env: Pick<BollardEnv, "network" | "provider">): string {
  const name = env.provider.kind === "yaci" ? "devnet" : env.network;
  return resolve(REPO_ROOT, "deployments", `${name}.json`);
}

/** The demo seeder's record next to a deployment: <network>-demo.json. */
export function demoRecordPath(env: Pick<BollardEnv, "network" | "provider">): string {
  return deploymentPath(env).replace(/\.json$/, "-demo.json");
}

export function loadDeployment(path: string): Deployment | null {
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, "utf-8")) as Deployment;
}

export function saveDeployment(deployment: Deployment, path: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(deployment, null, 2)}\n`);
}

/** A borrower's own wallet config (kept locally, gitignored). */
export function walletConfigPath(env: Pick<BollardEnv, "network" | "provider">): string {
  const name = env.provider.kind === "yaci" ? "devnet" : env.network;
  return resolve(REPO_ROOT, "off-chain", `.wallet-config.${name}.json`);
}

// ------------------------------------------------------- wallet + client

export async function createWalletFromEnv(env: BollardEnv): Promise<{
  wallet: MeshWallet;
  provider: ChainProvider;
}> {
  // One provider object for the wallet and the contracts: MeshWallet caches
  // its UTxOs through it, and a submit clears that cache.
  const provider = createProvider(env.provider);
  const wallet = new MeshWallet({
    networkId: env.networkId,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words: env.mnemonic },
  });
  await wallet.init();
  return { wallet, provider };
}

export async function createBollardFromEnv(env: BollardEnv, deployment: Deployment) {
  const { wallet, provider } = await createWalletFromEnv(env);
  const network = await resolveNetwork(env, provider);
  const bollard = new Bollard({
    provider,
    network,
    wallet,
    protocol: protocolRefFor(deployment.protocol, env.networkId),
    facilityRef: deployment.facilityRef,
  });
  return { bollard, wallet, provider, network };
}

// ----------------------------------------------------------------- waits

export { waitForTx, waitUntil } from "./wait.js";

/** On a local Yaci devnet, fund an address from its faucet (`ada` in ADA). */
export async function topupOnDevnet(
  provider: ChainProvider,
  address: string,
  ada: string,
  timeoutMs = 120_000,
): Promise<boolean> {
  if (!(provider instanceof YaciProvider)) return false;
  // The devnet faucet answers HTTP 500 "Topup failed" while its previous
  // top-up is still settling, so retry until it accepts.
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      await provider.addressTopup(address, ada);
      return true;
    } catch (e) {
      if (Date.now() > deadline) {
        throw new Error(`The devnet faucet refused ${ada} ADA for ${address}: ${JSON.stringify(e).slice(0, 300)}`);
      }
      await new Promise((r) => setTimeout(r, 3_000));
    }
  }
}
