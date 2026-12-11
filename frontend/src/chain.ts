// Chain access for the app: the deployment, a provider from the user's key,
// a Bollard client, and display helpers.

import {
  Bollard,
  type ChainProvider,
  type Credential,
  type FacilityDatum,
  loanUnit,
  type OutRef,
  protocolRefFor,
  type SettingsDeployment,
} from "bollard-off-chain";
import { BlockfrostProvider, BrowserWallet, KoiosProvider } from "bollard-off-chain/browser";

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

export const DECIMALS = 6;

export function assetLabel(d: Pick<FacilityDatum, "loanPolicy" | "loanName">): string {
  if (d.loanPolicy === "") return "ADA";
  if (deployment?.testToken && d.loanPolicy === deployment.testToken.policyId) {
    return deployment.testToken.ticker;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(
      Uint8Array.from(d.loanName.match(/../g) ?? [], (h) => parseInt(h, 16)),
    );
  } catch {
    return `${d.loanPolicy.slice(0, 8)}…`;
  }
}

export function formatAmount(units: bigint): string {
  const neg = units < 0n;
  const v = neg ? -units : units;
  const whole = v / 10n ** BigInt(DECIMALS);
  const frac = (v % 10n ** BigInt(DECIMALS)).toString().padStart(DECIMALS, "0").replace(/0+$/, "");
  const w = whole.toLocaleString("en-US");
  return `${neg ? "−" : ""}${w}${frac ? `.${frac}` : ""}`;
}

export function parseAmount(text: string): bigint {
  const t = text.trim().replace(/,/g, "");
  if (!/^\d+(\.\d+)?$/.test(t)) throw new Error(`"${text}" is not an amount`);
  const [w, f = ""] = t.split(".");
  if (f.length > DECIMALS) throw new Error(`At most ${DECIMALS} decimals`);
  return BigInt(w!) * 10n ** BigInt(DECIMALS) + BigInt(f.padEnd(DECIMALS, "0"));
}

export function formatDuration(ms: bigint): string {
  const s = Number(ms) / 1000;
  if (s % 86_400 === 0) return `${s / 86_400} day${s === 86_400 ? "" : "s"}`;
  if (s % 3_600 === 0) return `${s / 3_600} hour${s === 3_600 ? "" : "s"}`;
  if (s % 60 === 0) return `${s / 60} minute${s === 60 ? "" : "s"}`;
  return `${s} seconds`;
}

/** A point in time, e.g. "31 Dec 2026, 13:55" (local time). */
export function formatTime(ms: number): string {
  return new Date(ms).toLocaleString("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function shortHash(h: string, n = 6): string {
  return h.length <= n * 2 + 1 ? h : `${h.slice(0, n)}…${h.slice(-n)}`;
}

export function credentialLabel(c: Credential, me?: string): string {
  if (me && c.kind === "key" && c.hash === me) return "You";
  return `${c.kind === "key" ? "Key" : "Script"} ${shortHash(c.hash)}`;
}

export function explorerTx(hash: string): string {
  return `https://${NETWORK}.cardanoscan.io/transaction/${hash}`;
}

export function explorerAddress(address: string): string {
  return `https://${NETWORK}.cardanoscan.io/address/${address}`;
}

export { loanUnit };
