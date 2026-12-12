import { describe, expect, it } from "vitest";
import {
  credentialLabel,
  decodeAssetName,
  explainError,
  formatAmount,
  formatDuration,
  parseAmount,
  shortHash,
  stakeLabel,
} from "./format";

describe("amounts", () => {
  it("formats smallest units with grouping and trimmed decimals", () => {
    expect(formatAmount(0n)).toBe("0");
    expect(formatAmount(1_000_000n)).toBe("1");
    expect(formatAmount(1_234_500_000n)).toBe("1,234.5");
    expect(formatAmount(1n)).toBe("0.000001");
    expect(formatAmount(-350_000_000n)).toBe("−350");
  });

  it("parses what people type", () => {
    expect(parseAmount("350")).toBe(350_000_000n);
    expect(parseAmount(" 1,000.25 ")).toBe(1_000_250_000n);
    expect(parseAmount("0.000001")).toBe(1n);
  });

  it("rejects amounts the chain would refuse", () => {
    expect(() => parseAmount("0")).toThrow(/more than 0/);
    expect(() => parseAmount("0.0000001")).toThrow(/decimals/);
    expect(() => parseAmount("-5")).toThrow(/not an amount/);
    expect(() => parseAmount("1e6")).toThrow(/not an amount/);
    expect(() => parseAmount("")).toThrow(/not an amount/);
  });

  it("round-trips", () => {
    for (const v of [1n, 999_999n, 1_000_000n, 123_456_789_012n]) {
      expect(parseAmount(formatAmount(v))).toBe(v);
    }
  });
});

describe("durations", () => {
  it("uses the largest whole unit", () => {
    expect(formatDuration(86_400_000n)).toBe("1 day");
    expect(formatDuration(14n * 86_400_000n)).toBe("14 days");
    expect(formatDuration(3_600_000n)).toBe("1 hour");
    expect(formatDuration(240_000n)).toBe("4 minutes");
    expect(formatDuration(90_000n)).toBe("90 seconds");
    expect(formatDuration(1_000n)).toBe("1 second");
  });
});

describe("names", () => {
  it("decodes UTF-8 asset names and refuses binary ones", () => {
    expect(decodeAssetName("74555344")).toBe("tUSD");
    expect(decodeAssetName("ff00")).toBeNull();
    expect(decodeAssetName("")).toBeNull();
    expect(decodeAssetName("abc")).toBeNull();
  });

  it("shortens hashes and labels credentials", () => {
    const hash = "ab".repeat(28);
    expect(shortHash(hash)).toBe("ababab…ababab");
    expect(shortHash("abc")).toBe("abc");
    expect(credentialLabel({ kind: "key", hash }, hash)).toBe("You");
    expect(stakeLabel(null, hash)).toBe("None: the wallet is not staked");
    expect(stakeLabel(hash, hash)).toMatch(/^Yours/);
    expect(stakeLabel(hash, null)).toBe(`Stake key ${shortHash(hash)}, chosen by the borrower`);
    expect(credentialLabel({ kind: "script", hash })).toBe("Script ababab…ababab");
  });
});

describe("errors", () => {
  it("explains the failures people hit", () => {
    expect(explainError(new Error("Tx script evaluation failed: covenant"))).toMatch(/rejected this transaction/);
    expect(explainError({ code: 2, info: "user declined to sign tx" })).toBe("you declined to sign");
    expect(explainError({ code: 2, info: "something else" })).toBe("you declined to sign");
    // A node refusing the transaction is not the user declining.
    expect(explainError(new Error("The submitter refused the transaction: BadInputsUTxO"))).toMatch(
      /^the network refused the transaction.*BadInputsUTxO/,
    );
    expect(explainError(new Error("No collateral found"))).toMatch(/collateral/);
    expect(explainError(new Error("UTxO Balance Insufficient"))).toMatch(/enough test ADA/);
    expect(explainError(new Error("timed out waiting for abc"))).toMatch(/explorer/);
  });

  it("passes other messages through, shortened", () => {
    expect(explainError(new Error("boom"))).toBe("boom");
    expect(explainError("x".repeat(300))).toHaveLength(241);
  });
});
