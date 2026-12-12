// Plutus data for Bollard's on-chain types (on-chain/lib/bollard/types.ak).
// Every encoder here has a decoder, and the unit tests check the round trip
// and the facility-id test vector shared with the Aiken tests.

import {
  type Data,
  deserializeDatum,
  mBool,
  mConStr,
  mConStr0,
  mConStr1,
  mOutputReference,
  resolveDataHash,
  serializeAddressObj,
} from "@meshsdk/core";
import { addressToData, type Credential } from "@contracts-library/meshjs";

export type { Credential };

export type OutRef = { txHash: string; outputIndex: number };

export type Status = "open" | "active" | "repaid" | "defaulted";
const STATUSES: readonly Status[] = ["open", "active", "repaid", "defaulted"];

/** Mirror of `FacilityDatum`; amounts and times are bigints. */
export type FacilityDatum = {
  borrower: Credential;
  lender: Credential | null;
  wallet: string;
  /** Stake key hash the wallet's address carries; null for an unstaked wallet. */
  walletStake: string | null;
  seed: OutRef;
  walletConfig: string;
  loanPolicy: string;
  loanName: string;
  principal: bigint;
  installment: bigint;
  installments: bigint;
  intervalMs: bigint;
  graceMs: bigint;
  payees: Credential[];
  fundedAt: bigint;
  paid: bigint;
  status: Status;
  walletClosed: boolean;
};

/** Mirror of `Params` inside the protocol's `ProtocolSettings`. */
export type ProtocolParams = {
  paused: boolean;
  feeBps: number;
  /** Bech32 address that receives origination fees. */
  treasury: string;
  minGraceMs: number;
};

// ---------------------------------------------------------------- encoders

export function credentialToData(c: Credential): Data {
  return c.kind === "key" ? mConStr0([c.hash]) : mConStr1([c.hash]);
}

function optionToData<T>(value: T | null, f: (v: T) => Data): Data {
  return value === null ? mConStr1([]) : mConStr0([f(value)]);
}

export function facilityDatumToData(d: FacilityDatum): Data {
  return mConStr0([
    credentialToData(d.borrower),
    optionToData(d.lender, credentialToData),
    d.wallet,
    optionToData(d.walletStake, (k) => k),
    mOutputReference(d.seed.txHash, d.seed.outputIndex),
    d.walletConfig,
    d.loanPolicy,
    d.loanName,
    d.principal,
    d.installment,
    d.installments,
    d.intervalMs,
    d.graceMs,
    d.payees.map(credentialToData),
    d.fundedAt,
    d.paid,
    mConStr(STATUSES.indexOf(d.status), []),
    mBool(d.walletClosed),
  ]);
}

export function protocolParamsToData(p: ProtocolParams): Data {
  // `ProtocolSettings { params }`: settings_typed wants a one-field record.
  return mConStr0([
    mConStr0([mBool(p.paused), p.feeBps, addressToData(p.treasury), p.minGraceMs]),
  ]);
}

/** The facility id: blake2b-256 of the seed's CBOR, as on-chain. */
export function facilityId(seed: OutRef): string {
  return resolveDataHash(mOutputReference(seed.txHash, seed.outputIndex), "Mesh");
}

// --------------------------------------------------------------- redeemers

export const FacilityMint = {
  create: (seed: OutRef): Data =>
    mConStr0([mOutputReference(seed.txHash, seed.outputIndex)]),
  burn: (): Data => mConStr1([]),
};

export const FacilitySpend = {
  fund: (lender: Credential): Data => mConStr0([credentialToData(lender)]),
  repay: (): Data => mConStr(1, []),
  markDefault: (): Data => mConStr(2, []),
  foreclose: (): Data => mConStr(3, []),
  release: (): Data => mConStr(4, []),
  claim: (): Data => mConStr(5, []),
  finish: (): Data => mConStr(6, []),
  cancel: (): Data => mConStr(7, []),
};

// ---------------------------------------------------------------- decoders

/** Plutus data as `deserializeDatum` returns it (detailed-schema JSON). */
export type PlutusJson = {
  constructor?: number | bigint;
  fields?: PlutusJson[];
  int?: number | bigint;
  bytes?: string;
  list?: PlutusJson[];
};

function constr(j: PlutusJson | undefined, what: string): { ix: number; fields: PlutusJson[] } {
  if (j?.constructor === undefined || typeof j.constructor === "function") {
    throw new Error(`Expected a constructor for ${what}`);
  }
  return { ix: Number(j.constructor), fields: j.fields ?? [] };
}

function int(j: PlutusJson | undefined, what: string): bigint {
  if (j?.int === undefined) throw new Error(`Expected an integer for ${what}`);
  return BigInt(j.int);
}

function bytes(j: PlutusJson | undefined, what: string): string {
  if (j?.bytes === undefined) throw new Error(`Expected bytes for ${what}`);
  return j.bytes;
}

function list(j: PlutusJson | undefined, what: string): PlutusJson[] {
  if (j?.list === undefined) throw new Error(`Expected a list for ${what}`);
  return j.list;
}

