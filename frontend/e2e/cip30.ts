// A CIP-30 wallet for browser tests. The page gets a standard
// window.cardano.bollardtest; every call crosses to this Node process, where a
// MeshWallet holds the keys, signs (returning only its vkey witnesses, as
// CIP-30 specifies) and submits. The app talks to it exactly as it talks to
// Eternl or Lace, so a test drives the real connect, sign and submit paths.

import type { BrowserContext } from "@playwright/test";
import { CachedFetcher, type ChainProvider, MeshWallet } from "bollard-off-chain/node";

export const TEST_WALLET_NAME = "Bollard test wallet";

export type TestWallet = {
  wallet: MeshWallet;
  provider: ChainProvider;
  address: string;
  /** Every transaction the page asked this wallet to sign. */
  signed: string[];
};

export async function newTestWallet(provider: ChainProvider): Promise<TestWallet> {
  const brewed = MeshWallet.brew();
  const words = Array.isArray(brewed) ? brewed : brewed.split(" ");
  const wallet = new MeshWallet({
    networkId: 0,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words },
  });
  await wallet.init();
  return { wallet, provider, address: await wallet.getChangeAddress(), signed: [] };
}

/** Install `w` as a CIP-30 wallet in every page this context opens. */
export async function installWallet(context: BrowserContext, w: TestWallet): Promise<void> {
  // The page submits through its own provider, so this process never sees
  // those submissions: forget the provider's briefly cached UTxOs (10 s, ten
  // devnet blocks) before every answer, as an extension wallet tracks its own.
  const fresh = () => CachedFetcher.wrap(w.provider).clearVolatile();
  const api: Record<string, (...args: never[]) => Promise<unknown>> = {
    getNetworkId: async () => 0,
    getUtxos: async () => (fresh(), w.wallet.getUtxosHex()),
    getCollateral: async () => (fresh(), w.wallet.getCollateralHex()),
    getUsedAddresses: async () => w.wallet.getUsedAddressesHex(),
    getUnusedAddresses: async () => w.wallet.getUnusedAddressesHex(),
    getChangeAddress: async () => w.wallet.getChangeAddressHex(),
    getRewardAddresses: async () => w.wallet.getRewardAddressesHex(),
    signTx: async (tx: string, partialSign: boolean) => {
      w.signed.push(tx);
      return w.wallet.signTx(tx, partialSign, false);
    },
    // Through the wallet, so its provider forgets the UTxOs this spends.
    submitTx: async (tx: string) => w.wallet.submitTx(tx),
  };
  await context.exposeFunction("__bollardTestWallet", async (method: string, args: never[]) => {
    const call = api[method];
    if (!call) throw new Error(`The test wallet does not implement ${method}`);
    return call(...args);
  });
  await context.addInitScript(inject, TEST_WALLET_NAME);
}

// Runs in the page before the app loads.
function inject(name: string) {
  const call = (method: string, ...args: unknown[]) =>
    (window as unknown as { __bollardTestWallet: (m: string, a: unknown[]) => Promise<unknown> }).__bollardTestWallet(method, args);
  const api = {
    getNetworkId: () => call("getNetworkId"),
    getUtxos: () => call("getUtxos"),
    getCollateral: () => call("getCollateral"),
    getBalance: () => call("getBalance"),
    getUsedAddresses: () => call("getUsedAddresses"),
    getUnusedAddresses: () => call("getUnusedAddresses"),
    getChangeAddress: () => call("getChangeAddress"),
    getRewardAddresses: () => call("getRewardAddresses"),
    signTx: (tx: string, partialSign?: boolean) => call("signTx", tx, !!partialSign),
    signData: () => Promise.reject({ code: -1, info: "The test wallet does not sign data" }),
    submitTx: (tx: string) => call("submitTx", tx),
    getExtensions: () => Promise.resolve([]),
    experimental: { getCollateral: () => call("getCollateral") },
  };
  const w = window as unknown as { cardano?: Record<string, unknown> };
  w.cardano = w.cardano ?? {};
  w.cardano.bollardtest = {
    name,
    apiVersion: "1.0.0",
    icon: "data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'><rect width='16' height='16' rx='4' fill='%23c6f432'/></svg>",
    supportedExtensions: [],
    isEnabled: () => Promise.resolve(true),
    enable: () => Promise.resolve(api),
  };
}
