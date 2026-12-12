// Every script a facility involves, rebuilt from public data. The facility
// script is shared; the wallet admin, smart wallet and covenant are derived
// from the facility's seed, so anyone can recompute (and so verify) them.

import {
  applyParamsToScript,
  deserializeAddress,
  type PlutusScript,
  resolveScriptHash,
  serializeAddressObj,
  serializePlutusScript,
} from "@meshsdk/core";
import {
  SETTINGS_TOKEN_NAME,
  smartWalletScript,
  type WalletDatum,
} from "@contracts-library/meshjs";
import { type Credential, credentialToData, facilityId, type OutRef } from "./codec.js";
import { type BollardCode, LANGUAGE_VERSION } from "./contract.js";

const v3 = (code: string): PlutusScript => ({ code, version: LANGUAGE_VERSION });

export const scriptHash = (s: PlutusScript): string => resolveScriptHash(s.code, s.version);

export const scriptAddress = (s: PlutusScript, networkId: number): string =>
  serializePlutusScript(s, undefined, networkId).address;

/** An enterprise address for a credential (where tagged refunds go). */
/** The payment credential of a bech32 address (checksum verified). */
export function paymentCredential(address: string): Credential {
  let parsed: ReturnType<typeof deserializeAddress>;
  try {
    parsed = deserializeAddress(address);
  } catch {
    throw new Error(`${address.slice(0, 20)}… is not a valid address`);
  }
  if (parsed.pubKeyHash) return { kind: "key", hash: parsed.pubKeyHash };
  if (parsed.scriptHash) return { kind: "script", hash: parsed.scriptHash };
  throw new Error(`${address.slice(0, 20)}… has no payment credential`);
}

/** The stake key hash of a bech32 address; null if it has none, or a script. */
export function stakeKeyHash(address: string): string | null {
  return deserializeAddress(address).stakeCredentialHash || null;
}

export function credentialAddress(c: Credential, networkId: number): string {
  return serializeAddressObj(
    {
      constructor: 0,
      fields: [
        { constructor: c.kind === "key" ? 0 : 1, fields: [{ bytes: c.hash }] },
        { constructor: 1, fields: [] },
      ],
    } as never,
    networkId,
  );
}

/** `facility(settings_policy, settings_token_name)`: mint policy and address. */
export function facilityScript(
  code: BollardCode,
  protocol: { policyId: string; tokenName: string },
): PlutusScript {
  return v3(applyParamsToScript(code.facility, [protocol.policyId, protocol.tokenName], "Mesh"));
}

export function walletAdminScript(code: BollardCode, facilityPolicy: string, id: string): PlutusScript {
  return v3(applyParamsToScript(code.walletAdmin, [facilityPolicy, id], "Mesh"));
}

export function covenantScript(
  code: BollardCode,
  walletHash: string,
  id: string,
  facilityPolicy: string,
): PlutusScript {
  return v3(
    applyParamsToScript(
      code.covenant,
      [credentialToData({ kind: "script", hash: walletHash }), id, facilityPolicy, id],
      "Mesh",
    ),
  );
}

export type FacilityScripts = {
  id: string;
  seed: OutRef;
  walletConfig: string;
  admin: PlutusScript;
  adminHash: string;
  wallet: PlutusScript;
  walletHash: string;
  /** The wallet's address: its script, staked with `walletStake` if set. */
  walletAddress: string;
  /** Stake key hash the wallet's address carries (null: unstaked). */
  walletStake: string | null;
  walletUnit: string;
  covenant: PlutusScript;
  covenantHash: string;
  /** The datum the wallet must hold: the covenant as its only spender. */
  walletDatum: WalletDatum;
};

/**
 * Rebuild a facility's per-facility scripts. `walletConfig` is the policy of
 * the borrower's wallet-config settings instance (members and threshold);
 * `walletStake` is the stake key hash in the facility datum, which the
 * wallet's address carries.
 */
export function facilityScripts(
  code: BollardCode,
  facilityPolicy: string,
  seed: OutRef,
  walletConfig: string,
  networkId: number,
  walletStake: string | null = null,
): FacilityScripts {
  const id = facilityId(seed);
  const admin = walletAdminScript(code, facilityPolicy, id);
  const adminHash = scriptHash(admin);
  const wallet = smartWalletScript({
    seedUtxo: seed,
    settingsPolicy: walletConfig,
    settingsTokenName: SETTINGS_TOKEN_NAME,
    walletTokenName: id,
    admin: { kind: "script", hash: adminHash },
  });
  const walletHash = scriptHash(wallet);
  const covenant = covenantScript(code, walletHash, id, facilityPolicy);
  const covenantHash = scriptHash(covenant);
  return {
    id,
    seed,
    walletConfig,
    admin,
    adminHash,
    wallet,
    walletHash,
    walletAddress: serializePlutusScript(wallet, walletStake ?? undefined, networkId, false).address,
    walletStake,
    walletUnit: walletHash + id,
    covenant,
    covenantHash,
    // The covenant is the wallet's only spender and only depositor: it runs on
    // every spend (the loan terms) and every deposit (only ADA and the loan
    // asset may enter).
    walletDatum: {
      spenders: [{ scriptHash: covenantHash, data: 0 }],
      depositors: [{ scriptHash: covenantHash, data: 0 }],
    },
  };
}
