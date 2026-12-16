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
  createAccount,
  encryptItem,
  wrapItemKey,
  unwrapItemKey,
  wrapKey,
  wrapContextItem,
  derivePassphraseKek,
  deriveItemWrapKey,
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

test("a wrong passphrase does not unlock", async () => {
  await assert.rejects(
    unlockAccount("wrong horse battery staple", salt, mkWrappedPass),
    (error) => error instanceof CryptoError && error.code === "WRONG_PASSPHRASE",
  );
});

test("a failure inside createAccount leaves the recovery secret wiped, not half-built", async () => {
  // The 4th draw is the IV inside wrapKey: failing there used to leave kekPass and the
  // recovery secret unwiped. The rng keeps references to everything createAccount drew.
  const drawn = [];
  const rng = (n) => {
    if (drawn.length === 3) throw new CryptoError("DECRYPT_FAILED");
    const bytes = crypto.getRandomValues(new Uint8Array(n));
    drawn.push(bytes);
    return bytes;
  };
  await assert.rejects(
    createAccount("correct horse battery staple 🔐x", rng),
    (error) => error instanceof CryptoError && error.code === "DECRYPT_FAILED",
  );
  assert.equal(drawn.length, 3);
  assert.ok(
    drawn[1].every((byte) => byte === 0),
    "the recovery secret (second draw) must be zeroed on the error path",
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
    unlockAccount(account.passphrase, salt, flipOneByte(mkWrappedPass)),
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

// --- PR 4a-3 item 6: the ArrayBuffers Web Crypto is handed are wiped ---

/**
 * Captures every ArrayBuffer handed to importKey (a KEK in importAesKey, the
 * ikm in hkdf32), to digest (sha256), and to encrypt (the keyToWrap copy in
 * wrapKey — the master key). failAfterCaptures: after that many captures, the
 * next call of `failMethod` throws instead of running, to exercise the wipe on
 * the throw path.
 */
function captureCryptoInputBuffers(failMethod = null, failAfterCaptures = 1) {
  const subtle = globalThis.crypto.subtle;
  const realImportKey = subtle.importKey;
  const realDigest = subtle.digest;
  const realEncrypt = subtle.encrypt;
  const captured = [];
  let failed = false;
  const record = (at, data) => {
    if (data instanceof ArrayBuffer) {
      captured.push({ at, buffer: data, atCapture: new Uint8Array(data).slice() });
      return true;
    }
    return false;
  };
  subtle.importKey = function (...args) {
    const isBuffer = record("importKey", args[1]);
    if (failMethod === "importKey" && isBuffer && !failed && captured.length >= failAfterCaptures) {
      failed = true;
      throw new TypeError("the import failed");
    }
    return realImportKey.apply(this, args);
  };
  subtle.digest = function (...args) {
    const isBuffer = record("digest", args[1]);
    if (failMethod === "digest" && isBuffer && !failed && captured.length >= failAfterCaptures) {
      failed = true;
      throw new TypeError("the digest failed");
    }
    return realDigest.apply(this, args);
  };
  subtle.encrypt = function (...args) {
    record("encrypt", args[2]);
    return realEncrypt.apply(this, args);
  };
  return {
    restore() {
      subtle.importKey = realImportKey;
      subtle.digest = realDigest;
      subtle.encrypt = realEncrypt;
    },
    captured,
  };
}

test("the buffers Web Crypto is handed read all zero after the call resolves and after it throws", async () => {
  const masterKey = crypto.getRandomValues(new Uint8Array(32));
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const passphrase = "a passphrase of four good words";

  // Every resolve: the KEK imports, the HKDF ikm imports, the digest inputs and
  // the master-key copy handed to encrypt are all zero afterwards.
  const hook = captureCryptoInputBuffers();
  try {
    const kek = await derivePassphraseKek(passphrase, salt);
    const wrap = await wrapKey(kek, masterKey, WRAP_CONTEXT_ACCOUNT);
    const itemKey = await deriveItemWrapKey(masterKey, salt);
    const context = await wrapContextItem(new Uint8Array(64).fill(9));
    assert.equal(wrap.length, 60);
    assert.equal(itemKey.length, 32);
    assert.equal(context.length, 14 + 32);
  } finally {
    hook.restore();
  }
  const ats = hook.captured.map((entry) => entry.at);
  assert.ok(ats.filter((at) => at === "importKey").length >= 3, `the importKey buffers were captured: ${ats.join(",")}`);
  assert.ok(ats.includes("digest"), "the sha256 digest buffer was captured");
  assert.ok(ats.includes("encrypt"), "the master-key copy handed to encrypt was captured");
  for (const entry of hook.captured) {
    assert.ok(entry.atCapture.some((byte) => byte !== 0), `${entry.at}: the buffer held real bytes at capture`);
    assert.ok(
      new Uint8Array(entry.buffer).every((byte) => byte === 0),
      `${entry.at}: the buffer reads all zero after the call resolved`,
    );
  }

  // The throw in hkdf32's import: the ikm buffer (a master key here) is still wiped.
  const hookIkm = captureCryptoInputBuffers("importKey", 1);
  try {
    await assert.rejects(deriveItemWrapKey(masterKey, salt), /the import failed/);
  } finally {
    hookIkm.restore();
  }
  const ikmEntry = hookIkm.captured[0];
  assert.ok(ikmEntry && ikmEntry.at === "importKey", "the ikm buffer was captured");
  assert.ok(
    new Uint8Array(ikmEntry.buffer).every((byte) => byte === 0),
    "the ikm buffer reads all zero after the import threw",
  );

  // The throw in wrapKey's importAesKey: the KEK buffer is still wiped. The KEK
  // is derived before the hook is armed, so wrapKey's own import is the first
  // one the hook sees.
  const kekForWrap = await derivePassphraseKek(passphrase, salt);
  const hookWrap = captureCryptoInputBuffers("importKey", 1);
  try {
    await assert.rejects(wrapKey(kekForWrap, masterKey, WRAP_CONTEXT_ACCOUNT), /the import failed/);
  } finally {
    hookWrap.restore();
  }
  const kekEntry = hookWrap.captured[0];
  assert.ok(kekEntry && kekEntry.at === "importKey", "wrapKey's KEK buffer was captured");
  assert.ok(
    new Uint8Array(kekEntry.buffer).every((byte) => byte === 0),
    "the KEK buffer reads all zero after the import threw",
  );

  // The throw in sha256's digest: the container copy is still wiped.
  const hookSha = captureCryptoInputBuffers("digest", 1);
  try {
    await assert.rejects(wrapContextItem(new Uint8Array(64).fill(7)), /the digest failed/);
  } finally {
    hookSha.restore();
  }
  const shaEntry = hookSha.captured[0];
  assert.ok(shaEntry && shaEntry.at === "digest", "the sha256 buffer was captured");
  assert.ok(
    new Uint8Array(shaEntry.buffer).every((byte) => byte === 0),
    "the container copy reads all zero after the digest threw",
  );
});
