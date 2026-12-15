/**
 * Share-link fragments (spec: docs/e2ee-dxe1.md, section 6).
 * The data key rides after `#`, which browsers never send to a server.
 */

import { b64urlDecode, b64urlEncode } from "./bytes.ts";
import { CryptoError } from "./errors.ts";

const KEY_LEN = 32;
const KEY_PREFIX = "key=";

/** The fragment text for a data key: `key=<base64url>` (43 characters for a 32-byte key). */
export function dataKeyToFragment(dataKey: Uint8Array): string {
  return KEY_PREFIX + b64urlEncode(dataKey);
}

/** Append or replace the `#key=...` fragment of a URL; the key must be 32 bytes. */
export function withKeyFragment(url: string, dataKey: Uint8Array): string {
  if (dataKey.length !== KEY_LEN) throw new CryptoError("BAD_FORMAT");
  return stripFragment(url) + "#" + dataKeyToFragment(dataKey);
}

/**
 * Read a data key from `#key=...` or `key=...`. Returns the 32 bytes, or null when the
 * fragment is absent or does not decode to exactly 32 bytes.
 */
export function parseKeyFragment(hash: string): Uint8Array | null {
  const text = hash.startsWith("#") ? hash.slice(1) : hash;
  for (const part of text.split("&")) {
    if (!part.startsWith(KEY_PREFIX)) continue;
    const value = part.slice(KEY_PREFIX.length);
    try {
      const key = b64urlDecode(value);
      return key.length === KEY_LEN ? key : null;
    } catch (error) {
      if (error instanceof CryptoError) return null;
      throw error;
    }
  }
  return null;
}

/** The URL without any fragment, for showing or logging an address. */
export function stripFragment(url: string): string {
  const hashIndex = url.indexOf("#");
  return hashIndex >= 0 ? url.slice(0, hashIndex) : url;
}
