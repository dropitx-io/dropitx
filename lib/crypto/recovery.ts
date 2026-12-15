/**
 * Recovery codes: Crockford base32 of a 15-byte secret (spec: docs/e2ee-dxe1.md, section 3).
 * 24 symbols, six groups of four: XXXX-XXXX-XXXX-XXXX-XXXX-XXXX.
 */

import { CryptoError } from "./errors.ts";

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"; // no I, L, O, U
const SECRET_LEN = 15; // 120 bits
const SYMBOLS = 24; // 24 * 5 bits = 120 bits

/** Encode a 15-byte recovery secret as a grouped recovery code. */
export function recoveryCodeFromSecret(secret: Uint8Array): string {
  if (secret.length !== SECRET_LEN) throw new CryptoError("BAD_FORMAT");
  let n = BigInt(0);
  for (let i = 0; i < secret.length; i++) n = (n << BigInt(8)) | BigInt(secret[i]);
  const symbols: string[] = [];
  for (let i = 0; i < SYMBOLS; i++) {
    const shift = BigInt(5 * (SYMBOLS - 1 - i));
    symbols.push(ALPHABET[Number((n >> shift) & BigInt(31))]);
  }
  const groups: string[] = [];
  for (let g = 0; g < SYMBOLS / 4; g++) groups.push(symbols.slice(g * 4, g * 4 + 4).join(""));
  return groups.join("-");
}

/**
 * Decode a recovery code to its 15-byte secret. Drops spaces and hyphens, upper-cases,
 * maps O -> 0 and I, L -> 1, then requires exactly 24 alphabet symbols.
 */
export function recoverySecretFromCode(code: string): Uint8Array {
  const cleaned = code
    .replace(/\s+/g, "")
    .replace(/-/g, "")
    .toUpperCase()
    .replace(/O/g, "0")
    .replace(/[IL]/g, "1");
  if (cleaned.length !== SYMBOLS) throw new CryptoError("BAD_FORMAT");
  let n = BigInt(0);
  for (const symbol of cleaned) {
    const index = ALPHABET.indexOf(symbol);
    if (index < 0) throw new CryptoError("BAD_FORMAT");
    n = (n << BigInt(5)) | BigInt(index);
  }
  const out = new Uint8Array(SECRET_LEN);
  for (let i = SECRET_LEN - 1; i >= 0; i--) {
    out[i] = Number(n & BigInt(255));
    n >>= BigInt(8);
  }
  return out;
}
