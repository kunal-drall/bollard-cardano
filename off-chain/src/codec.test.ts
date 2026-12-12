import { serializeData } from "@meshsdk/core";
import { describe, expect, it } from "vitest";
import {
  decodeFacilityDatum,
  dueAt,
  type FacilityDatum,
  facilityDatumToData,
  facilityId,
  originationFee,
  outstanding,
  protocolParamsFromJson,
  protocolParamsToData,
} from "./codec.js";
import { deserializeDatum, pubKeyAddress, serializeAddressObj } from "@meshsdk/core";
import { credentialAddress } from "./scripts.js";

const datum: FacilityDatum = {
  borrower: { kind: "key", hash: "b0".repeat(28) },
  lender: { kind: "script", hash: "1e".repeat(28) },
  wallet: "ab".repeat(28),
  walletStake: "b5".repeat(28),
  seed: { txHash: "cd".repeat(32), outputIndex: 3 },
  walletConfig: "77".repeat(28),
  loanPolicy: "55".repeat(28),
  loanName: "74555344",
  principal: 1_000_000_000n,
  installment: 360_000_000n,
  installments: 3n,
  intervalMs: 2_592_000_000n,
  graceMs: 604_800_000n,
  payees: [{ kind: "key", hash: "9a".repeat(28) }],
  fundedAt: 1_765_400_000_000n,
  paid: 1n,
  status: "active",
  walletClosed: false,
};

describe("codec", () => {
  it("derives the facility id exactly as the validator does", () => {
    // Same vector as `facility_id_matches_off_chain_vector` in
    // on-chain/validators/facility_test.ak.
    const tx = "ab".repeat(32);
    expect(facilityId({ txHash: tx, outputIndex: 7 })).toBe(
      "ff2ffa1a997f44827ff071fcbe4be3f92883c4110d271d62c670461a357dec36",
    );
    expect(facilityId({ txHash: tx, outputIndex: 300 })).toBe(
      "98c4a4b5684c97aa8739d71fd193f330ad94f68c8690d72eb523eeba2f890fc0",
    );
  });

  it("round-trips the facility datum", () => {
    const cbor = serializeData(facilityDatumToData(datum), "Mesh");
    expect(decodeFacilityDatum(cbor)).toEqual(datum);
    const open = { ...datum, lender: null, walletStake: null, status: "open" as const, walletClosed: true };
    expect(decodeFacilityDatum(serializeData(facilityDatumToData(open), "Mesh"))).toEqual(open);
  });

  it("round-trips the protocol params, treasury address included", () => {
    const enterprise = credentialAddress({ kind: "key", hash: "9a".repeat(28) }, 0);
    const base = serializeAddressObj(pubKeyAddress("9a".repeat(28), "5e".repeat(28)), 0);
    for (const treasury of [enterprise, base]) {
      const params = { paused: true, feeBps: 50, treasury, minGraceMs: 86_400_000 };
      const json = deserializeDatum(serializeData(protocolParamsToData(params), "Mesh"));
      expect(protocolParamsFromJson(json, 0)).toEqual(params);
    }
  });

  it("caps the origination fee like the validator", () => {
    // On what is repaid: 3 × 360 = 1,080.
    const terms = { installment: 360n, installments: 3n };
    expect(originationFee(terms, 50)).toBe(5n);
    expect(originationFee(terms, 1_000)).toBe(21n); // capped at 2%
    expect(originationFee(terms, -5)).toBe(0n);
  });

  it("computes the schedule", () => {
    expect(dueAt(datum, 2n)).toBe(datum.fundedAt + 2n * datum.intervalMs);
    expect(outstanding(datum)).toBe(720_000_000n);
  });
});
