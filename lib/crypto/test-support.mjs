// Shared test support for the DXE1 tests: the golden vectors and a replayable random source.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { hexDecode } from "./bytes.ts";

export { b64urlDecode, b64urlEncode, hexDecode, hexEncode } from "./bytes.ts";

/** The golden vectors, produced by the independent Python reference. */
export function loadVectors() {
  const path = fileURLToPath(new URL("./dxe1-vectors.json", import.meta.url));
  return JSON.parse(readFileSync(path, "utf8"));
}

/**
 * A random source that replays a recorded hex stream in draw order, failing when exhausted.
 * Used to pin the draw order of createAccount, encryptItem and wrapItemKey.
 */
export function streamRng(hex) {
  const bytes = hexDecode(hex);
  let position = 0;
  return (n) => {
    if (position + n > bytes.length) throw new Error(`rng stream exhausted: asked ${n} at offset ${position}`);
    const out = bytes.slice(position, position + n);
    position += n;
    return out;
  };
}

/** Assert that the stream has been consumed to its end (no extra draws happened). */
export function assertStreamConsumed(rng, hex) {
  const total = hex.length / 2;
  let consumed;
  try {
    rng(1);
    consumed = "not exhausted";
  } catch {
    consumed = "exhausted";
  }
  assert.equal(consumed, "exhausted", `expected the rng stream (${total} bytes) to be fully consumed`);
}

import assert from "node:assert/strict";
