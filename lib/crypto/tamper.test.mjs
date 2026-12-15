// Spec section 9, item 3: tampering — every case throws CryptoError and returns no plaintext.
import { test } from "node:test";
import assert from "node:assert/strict";
import { encryptItem, decryptItem, CryptoError } from "./index.ts";

const META = { v: 1, name: "tamper.bin", mime: "application/octet-stream", kind: "binary" };
const CHUNK = 1024;

function content(size) {
  const out = new Uint8Array(size);
  for (let i = 0; i < size; i++) out[i] = (i * 31 + 5) % 251;
  return out;
}

async function freshContainer() {
  // 2048 bytes of content -> three chunks (1024, 1024, ~64) so two full chunks can swap.
  return encryptItem(content(2048), META, undefined, { chunkSize: CHUNK });
}

async function expectCryptoError(name, code, mutate) {
  const { container, dataKey } = await freshContainer();
  const tampered = mutate(container.slice());
  await assert.rejects(
    decryptItem(tampered, dataKey),
    (error) => {
      assert.ok(error instanceof CryptoError, `${name}: expected CryptoError, got ${error?.constructor?.name}`);
      if (code) assert.equal(error.code, code, `${name}: expected code ${code}, got ${error.code}`);
      return true;
    },
    `${name}: expected decryption to fail`,
  );
}

test("a flipped magic byte is an unsupported version", async () => {
  await expectCryptoError("magic", "UNSUPPORTED_VERSION", (bytes) => {
    bytes[0] ^= 0x01;
    return bytes;
  });
});

test("a flipped chunk size is rejected", async () => {
  // High byte -> far out of range: BAD_FORMAT.
  await expectCryptoError("chunk size high", "BAD_FORMAT", (bytes) => {
    bytes[4] ^= 0x80;
    return bytes;
  });
  // Low byte (1024 -> 1025) stays in range: the structure no longer matches: CORRUPT.
  await expectCryptoError("chunk size low", "CORRUPT", (bytes) => {
    bytes[7] ^= 0x01;
    return bytes;
  });
});

test("a flipped plain length is corrupt", async () => {
  await expectCryptoError("plain length", "CORRUPT", (bytes) => {
    bytes[15] ^= 0x01;
    return bytes;
  });
});

test("a flipped iv or ciphertext body fails to decrypt", async () => {
  // First chunk iv sits at 16 (header) + 4 (length prefix).
  await expectCryptoError("iv", "DECRYPT_FAILED", (bytes) => {
    bytes[20] ^= 0x01;
    return bytes;
  });
  await expectCryptoError("ciphertext body", "DECRYPT_FAILED", (bytes) => {
    bytes[40] ^= 0x01;
    return bytes;
  });
});

test("a flipped chunk length prefix is corrupt", async () => {
  await expectCryptoError("length prefix", "CORRUPT", (bytes) => {
    bytes[16] ^= 0x01;
    return bytes;
  });
});

test("truncating or extending the container is corrupt", async () => {
  await expectCryptoError("truncate", "CORRUPT", (bytes) => bytes.slice(0, bytes.length - 1));
  await expectCryptoError("append", "CORRUPT", (bytes) => {
    const out = new Uint8Array(bytes.length + 1);
    out.set(bytes);
    out[bytes.length] = 0;
    return out;
  });
});

test("swapping two full chunks fails decryption", async () => {
  // Chunk 0 spans [20, 20+1052), chunk 1 starts at 16+4+1052 = 1072, same length.
  const { container } = await freshContainer();
  const view = new DataView(container.buffer);
  const len0 = view.getUint32(16, false);
  const len1 = view.getUint32(16 + 4 + len0, false);
  assert.equal(len0, len1, "the first two chunks are the same size");
  await expectCryptoError("swap chunks", "DECRYPT_FAILED", (bytes) => {
    const record0 = 16;
    const record1 = 16 + 4 + len0;
    const a = bytes.slice(record0, record1); // record 0: length prefix + iv + ciphertext
    const b = bytes.slice(record1, record1 + 4 + len1);
    bytes.set(b, record0);
    bytes.set(a, record1);
    return bytes;
  });
});

test("a wrong data key fails decryption", async () => {
  const { container } = await freshContainer();
  const wrongKey = crypto.getRandomValues(new Uint8Array(32));
  await assert.rejects(
    decryptItem(container, wrongKey),
    (error) => error instanceof CryptoError && error.code === "DECRYPT_FAILED",
  );
});
