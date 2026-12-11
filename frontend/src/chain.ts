// Chain access for the app: the deployment, a provider from the user's key,
// a Bollard client, and display helpers.

import {
  Bollard,
  type ChainProvider,
  type FacilityDatum,
  loanUnit,
  type OutRef,
  protocolRefFor,
  type SettingsDeployment,
} from "bollard-off-chain";
import { BlockfrostProvider, BrowserWallet, KoiosProvider } from "bollard-off-chain/browser";
import { decodeAssetName } from "./format";

export type Deployment = {
  network: string;
  protocol: SettingsDeployment;
  facilityRef?: OutRef;
  scripts?: { protocolPolicy: string; facilityHash: string; facilityAddress: string };
  testToken?: { policyId: string; name: string; ticker: string };
};

export const NETWORK = (import.meta.env.VITE_NETWORK || "preprod") as "preprod" | "preview";

const deployments = import.meta.glob("../../deployments/*.json", {
  eager: true,
  import: "default",
}) as Record<string, Deployment>;

export const deployment: Deployment | null =
  deployments[`../../deployments/${NETWORK}.json`] ?? null;

// ------------------------------------------------------------- provider

export type ProviderKey = { kind: "blockfrost" | "koios"; key: string };

const STORAGE_KEY = `bollard.providerKey.${NETWORK}`;

export function envProviderKey(): ProviderKey | null {
  const blockfrost = (import.meta.env.VITE_BLOCKFROST_PROJECT_ID ?? "").trim();
  if (blockfrost) return { kind: "blockfrost", key: blockfrost };
  const koios = (import.meta.env.VITE_KOIOS_API_KEY ?? "").trim();
  if (koios) return { kind: "koios", key: koios };
  return null;
}

export function storedProviderKey(): ProviderKey | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? (JSON.parse(raw) as ProviderKey) : null;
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

export function makeProvider(k: ProviderKey): ChainProvider {
  return k.kind === "blockfrost" ? new BlockfrostProvider(k.key) : new KoiosProvider(NETWORK, k.key);
}

export function makeClient(provider: ChainProvider, wallet?: BrowserWallet): Bollard {
  if (!deployment) throw new Error("No deployment");
  return new Bollard({
    provider,
    network: NETWORK,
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

export function explorerTx(hash: string): string {
  return `https://${NETWORK}.cardanoscan.io/transaction/${hash}`;
}

export function explorerAddress(address: string): string {
  return `https://${NETWORK}.cardanoscan.io/address/${address}`;
}

export { loanUnit };
