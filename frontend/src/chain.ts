// Chain access for the app: the deployment, a provider from the user's key,
// a Bollard client, and display helpers.

import {
  Bollard,
  type ChainProvider,
  devnetNetwork,
  type FacilityDatum,
  loanUnit,
  type NetworkInput,
  type OutRef,
  protocolRefFor,
  type SettingsDeployment,
} from "bollard-off-chain";
import { BlockfrostProvider, BrowserWallet, KoiosProvider, YaciProvider } from "bollard-off-chain/browser";
import { decodeAssetName } from "./format";

export type Deployment = {
  network: string;
  protocol: SettingsDeployment;
  facilityRef?: OutRef;
  scripts?: { protocolPolicy: string; facilityHash: string; facilityAddress: string };
  testToken?: { policyId: string; name: string; ticker: string };
};

export const NETWORK = (import.meta.env.VITE_NETWORK || "preprod") as "preprod" | "preview" | "devnet";
export const NETWORK_NAME = { preprod: "Preprod", preview: "Preview", devnet: "Devnet" }[NETWORK];

const deployments = import.meta.glob("../../deployments/*.json", {
  eager: true,
  import: "default",
}) as Record<string, Deployment>;

export const deployment: Deployment | null =
  deployments[`../../deployments/${NETWORK}.json`] ?? null;

// ------------------------------------------------------------- provider

export type ProviderKey = { kind: "blockfrost" | "demeter" | "koios"; key: string };

/**
 * A Demeter Blockfrost port. Mesh sends no header when given a URL, so the
 * key goes in the host name, which Demeter also accepts: it must be one
 * hostname label (Demeter's keys are lowercase bech32).
 */
export const isDemeterKey = (key: string) => /^[a-z0-9][a-z0-9_-]{7,62}$/.test(key);
const demeterUrl = (key: string) => `https://${key}.cardano-${NETWORK}.blockfrost-m1.dmtr.host`;
/**
 * Where the app reads the chain: a provider key the user holds, a
 * Blockfrost-compatible proxy hosted with the app (it holds the key on the
 * server), or a local devnet's Blockfrost-compatible API.
 */
export type Source = ProviderKey | { kind: "hosted" | "devnet"; url: string };

const STORAGE_KEY = `bollard.providerKey.${NETWORK}`;
/** Set by the hosted build, e.g. /api/blockfrost. */
const HOSTED_URL = (import.meta.env.VITE_CHAIN_PROXY ?? "").trim().replace(/\/+$/, "");
/** A devnet's Yaci Store API, proxied by the Vite server (see vite.config.ts). */
const DEVNET_URL = (import.meta.env.VITE_YACI_URL || "/yaci/api/v1/").trim();

/** A source fixed by the build: the devnet, or a key in the environment. */
export function fixedSource(): Source | null {
  if (NETWORK === "devnet") return { kind: "devnet", url: DEVNET_URL };
  return envProviderKey();
}

export const hasHostedSource = HOSTED_URL !== "";

/** The hosted proxy, if this build has one and it answers. */
export async function hostedSource(): Promise<Source | null> {
  if (!HOSTED_URL) return null;
  try {
    const res = await fetch(`${HOSTED_URL}/health`, { signal: AbortSignal.timeout(10_000) });
    return res.ok ? { kind: "hosted", url: HOSTED_URL } : null;
  } catch {
    return null;
  }
}

export function envProviderKey(): ProviderKey | null {
  const blockfrost = (import.meta.env.VITE_BLOCKFROST_PROJECT_ID ?? "").trim();
  if (blockfrost) return { kind: "blockfrost", key: blockfrost };
  const demeter = (import.meta.env.VITE_DEMETER_API_KEY ?? "").trim();
  if (demeter) return { kind: "demeter", key: demeter };
  const koios = (import.meta.env.VITE_KOIOS_API_KEY ?? "").trim();
  if (koios) return { kind: "koios", key: koios };
  return null;
}

export function storedProviderKey(): ProviderKey | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    const stored = raw ? (JSON.parse(raw) as ProviderKey) : null;
    return stored?.kind === "demeter" && !isDemeterKey(stored.key) ? null : stored;
  } catch {
    return null;
  }
}

export function storeProviderKey(key: ProviderKey | null): void {
  try {
    if (key) localStorage.setItem(STORAGE_KEY, JSON.stringify(key));
    else localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Storage unavailable (private mode): the key lasts for this session only.
  }
}

export function makeProvider(s: Source): ChainProvider {
  switch (s.kind) {
    case "blockfrost":
      return new BlockfrostProvider(s.key);
    case "demeter":
      return new BlockfrostProvider(demeterUrl(s.key));
    case "koios":
      return new KoiosProvider(NETWORK === "preview" ? "preview" : "preprod", s.key);
    case "hosted":
      return new BlockfrostProvider(s.url);
    case "devnet":
      return new YaciProvider(s.url);
  }
}

/** The network to build for: a public one by name, or a devnet's own slot clock. */
export async function networkFor(provider: ChainProvider): Promise<NetworkInput> {
  return NETWORK === "devnet" ? devnetNetwork(provider) : NETWORK;
}

export function makeClient(provider: ChainProvider, network: NetworkInput, wallet?: BrowserWallet): Bollard {
  if (!deployment) throw new Error("No deployment");
  return new Bollard({
    provider,
    network,
    wallet,
    protocol: protocolRefFor(deployment.protocol, 0),
    facilityRef: deployment.facilityRef,
  });
}

// --------------------------------------------------------- wallet config

/** The borrower's wallet-config policy, remembered per key in this browser. */
export function walletConfigFor(keyHash: string): string | null {
  try {
    return localStorage.getItem(`bollard.walletConfig.${NETWORK}.${keyHash}`);
  } catch {
    return null;
  }
}

export function rememberWalletConfig(keyHash: string, policy: string): void {
  try {
    localStorage.setItem(`bollard.walletConfig.${NETWORK}.${keyHash}`, policy);
  } catch {
    // ignore
  }
}

// --------------------------------------------------------------- display

export * from "./format";

export function assetLabel(d: Pick<FacilityDatum, "loanPolicy" | "loanName">): string {
  if (d.loanPolicy === "") return "ADA";
  if (deployment?.testToken && d.loanPolicy === deployment.testToken.policyId) {
    return deployment.testToken.ticker;
  }
  return decodeAssetName(d.loanName) ?? `${d.loanPolicy.slice(0, 8)}…`;
}

/** An explorer link, or null on a devnet, which has none. */
export function explorerTx(hash: string): string | null {
  return NETWORK === "devnet" ? null : `https://${NETWORK}.cardanoscan.io/transaction/${hash}`;
}

export function explorerAddress(address: string): string | null {
  return NETWORK === "devnet" ? null : `https://${NETWORK}.cardanoscan.io/address/${address}`;
}

export { loanUnit };
