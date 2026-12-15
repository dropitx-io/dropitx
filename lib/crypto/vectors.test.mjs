// Spec section 9, item 1: assert every value of every vector in dxe1-vectors.json.
// Run from the repo root: node --test lib/crypto/vectors.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { loadVectors, streamRng, assertStreamConsumed, b64urlDecode, b64urlEncode, hexDecode, hexEncode } from "./test-support.mjs";
import {
  PBKDF2_ITERATIONS,
  DEFAULT_CHUNK,
  MIN_CHUNK,
  MAX_CHUNK,
  MAX_META_LEN,
  DEFAULT_MAX_PLAIN,
  CryptoError,
  derivePassphraseKek,
  deriveRecoveryKek,
  deriveItemWrapKey,
  recoveryCodeFromSecret,
  recoverySecretFromCode,
  createAccount,
  unlockAccount,
  recoverAccount,
  encryptItem,
  decryptItem,
  containerCommitment,
  wrapItemKey,
  unwrapItemKey,
  withKeyFragment,
  parseKeyFragment,
  equalBytes,
} from "./index.ts";

const vectors = loadVectors();

test("the module constants match the vectors' recorded constants", () => {
  assert.equal(vectors.format, "DXE1");
  assert.equal(PBKDF2_ITERATIONS, vectors.constants.pbkdf2Iterations);
  assert.equal(DEFAULT_CHUNK, vectors.constants.defaultChunkSize);
  assert.equal(MIN_CHUNK, vectors.constants.minChunkSize);
  assert.equal(MAX_CHUNK, vectors.constants.maxChunkSize);
  assert.equal(MAX_META_LEN, vectors.constants.maxMetaLength);
  assert.equal(DEFAULT_MAX_PLAIN, 52428800);
});

test("account derivation: kekPass from the passphrase and its NFD spelling", async () => {
  const account = vectors.account;
  const salt = hexDecode(account.accountSalt);
  const kekPass = await derivePassphraseKek(account.passphrase, salt, account.iterations);
  assert.equal(hexEncode(kekPass), account.kekPass);
  const kekPassNfd = await derivePassphraseKek(account.passphraseNfd, salt, account.iterations);
  assert.equal(hexEncode(kekPassNfd), account.kekPass);
});

test("account derivation: kekRecovery and itemWrapKey", async () => {
  const account = vectors.account;
  const salt = hexDecode(account.accountSalt);
  const kekRec = await deriveRecoveryKek(hexDecode(account.recoverySecret), salt);
  assert.equal(hexEncode(kekRec), account.kekRecovery);
  const itemWrapKey = await deriveItemWrapKey(hexDecode(account.masterKey), salt);
  assert.equal(hexEncode(itemWrapKey), account.itemWrapKey);
});

test("the recovery code matches the secret in both directions, in sloppy typing too", () => {
  const account = vectors.account;
  const secret = hexDecode(account.recoverySecret);
  assert.equal(recoveryCodeFromSecret(secret), account.recoveryCode);
  assert.ok(equalBytes(recoverySecretFromCode(account.recoveryCode), secret));
  assert.ok(equalBytes(recoverySecretFromCode(account.recoveryCode.toLowerCase().replace(/-/g, " ")), secret));
});

test("createAccount replays the recorded draw order: salt, recovery, master key, ivPass, ivRec", async () => {
  const order = vectors.createAccountOrder;
  const rng = streamRng(order.rngStreamHex);
  const material = await createAccount(order.passphrase, rng);
  assert.equal(hexEncode(material.salt), order.accountSalt);
  assert.equal(material.recoveryCode, order.recoveryCode);
  assert.equal(hexEncode(material.masterKey), order.masterKey);
  assert.equal(b64urlEncode(material.mkWrappedPass), order.mkWrappedPass);
  assert.equal(b64urlEncode(material.mkWrappedRecovery), order.mkWrappedRecovery);
  // The material carries the code, not the raw secret: derive the secret back from the
  // code and compare it with the vector's recorded secret (the second draw, bytes 16..31
  // of the stream, after the 16-byte salt).
  const stream = hexDecode(order.rngStreamHex);
  assert.ok(equalBytes(recoverySecretFromCode(material.recoveryCode), stream.slice(16, 31)));
  // The stream is exactly the five draws: no more, no less.
  assertStreamConsumed(rng, order.rngStreamHex);
});

test("unlockAccount opens the master key with the passphrase (NFD too), recoverAccount with the code", async () => {
  const account = vectors.account;
  const salt = hexDecode(account.accountSalt);
  const master = hexDecode(account.masterKey);
  const unlocked = await unlockAccount(account.passphrase, salt, b64urlDecode(account.mkWrappedPass), account.iterations);
  assert.ok(equalBytes(unlocked, master));
  const unlockedNfd = await unlockAccount(account.passphraseNfd, salt, b64urlDecode(account.mkWrappedPass), account.iterations);
  assert.ok(equalBytes(unlockedNfd, master));
  const recovered = await recoverAccount(account.recoveryCode, salt, b64urlDecode(account.mkWrappedRecovery));
  assert.ok(equalBytes(recovered, master));
  const recoveredSloppy = await recoverAccount(
    account.recoveryCode.toLowerCase().replace(/-/g, " "),
    salt,
    b64urlDecode(account.mkWrappedRecovery),
  );
  assert.ok(equalBytes(recoveredSloppy, master));
});

