// Spec section 9, item 6: wraps — wrong passphrase, wrong recovery code (one symbol
// changed, U in the code), a changed byte in a wrapped MK or DEK, a wrapped DEK
// presented with another container.
import { test } from "node:test";
import assert from "node:assert/strict";
import { loadVectors, b64urlDecode } from "./test-support.mjs";
import {
  unlockAccount,
  recoverAccount,
  unwrapKey,
  encryptItem,
  wrapItemKey,
  unwrapItemKey,
  WRAP_CONTEXT_ACCOUNT,
  CryptoError,
  equalBytes,
  hexDecode,
} from "./index.ts";

const vectors = loadVectors();
const account = vectors.account;
const salt = hexDecode(account.accountSalt);
const mkWrappedPass = b64urlDecode(account.mkWrappedPass);
const mkWrappedRecovery = b64urlDecode(account.mkWrappedRecovery);

function flipOneByte(bytes) {
  const out = bytes.slice();
  out[Math.floor(out.length / 2)] ^= 0x01;
  return out;
}

test("a wrong passphrase does not unlock: also at a low iteration count", async () => {
  await assert.rejects(
    unlockAccount("wrong horse battery staple", salt, mkWrappedPass, 1000),
    (error) => error instanceof CryptoError && error.code === "WRONG_PASSPHRASE",
  );
  await assert.rejects(
    unlockAccount("correct horse battery staple 🔐x", salt, mkWrappedPass, 1000),
    (error) => error instanceof CryptoError && error.code === "WRONG_PASSPHRASE",
  );
});

test("a wrong recovery code does not recover; one changed symbol and U are handled", async () => {
  // The real code, still well-formed, but the last symbol different.
  const changed = account.recoveryCode.slice(0, -1) + (account.recoveryCode.endsWith("G") ? "7" : "G");
  assert.notEqual(changed, account.recoveryCode);
  await assert.rejects(
    recoverAccount(changed, salt, mkWrappedRecovery),
    (error) => error instanceof CryptoError && error.code === "WRONG_RECOVERY_CODE",
  );
  // U is not in the alphabet: a malformed code is BAD_FORMAT, not a wrong code.
  await assert.rejects(
    recoverAccount("QG09-ZC9Q-G2TS-QEJK-T0CS-U36G", salt, mkWrappedRecovery),
    (error) => error instanceof CryptoError && error.code === "BAD_FORMAT",
  );
});

test("a changed byte in the wrapped master key fails the unlock", async () => {
  await assert.rejects(
    unlockAccount(account.passphrase, salt, flipOneByte(mkWrappedPass), 1000),
    (error) => error instanceof CryptoError && error.code === "WRONG_PASSPHRASE",
  );
  // Direct unwrapKey sees the same bytes as a plain decryption failure.
  const kek = hexDecode(account.kekPass);
  await assert.rejects(
    unwrapKey(kek, flipOneByte(mkWrappedPass), WRAP_CONTEXT_ACCOUNT),
    (error) => error instanceof CryptoError && error.code === "DECRYPT_FAILED",
  );
});

test("a changed byte in the wrapped data key fails, and it opens only its own container", async () => {
  const vector = vectors.containers[0];
  const container = b64urlDecode(vector.containerB64url);
  const wrapped = b64urlDecode(vector.dataKeyWrapped);
  const itemWrapKey = hexDecode(vector.itemWrapKey);

  await assert.rejects(
    unwrapItemKey(container, flipOneByte(wrapped), itemWrapKey),
    (error) => error instanceof CryptoError && error.code === "DECRYPT_FAILED",
  );

  const other = vectors.containers[1];
  const otherContainer = b64urlDecode(other.containerB64url);
  await assert.rejects(
    unwrapItemKey(otherContainer, wrapped, itemWrapKey),
    (error) => error instanceof CryptoError && error.code === "DECRYPT_FAILED",
  );

  // Sanity: the honest pair still unwraps to the data key.
  const unwrapped = await unwrapItemKey(container, wrapped, itemWrapKey);
  assert.ok(equalBytes(unwrapped, hexDecode(vector.dataKey)));
});

test("a wrapped data key from one item never opens a container it was not made for", async () => {
  const a = await encryptItem(new Uint8Array(10), { v: 1, name: "a.md", mime: "text/markdown", kind: "text" });
  const b = await encryptItem(new Uint8Array(10), { v: 1, name: "b.md", mime: "text/markdown", kind: "text" });
  const itemWrapKey = crypto.getRandomValues(new Uint8Array(32));
  const wrappedA = await wrapItemKey(a.container, a.dataKey, itemWrapKey);
  await assert.rejects(
    unwrapItemKey(b.container, wrappedA, itemWrapKey),
    (error) => error instanceof CryptoError && error.code === "DECRYPT_FAILED",
  );
});
