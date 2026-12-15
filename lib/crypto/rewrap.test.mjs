// Spec section 8, additions: rewrapAccountPassphrase and newRecoveryWrap — the
// refusals, the wipes (the recovery secret is observable through the rng), the
// draw order, and the round trips back through unlockAccount/recoverAccount.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createAccount,
  rewrapAccountPassphrase,
  newRecoveryWrap,
  unlockAccount,
  recoverAccount,
  recoveryCodeFromSecret,
  equalBytes,
  CryptoError,
} from "./index.ts";

const PASSPHRASE = "correct horse battery staple 🔐x";
const NEW_PASSPHRASE = "quartz elm drift moose vault";
const SHORT_PASSPHRASE = "short one"; // 9 code points: acceptable to the module floor (8)

/** A random source that records what it draws: the live array (wipes show) and a copy (content shows). */
function recordingRng() {
  const drawn = [];
  const rng = (n) => {
    const bytes = crypto.getRandomValues(new Uint8Array(n));
    drawn.push({ n, bytes, copy: bytes.slice() });
    return bytes;
  };
  return { rng, drawn };
}

/** A random source that records draws and fails at the given draw index. */
function failingRng(failAt) {
  const drawn = [];
  const rng = (n) => {
    if (drawn.length === failAt) throw new CryptoError("DECRYPT_FAILED");
    const bytes = crypto.getRandomValues(new Uint8Array(n));
    drawn.push({ n, bytes, copy: bytes.slice() });
    return bytes;
  };
  return { rng, drawn };
}

test("rewrapAccountPassphrase makes a wrap the new passphrase opens and the old one does not", async () => {
  const material = await createAccount(PASSPHRASE);
  const rewrapped = await rewrapAccountPassphrase(material.masterKey, NEW_PASSPHRASE, material.salt);
  assert.equal(rewrapped.length, 60, "a wrap is 12-byte iv + 32-byte key + 16-byte tag");
  const opened = await unlockAccount(NEW_PASSPHRASE, material.salt, rewrapped);
  assert.ok(equalBytes(opened, material.masterKey), "the new passphrase opens the rewrapped master key");
  await assert.rejects(
    unlockAccount(PASSPHRASE, material.salt, rewrapped),
    (error) => error instanceof CryptoError && error.code === "WRONG_PASSPHRASE",
    "the old passphrase must no longer open the rewrapped record",
  );
});

test("rewrapAccountPassphrase accepts at the module floor (8 code points) and refuses below it", async () => {
  const material = await createAccount(PASSPHRASE);
  const atFloor = await rewrapAccountPassphrase(material.masterKey, SHORT_PASSPHRASE, material.salt);
  const opened = await unlockAccount(SHORT_PASSPHRASE, material.salt, atFloor);
  assert.ok(equalBytes(opened, material.masterKey));
  await assert.rejects(
    rewrapAccountPassphrase(material.masterKey, "seven x", material.salt), // 7 code points
    (error) => error instanceof CryptoError && error.code === "BAD_FORMAT",
  );
});

test("rewrapAccountPassphrase refuses a master key that is not 32 bytes and a salt that is not 16 bytes", async () => {
  const material = await createAccount(PASSPHRASE);
  await assert.rejects(
    rewrapAccountPassphrase(material.masterKey.slice(0, 31), NEW_PASSPHRASE, material.salt),
    (error) => error instanceof CryptoError && error.code === "BAD_FORMAT",
  );
  await assert.rejects(
    rewrapAccountPassphrase(material.masterKey, NEW_PASSPHRASE, material.salt.slice(0, 15)),
    (error) => error instanceof CryptoError && error.code === "BAD_FORMAT",
  );
});

test("newRecoveryWrap draws the 15-byte secret before the 12-byte iv, and its code opens the wrap", async () => {
  const material = await createAccount(PASSPHRASE);
  const { rng, drawn } = recordingRng();
  const wrapped = await newRecoveryWrap(material.masterKey, material.salt, rng);
  assert.deepEqual(
    drawn.map((entry) => entry.n),
    [15, 12],
    "draw order: the recovery secret (15), then the wrap iv (12)",
  );
  assert.match(wrapped.recoveryCode, /^[0-9A-Z]{4}(-[0-9A-Z]{4}){5}$/, "the code is six groups of four");
  assert.equal(wrapped.mkWrappedRecovery.length, 60);
  const opened = await recoverAccount(wrapped.recoveryCode, material.salt, wrapped.mkWrappedRecovery);
  assert.ok(equalBytes(opened, material.masterKey));
  assert.equal(
    wrapped.recoveryCode,
    recoveryCodeFromSecret(drawn[0].copy),
    "the code derives from exactly the secret the rng drew",
  );
});

