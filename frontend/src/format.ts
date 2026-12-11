// Display and input helpers with no chain dependencies (unit-tested in
// format.test.ts).

import type { Credential } from "bollard-off-chain";

/** Decimals shown for every loan asset: ADA and the test stablecoin use 6. */
export const DECIMALS = 6;

const SCALE = 10n ** BigInt(DECIMALS);

/** A hex asset name as UTF-8 text, or null when it is not valid UTF-8. */
export function decodeAssetName(hex: string): string | null {
  if (hex === "" || hex.length % 2 !== 0 || !/^[0-9a-f]*$/i.test(hex)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(
      Uint8Array.from(hex.match(/../g)!, (h) => parseInt(h, 16)),
    );
  } catch {
    return null;
  }
}

/** Smallest units as a decimal amount: 1234500000n → "1,234.5". */
export function formatAmount(units: bigint): string {
  const neg = units < 0n;
  const v = neg ? -units : units;
  const frac = (v % SCALE).toString().padStart(DECIMALS, "0").replace(/0+$/, "");
  return `${neg ? "−" : ""}${(v / SCALE).toLocaleString("en-US")}${frac ? `.${frac}` : ""}`;
}

/** A positive decimal amount typed by a person, in smallest units. */
export function parseAmount(text: string): bigint {
  const t = text.trim().replace(/,/g, "");
  if (!/^\d+(\.\d+)?$/.test(t)) throw new Error(`"${text.trim()}" is not an amount`);
  const [w, f = ""] = t.split(".");
  if (f.length > DECIMALS) throw new Error(`Use at most ${DECIMALS} decimals`);
  const units = BigInt(w!) * SCALE + BigInt(f.padEnd(DECIMALS, "0"));
  if (units === 0n) throw new Error("The amount must be more than 0");
  return units;
}

/** A whole number of minutes, hours or days in words: 86400000n → "1 day". */
export function formatDuration(ms: bigint): string {
  const s = Number(ms) / 1000;
  const unit = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
  if (s > 0 && s % 86_400 === 0) return unit(s / 86_400, "day");
  if (s > 0 && s % 3_600 === 0) return unit(s / 3_600, "hour");
  if (s > 0 && s % 60 === 0) return unit(s / 60, "minute");
  return unit(s, "second");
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