test("unlockAccount fails closed on a KDF downgrade: below PBKDF2_ITERATIONS is BAD_FORMAT, 600000 unlocks", async () => {
  const account = vectors.account;
  const salt = hexDecode(account.accountSalt);
  const mkWrappedPass = b64urlDecode(account.mkWrappedPass);
  assert.equal(account.iterations, PBKDF2_ITERATIONS);
  const unlocked = await unlockAccount(account.passphrase, salt, mkWrappedPass, PBKDF2_ITERATIONS);
  assert.ok(equalBytes(unlocked, hexDecode(account.masterKey)));
  for (const iterations of [599999, 1]) {
    await assert.rejects(
      unlockAccount(account.passphrase, salt, mkWrappedPass, iterations),
      (error) => error instanceof CryptoError && error.code === "BAD_FORMAT",
      `iterations=${iterations} must be rejected before any derivation`,
    );
  }
});

test("the committed vectors file matches the pinned sha256", async () => {
  const path = fileURLToPath(new URL("./dxe1-vectors.json", import.meta.url));
  const bytes = new Uint8Array(await readFile(path));
  const digest = hexEncode(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
  assert.equal(digest, "7933d4a421630fc361dc6c43ff365c5e4adb404add6428d56cb09cb26a5228b6");
});

test("every container vector: encrypt with the recorded stream, decrypt back, commitment and wrap", async () => {
  for (const vector of vectors.containers) {
    const dataKey = hexDecode(vector.dataKey);
    // encryptItem draws the data key first, then one iv per chunk in order.
    const rng = streamRng(vector.dataKey + vector.ivs.join(""));
    const encrypted = await encryptItem(hexDecode(vector.contentHex), vector.meta, rng, {
      chunkSize: vector.chunkSize,
    });
    assert.equal(b64urlEncode(encrypted.container), vector.containerB64url, `container bytes: ${vector.name}`);
    assert.ok(equalBytes(encrypted.dataKey, dataKey), `data key: ${vector.name}`);

    const commitment = await containerCommitment(encrypted.container);
    assert.equal(hexEncode(commitment), vector.containerSha256, `commitment: ${vector.name}`);

    const decrypted = await decryptItem(b64urlDecode(vector.containerB64url), dataKey);
    // decryptItem returns the content alone; the meta frame is returned as meta.
    const expectedPlain = hexDecode(vector.contentHex);
    assert.deepEqual(decrypted.meta, vector.meta, `meta: ${vector.name}`);
    assert.ok(equalBytes(decrypted.plaintext, expectedPlain), `plaintext: ${vector.name}`);

    const wrapped = await wrapItemKey(encrypted.container, dataKey, hexDecode(vector.itemWrapKey), streamRng(vector.wrapIv));
    assert.equal(b64urlEncode(wrapped), vector.dataKeyWrapped, `wrapped data key: ${vector.name}`);
    const unwrapped = await unwrapItemKey(encrypted.container, b64urlDecode(vector.dataKeyWrapped), hexDecode(vector.itemWrapKey));
    assert.ok(equalBytes(unwrapped, dataKey), `unwrapped data key: ${vector.name}`);
  }
});

test("encryptOrder replays the recorded draw order: data key, then one iv per chunk", async () => {
  const order = vectors.encryptOrder;
  const rng = streamRng(order.rngStreamHex);
  const encrypted = await encryptItem(hexDecode(order.contentHex), order.meta, rng, { chunkSize: order.chunkSize });
  assert.equal(b64urlEncode(encrypted.container), order.containerB64url);
  const commitment = await containerCommitment(encrypted.container);
  assert.equal(hexEncode(commitment), order.containerSha256);
  assertStreamConsumed(rng, order.rngStreamHex);
});

test("the fragment vector round-trips through withKeyFragment and parseKeyFragment", () => {
  const fragment = vectors.fragment;
  const dataKey = b64urlDecode(fragment.dataKey);
  assert.equal(dataKey.length, 32);
  const url = "https://dropitx.site/s/demo";
  assert.equal(withKeyFragment(url, dataKey), url + fragment.fragment);
  assert.ok(equalBytes(parseKeyFragment(fragment.fragment) ?? new Uint8Array(0), dataKey));
  assert.ok(equalBytes(parseKeyFragment(fragment.fragment.slice(1)) ?? new Uint8Array(0), dataKey));
  assert.equal(parseKeyFragment("nope"), null);
});
