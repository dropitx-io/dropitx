// Spec section 9, items 2 and 7: round trips at boundary sizes, and determinism.
import { test } from "node:test";
import assert from "node:assert/strict";
import { streamRng } from "./test-support.mjs";
import {
  DEFAULT_CHUNK,
  DEFAULT_MAX_PLAIN,
  MIN_CHUNK,
  CryptoError,
  encryptItem,
  decryptItem,
  equalBytes,
  utf8Encode,
} from "./index.ts";

const META = { v: 1, name: "round.bin", mime: "application/octet-stream", kind: "binary" };
// plain_len = 4 (the u32be meta length) + meta + content: the reader's own sum.
const META_LEN = utf8Encode(JSON.stringify(META)).length;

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

test("writer cap equals reader cap: plain_len exactly at an explicit maxPlainSize round-trips", async () => {
  const cap = 4096;
  const size = cap - 4 - META_LEN; // plain_len == cap: the reader accepts exactly this
  const encrypted = await encryptItem(content(size), META, undefined, { chunkSize: MIN_CHUNK, maxPlainSize: cap });
  const decrypted = await decryptItem(encrypted.container, encrypted.dataKey, { maxPlainSize: cap });
  assert.ok(equalBytes(decrypted.plaintext, content(size)));
});

test("writer cap equals reader cap: meta frame pushing plain_len one over an explicit cap is TOO_LARGE on encrypt", async () => {
  const cap = 4096;
  const size = cap - 4 - META_LEN + 1; // content alone fits the old check, plain_len does not
  await assert.rejects(
    encryptItem(content(size), META, undefined, { chunkSize: MIN_CHUNK, maxPlainSize: cap }),
    (error) => error instanceof CryptoError && error.code === "TOO_LARGE",
  );
});

test("writer cap equals reader cap: plain_len exactly at DEFAULT_MAX_PLAIN round-trips", async () => {
  const size = DEFAULT_MAX_PLAIN - 4 - META_LEN; // plain_len == the default cap
  const encrypted = await encryptItem(content(size), META); // default chunk size: 50 chunks
  const view = new DataView(encrypted.container.buffer);
  assert.equal(Number(view.getBigUint64(8, false)), DEFAULT_MAX_PLAIN);
  const decrypted = await decryptItem(encrypted.container, encrypted.dataKey);
  assert.ok(equalBytes(decrypted.plaintext, content(size)));
});

test("writer cap equals reader cap: meta frame pushing plain_len one over DEFAULT_MAX_PLAIN is TOO_LARGE on encrypt", async () => {
  const size = DEFAULT_MAX_PLAIN - 4 - META_LEN + 1;
  await assert.rejects(
    encryptItem(content(size), META),
    (error) => error instanceof CryptoError && error.code === "TOO_LARGE",
  );
});
