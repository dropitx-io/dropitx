// Spec section 9, items 2 and 7: round trips at boundary sizes, and determinism.
import { test } from "node:test";
import assert from "node:assert/strict";
import { streamRng } from "./test-support.mjs";
import {
  DEFAULT_CHUNK,
  MIN_CHUNK,
  encryptItem,
  decryptItem,
  equalBytes,
} from "./index.ts";

const META = { v: 1, name: "round.bin", mime: "application/octet-stream", kind: "binary" };

function content(size) {
  const out = new Uint8Array(size);
  for (let i = 0; i < size; i++) out[i] = (i * 7 + Math.floor(i / 251)) % 251;
  return out;
}

test("round trip at 0, 1, 2, 1023, 1024, 1025 and 5000 bytes with chunk size 1024", async () => {
  for (const size of [0, 1, 2, 1023, 1024, 1025, 5000]) {
    const plaintext = content(size);
    const encrypted = await encryptItem(plaintext, META, undefined, { chunkSize: MIN_CHUNK });
    const view = new DataView(encrypted.container.buffer);
    assert.equal(view.getUint32(4, false), MIN_CHUNK, `header chunk size at ${size}`);
    const plainLen = Number(view.getBigUint64(8, false));
    assert.ok(plainLen >= size + 4, `header plain length covers the meta frame at ${size}`);
    const decrypted = await decryptItem(encrypted.container, encrypted.dataKey);
    assert.deepEqual(decrypted.meta, META, `meta at ${size}`);
    assert.ok(equalBytes(decrypted.plaintext, plaintext), `plaintext at ${size}`);
  }
});

test("round trip at 1048577 bytes with the default chunk size (two chunks)", async () => {
  const plaintext = content(1048577);
  const encrypted = await encryptItem(plaintext, META);
  const view = new DataView(encrypted.container.buffer);
  assert.equal(view.getUint32(4, false), DEFAULT_CHUNK);
  const plainLen = Number(view.getBigUint64(8, false));
  assert.ok(plainLen > DEFAULT_CHUNK, "the plaintext spans two chunks");
  const decrypted = await decryptItem(encrypted.container, encrypted.dataKey);
  assert.deepEqual(decrypted.meta, META);
  assert.ok(equalBytes(decrypted.plaintext, plaintext));
});

test("the same random stream gives the same container twice", async () => {
  // Stream = data key (32) + one iv (12) per chunk; 2 chunks for this body size.
  const streamHex = "11".repeat(32) + "a1".repeat(12) + "b2".repeat(12);
  const plaintext = content(1500);
  const first = await encryptItem(plaintext, META, streamRng(streamHex), { chunkSize: MIN_CHUNK });
  const second = await encryptItem(plaintext, META, streamRng(streamHex), { chunkSize: MIN_CHUNK });
  assert.ok(equalBytes(first.container, second.container));
  assert.ok(equalBytes(first.dataKey, second.dataKey));
});