test("newRecoveryWrap's recovery secret is wiped on success", async () => {
  const material = await createAccount(PASSPHRASE);
  const { rng, drawn } = recordingRng();
  await newRecoveryWrap(material.masterKey, material.salt, rng);
  assert.ok(drawn[0].bytes.every((byte) => byte === 0), "the secret bytes must be zeroed after the call");
});

test("newRecoveryWrap's recovery secret is wiped when the wrap fails", async () => {
  const material = await createAccount(PASSPHRASE);
  const { rng, drawn } = failingRng(1); // the second draw is the wrap iv
  await assert.rejects(
    newRecoveryWrap(material.masterKey, material.salt, rng),
    (error) => error instanceof CryptoError && error.code === "DECRYPT_FAILED",
  );
  assert.equal(drawn.length, 1);
  assert.ok(drawn[0].bytes.every((byte) => byte === 0), "the secret must be zeroed on the error path");
});

test("newRecoveryWrap refuses a master key that is not 32 bytes and a salt that is not 16 bytes", async () => {
  const material = await createAccount(PASSPHRASE);
  await assert.rejects(
    newRecoveryWrap(material.masterKey.slice(0, 31), material.salt),
    (error) => error instanceof CryptoError && error.code === "BAD_FORMAT",
  );
  await assert.rejects(
    newRecoveryWrap(material.masterKey, material.salt.slice(0, 15)),
    (error) => error instanceof CryptoError && error.code === "BAD_FORMAT",
  );
});

test("rewrapAccountPassphrase refuses an out-of-range iterations count before any derivation", async () => {
  const material = await createAccount(PASSPHRASE);
  for (const iterations of [599999, 10000001, NaN, 1.5]) {
    await assert.rejects(
      rewrapAccountPassphrase(material.masterKey, NEW_PASSPHRASE, material.salt, undefined, iterations),
      (error) => error instanceof CryptoError && error.code === "BAD_FORMAT",
      `iterations ${iterations} is refused with BAD_FORMAT`,
    );
  }
});

test("rewrapAccountPassphrase at the default and at 1,200,000 both produce a wrap unlockAccount opens at the same count", async () => {
  const material = await createAccount(PASSPHRASE);
  const atDefault = await rewrapAccountPassphrase(material.masterKey, NEW_PASSPHRASE, material.salt);
  const openedAtDefault = await unlockAccount(NEW_PASSPHRASE, material.salt, atDefault);
  assert.ok(equalBytes(openedAtDefault, material.masterKey), "the default count wrap opens at PBKDF2_ITERATIONS");
  const at1200 = await rewrapAccountPassphrase(material.masterKey, NEW_PASSPHRASE, material.salt, undefined, 1200000);
  const openedAt1200 = await unlockAccount(NEW_PASSPHRASE, material.salt, at1200, 1200000);
  assert.ok(equalBytes(openedAt1200, material.masterKey), "the 1,200,000 wrap opens at 1,200,000");
  await assert.rejects(
    unlockAccount(NEW_PASSPHRASE, material.salt, at1200),
    (error) => error instanceof CryptoError && error.code === "WRONG_PASSPHRASE",
    "a 600,000 derivation does not open a wrap made at 1,200,000",
  );
});

test("a passphrase rewrap and a new recovery wrap both leave the old wraps working", async () => {
  // The two additions wrap the same master key under new material; the wraps a
  // caller did not replace stay valid — a change of passphrase never orphans the
  // recovery code of the record it came from.
  const material = await createAccount(PASSPHRASE);
  await rewrapAccountPassphrase(material.masterKey, NEW_PASSPHRASE, material.salt);
  const openedWithOldRecovery = await recoverAccount(
    material.recoveryCode,
    material.salt,
    material.mkWrappedRecovery,
  );
  assert.ok(equalBytes(openedWithOldRecovery, material.masterKey));
  const { rng } = recordingRng();
  const fresh = await newRecoveryWrap(material.masterKey, material.salt, rng);
  const openedWithOldPassphrase = await unlockAccount(
    PASSPHRASE,
    material.salt,
    material.mkWrappedPass,
  );
  assert.ok(equalBytes(openedWithOldPassphrase, material.masterKey));
  assert.notEqual(fresh.recoveryCode, material.recoveryCode);
});
