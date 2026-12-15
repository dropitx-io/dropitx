/**
 * Byte and text encodings for the DXE1 envelope.
 * Spec: docs/e2ee-dxe1.md, section 3 (base64url, hex, UTF-8) and section 8.
 */

import { CryptoError } from "./errors.ts";

/** A deterministic or random byte source: returns exactly n bytes. */
export type Rng = (n: number) => Uint8Array;

/** base64url per RFC 4648 section 5, without `=` padding. */
export function b64urlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * Strict canonical base64url decode: rejects `=`, whitespace, any character outside
 * A-Z a-z 0-9 - _, a length of 4k+1, and non-canonical trailing bits (re-encoding the
 * decoded bytes must reproduce the input; four spellings of one key must not all open it).
 */
export function b64urlDecode(text: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) throw new CryptoError("BAD_FORMAT");
  if (text.length % 4 === 1) throw new CryptoError("BAD_FORMAT");
  const b64 = text.replace(/-/g, "+").replace(/_/g, "/");
  const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
  let binary: string;
  try {
    binary = atob(padded);
  } catch {
    throw new CryptoError("BAD_FORMAT");
  }
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  if (b64urlEncode(out) !== text) throw new CryptoError("BAD_FORMAT");
  return out;
}

/** Lower-case hex encoding. */
export function hexEncode(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, "0");
  return out;
}

/** Hex decode; accepts lower and upper case, requires pairs of digits. */
export function hexDecode(text: string): Uint8Array {
  if (text.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(text)) throw new CryptoError("BAD_FORMAT");
  const out = new Uint8Array(text.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(text.slice(2 * i, 2 * i + 2), 16);
  return out;
}

/** UTF-8 encode. */
export function utf8Encode(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

/** Strict UTF-8 decode: throws on bytes that are not well-formed UTF-8. */
export function utf8Decode(bytes: Uint8Array): string {
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

/** Join byte arrays into one fresh array. */
export function concatBytes(...parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const part of parts) total += part.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** Constant-shape comparison of two byte arrays. */
export function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

/** Zero every byte of an array holding key material the caller is done with. */
export function wipe(bytes: Uint8Array): void {
  bytes.fill(0);
}
