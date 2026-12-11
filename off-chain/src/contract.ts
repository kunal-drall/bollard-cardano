// The compiled validators, read from the blueprint the on-chain build writes
// (../blueprint/plutus.json), bundled into this package by
// scripts/bundle-blueprint.mjs so a browser build carries them too.

import type { IFetcher, ISubmitter, UTxO } from "@meshsdk/core";
import { bundledBlueprint } from "./blueprint.generated.js";

export const LANGUAGE_VERSION = "V3" as const;

export type Blueprint = {
  validators: { title: string; compiledCode: string; [key: string]: unknown }[];
  [key: string]: unknown;
};

/** Unparameterized compiled code of Bollard's three validators. */
export type BollardCode = {
  facility: string;
  walletAdmin: string;
  covenant: string;
};

/** A deployed settings instance, located by its NFT. */
export type SettingsRef = {
  policyId: string;
  tokenName: string;
  address: string;
};

export type ChainProvider = IFetcher & ISubmitter;

export function findValidator(blueprint: Blueprint, suffix: string): string {
  const validator = blueprint.validators.find(
    (v) => v.title === suffix || v.title.endsWith(`.${suffix}`),
  );
  if (!validator) {
    const known = blueprint.validators.map((v) => v.title).join(", ");
    throw new Error(`Validator "${suffix}" not found in blueprint. Available: ${known}`);
  }
  return validator.compiledCode;
}

export function bollardCode(blueprint: Blueprint): BollardCode {
  return {
    facility: findValidator(blueprint, "facility.spend"),
    walletAdmin: findValidator(blueprint, "wallet_admin.withdraw"),
    covenant: findValidator(blueprint, "covenant.withdraw"),
  };
}

export { bundledBlueprint };

export function hasBundledBlueprint(): boolean {
  return bundledBlueprint !== null;
}

export function getBundledCode(): BollardCode {
  if (bundledBlueprint === null) {
    throw new Error(
      "No blueprint was bundled into this build. Build the on-chain component " +
        "(its `just build` writes ../blueprint/plutus.json), then run the " +
        "off-chain `just build`.",
    );
  }
  return bollardCode(bundledBlueprint);
}

/** The UTxO holding a settings NFT (with its datum), if any. */
export async function findSettingsUtxo(
  fetcher: IFetcher,
  settings: SettingsRef,
): Promise<UTxO | undefined> {
  const utxos = await fetcher.fetchAddressUTxOs(
    settings.address,
    settings.policyId + settings.tokenName,
  );
  return utxos.find((u) => u.output.plutusData !== undefined);
}