function bool(j: PlutusJson | undefined, what: string): boolean {
  const { ix } = constr(j, what);
  if (ix !== 0 && ix !== 1) throw new Error(`Expected a Bool for ${what}`);
  return ix === 1;
}

export function credentialFromJson(j: PlutusJson | undefined): Credential {
  const { ix, fields } = constr(j, "credential");
  const hash = bytes(fields[0], "credential hash");
  if (ix === 0) return { kind: "key", hash };
  if (ix === 1) return { kind: "script", hash };
  throw new Error("Unknown credential constructor");
}

export function facilityDatumFromJson(j: PlutusJson): FacilityDatum {
  const { ix, fields: f } = constr(j, "FacilityDatum");
  if (ix !== 0 || f.length !== 18) throw new Error("Not a FacilityDatum");
  const lender = constr(f[1], "lender");
  const stake = constr(f[3], "wallet_stake");
  const seed = constr(f[4], "seed").fields;
  const status = STATUSES[constr(f[16], "status").ix];
  if (status === undefined) throw new Error("Unknown status");
  return {
    borrower: credentialFromJson(f[0]),
    lender: lender.ix === 0 ? credentialFromJson(lender.fields[0]) : null,
    wallet: bytes(f[2], "wallet"),
    walletStake: stake.ix === 0 ? bytes(stake.fields[0], "wallet_stake") : null,
    seed: {
      txHash: bytes(seed[0], "seed tx"),
      outputIndex: Number(int(seed[1], "seed index")),
    },
    walletConfig: bytes(f[5], "wallet_config"),
    loanPolicy: bytes(f[6], "loan_policy"),
    loanName: bytes(f[7], "loan_name"),
    principal: int(f[8], "principal"),
    installment: int(f[9], "installment"),
    installments: int(f[10], "installments"),
    intervalMs: int(f[11], "interval_ms"),
    graceMs: int(f[12], "grace_ms"),
    payees: list(f[13], "payees").map(credentialFromJson),
    fundedAt: int(f[14], "funded_at"),
    paid: int(f[15], "paid"),
    status,
    walletClosed: bool(f[17], "wallet_closed"),
  };
}

export function decodeFacilityDatum(cbor: string): FacilityDatum {
  return facilityDatumFromJson(deserializeDatum<PlutusJson>(cbor));
}

function addressFromJson(j: PlutusJson | undefined, networkId: number): string {
  const { fields } = constr(j, "address");
  const payment = credentialFromJson(fields[0]);
  const stakeOpt = constr(fields[1], "stake option");
  let stake: Credential | null = null;
  if (stakeOpt.ix === 0) {
    const inline = constr(stakeOpt.fields[0], "stake credential");
    if (inline.ix !== 0) throw new Error("Pointer stake credentials are not supported");
    stake = credentialFromJson(inline.fields[0]);
  }
  const cred = (c: Credential) =>
    c.kind === "key"
      ? { constructor: 0, fields: [{ bytes: c.hash }] }
      : { constructor: 1, fields: [{ bytes: c.hash }] };
  return serializeAddressObj(
    {
      constructor: 0,
      fields: [
        cred(payment),
        stake === null
          ? { constructor: 1, fields: [] }
          : { constructor: 0, fields: [{ constructor: 0, fields: [cred(stake)] }] },
      ],
    } as never,
    networkId,
  );
}

/** Decode the `current` value of the protocol settings datum. */
export function protocolParamsFromJson(j: PlutusJson, networkId: number): ProtocolParams {
  const outer = constr(j, "ProtocolSettings");
  const { fields: f } = constr(outer.fields[0], "Params");
  return {
    paused: bool(f[0], "paused"),
    feeBps: Number(int(f[1], "fee_bps")),
    treasury: addressFromJson(f[2], networkId),
    minGraceMs: Number(int(f[3], "min_grace_ms")),
  };
}

// -------------------------------------------------------------------- math

/** Same arithmetic as the validator. */
export const MAX_FEE_BPS = 200;

/** The most instalments a facility may have (the facility validator's cap). */
export const MAX_INSTALLMENTS = 1_000n;

/** The largest facility datum, in bytes (the facility validator's cap). */
export const MAX_DATUM_BYTES = 2_048;

/**
 * The protocol fee a lender's funding pays: basis points of what the facility
 * makes the borrower repay (instalments × instalment). The facility charges it
 * on that amount, not the stated principal, which could be understated.
 */
export function originationFee(
  terms: { installment: bigint; installments: bigint },
  feeBps: number,
): bigint {
  const bps = BigInt(Math.max(0, Math.min(feeBps, MAX_FEE_BPS)));
  return (terms.installments * terms.installment * bps) / 10_000n;
}

/** Due date (POSIX ms) of instalment `k`, 1-based. */
export function dueAt(d: FacilityDatum, k: bigint): bigint {
  return d.fundedAt + k * d.intervalMs;
}

export function outstanding(d: FacilityDatum): bigint {
  return (d.installments - d.paid) * d.installment;
}

export function loanUnit(d: Pick<FacilityDatum, "loanPolicy" | "loanName">): string {
  return d.loanPolicy === "" ? "lovelace" : d.loanPolicy + d.loanName;
}
