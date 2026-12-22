/**
 * The item id (contract section 2): UUID version 4 from a cryptographically
 * secure random source, lowercase with hyphens, 36 characters.
 */

const HEX = "0123456789abcdef";

/** A random UUID version 4, lowercase with hyphens, 36 characters. Throws when the random source fails: a caller must not go on without an id (ruling of 22 Dec 2026 — a fixed fallback id could be given to two notes). */
export function randomUuid(): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  bytes[6] = (bytes[6] & 0x0f) | 0x40; // version 4
  bytes[8] = (bytes[8] & 0x3f) | 0x80; // variant 10x
  let hex = "";
  for (let i = 0; i < 16; i++) {
    hex += HEX[bytes[i] >> 4] + HEX[bytes[i] & 0x0f];
  }
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}
