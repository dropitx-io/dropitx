/**
 * Account keys: passphrase and recovery-code KDFs, key wrapping, account lifecycle.
 * Spec: docs/e2ee-dxe1.md, sections 4 and 8.
 *
 * passphrase --PBKDF2-SHA256--> PMK --HKDF--> KEK_pass --wrap--> MK
 * recovery secret ---------------------------HKDF--> KEK_rec --wrap--> MK
 */

import { concatBytes, utf8Encode, wipe } from "./bytes.ts";
import type { Rng } from "./bytes.ts";
import { CryptoError } from "./errors.ts";
import { recoveryCodeFromSecret, recoverySecretFromCode } from "./recovery.ts";

export const PBKDF2_ITERATIONS = 600000;
/** The server's ceiling for kdf_iterations: a record above it is rejected, not derived. */
export const MAX_ITERATIONS = 10000000;

const KEY_LEN = 32;
const IV_LEN = 12;
const SALT_LEN = 16;
const TAG_LEN = 16;
const RECOVERY_SECRET_LEN = 15;

const INFO_PASS = utf8Encode("DXE1 account kek passphrase");
const INFO_RECOVERY = utf8Encode("DXE1 account kek recovery");
const INFO_ITEM = utf8Encode("DXE1 item wrap");
const ITEM_WRAP_PREFIX = utf8Encode("DXE1 wrap item");

/** AAD when the master key is wrapped under the passphrase KEK. */
export const WRAP_CONTEXT_ACCOUNT = utf8Encode("DXE1 wrap account");
/** AAD when the master key is wrapped under the recovery KEK. */
export const WRAP_CONTEXT_RECOVERY = utf8Encode("DXE1 wrap account-recovery");

/** AAD binding a wrapped item key to one container: "DXE1 wrap item" || SHA-256(container). */
export async function wrapContextItem(container: Uint8Array): Promise<Uint8Array> {
  return concatBytes(ITEM_WRAP_PREFIX, await sha256(container));
}

/**
 * Everything createAccount returns; raw bytes stay in the caller's memory. The raw
 * recovery secret is not returned: the code is derived from it and it is wiped.
 */
export interface AccountMaterial {
  salt: Uint8Array;
  recoveryCode: string;
  masterKey: Uint8Array;
  mkWrappedPass: Uint8Array;
  mkWrappedRecovery: Uint8Array;
}

/** Unicode normalization form NFC, as the format requires before UTF-8. */
export function normalizePassphrase(passphrase: string): string {
  return passphrase.normalize("NFC");
}

/**
 * Passphrase policy: 8 to 128 code points after NFC, and no lone surrogate — UTF-8
 * would replace it (U+FFFD), so two different passphrases would open one account.
 */
export function isAcceptablePassphrase(passphrase: string): boolean {
  const normalized = normalizePassphrase(passphrase);
  const length = [...normalized].length;
  if (length < 8 || length > 128) return false;
  for (const symbol of normalized) {
    const code = symbol.codePointAt(0) ?? 0;
    if (code >= 0xd800 && code <= 0xdfff) return false;
  }
  return true;
}

/** KEK_pass = HKDF-SHA256(PBKDF2-HMAC-SHA256(utf8(NFC(passphrase)), salt, iterations, 32), salt, info). */
export async function derivePassphraseKek(
  passphrase: string,
  salt: Uint8Array,
  iterations: number = PBKDF2_ITERATIONS,
): Promise<Uint8Array> {
  if (!Number.isInteger(iterations) || iterations < 1) throw new CryptoError("BAD_FORMAT");
  const passBytes = utf8Encode(normalizePassphrase(passphrase));
  const passBuffer = toBuffer(passBytes); // the ArrayBuffer copy SubtleCrypto imports
  let pmk: Uint8Array;
  try {
    pmk = await pbkdf2(passBuffer, salt, iterations);
  } finally {
    // The passphrase's byte copies are wiped, not left to the collector.
    wipe(passBytes);
    wipe(new Uint8Array(passBuffer));
  }
  let kek: Uint8Array;
  try {
    kek = await hkdf32(pmk, salt, INFO_PASS);
  } finally {
    wipe(pmk);
  }
  return kek;
}

/** KEK_rec = HKDF-SHA256(ikm = recovery secret, salt = account salt, info). */
export async function deriveRecoveryKek(recoverySecret: Uint8Array, salt: Uint8Array): Promise<Uint8Array> {
  return hkdf32(recoverySecret, salt, INFO_RECOVERY);
}

/** K_item = HKDF-SHA256(ikm = master key, salt = account salt, info). */
export async function deriveItemWrapKey(masterKey: Uint8Array, salt: Uint8Array): Promise<Uint8Array> {
  return hkdf32(masterKey, salt, INFO_ITEM);
}

/** AES-256-GCM under the KEK: output is iv || ciphertext+tag (60 bytes for a 32-byte key). */
export async function wrapKey(
  kek: Uint8Array,
  keyToWrap: Uint8Array,
  context: Uint8Array,
  rng?: Rng,
): Promise<Uint8Array> {
  const iv = draw(rng, IV_LEN);
  const key = await importAesKey(kek);
  const ciphertext = await withWipedBuffer(keyToWrap, (keyBuffer) =>
    globalThis.crypto.subtle.encrypt(
      { name: "AES-GCM", iv: toBuffer(iv), additionalData: toBuffer(context), tagLength: 128 },
      key,
      keyBuffer,
    ),
  );
  return concatBytes(iv, new Uint8Array(ciphertext));
}

/**
 * Reverse of wrapKey; a tag failure throws DECRYPT_FAILED and returns nothing. A wrap
 * that is not exactly 60 bytes (iv + 32-byte key + tag), or that decrypts to something
 * other than a 32-byte key, is CORRUPT: wrong lengths never reach SubtleCrypto.
 */
export async function unwrapKey(
  kek: Uint8Array,
  wrapped: Uint8Array,
  context: Uint8Array,
): Promise<Uint8Array> {
  if (wrapped.length !== IV_LEN + KEY_LEN + TAG_LEN) throw new CryptoError("CORRUPT");
  const iv = wrapped.slice(0, IV_LEN);
  const ciphertext = wrapped.slice(IV_LEN);
  const key = await importAesKey(kek);
  try {
    const plainBytes = await globalThis.crypto.subtle.decrypt(
      { name: "AES-GCM", iv: toBuffer(iv), additionalData: toBuffer(context), tagLength: 128 },
      key,
      toBuffer(ciphertext),
    );
    const plain = new Uint8Array(plainBytes);
    if (plain.length !== KEY_LEN) throw new CryptoError("CORRUPT");
    return plain;
  } catch (error) {
    if (error instanceof CryptoError) throw error;
    throw new CryptoError("DECRYPT_FAILED");
  }
}

/**
 * Create an account: draws salt (16), recovery secret (15), master key (32), then the two
 * wrap IVs (12 each), in that order, from rng. Throws BAD_FORMAT on an unacceptable
 * passphrase. On success and on error the recovery secret, both KEKs and the PMK are
 * wiped; only the derived recovery code leaves the module.
 */
export async function createAccount(passphrase: string, rng?: Rng): Promise<AccountMaterial> {
  if (!isAcceptablePassphrase(passphrase)) throw new CryptoError("BAD_FORMAT");
  let recoverySecret: Uint8Array | undefined;
  let kekPass: Uint8Array | undefined;
  let kekRec: Uint8Array | undefined;
  try {
    const salt = draw(rng, SALT_LEN);
    recoverySecret = draw(rng, RECOVERY_SECRET_LEN);
    const masterKey = draw(rng, KEY_LEN);
    kekPass = await derivePassphraseKek(passphrase, salt);
    const mkWrappedPass = await wrapKey(kekPass, masterKey, WRAP_CONTEXT_ACCOUNT, rng);
    kekRec = await deriveRecoveryKek(recoverySecret, salt);
    const mkWrappedRecovery = await wrapKey(kekRec, masterKey, WRAP_CONTEXT_RECOVERY, rng);
    return {
      salt,
      recoveryCode: recoveryCodeFromSecret(recoverySecret),
      masterKey,
      mkWrappedPass,
      mkWrappedRecovery,
    };
  } finally {
    if (kekPass) wipe(kekPass);
    if (kekRec) wipe(kekRec);
    if (recoverySecret) wipe(recoverySecret);
  }
}

/**
 * Unwrap the master key with a passphrase; mk_wrapped_pass doubles as the passphrase
 * verifier. BAD_FORMAT, before any derivation, when the salt is not 16 bytes or when
 * iterations is present outside PBKDF2_ITERATIONS..MAX_ITERATIONS (NaN, non-integer,
 * too low, too high): a weakened or hostile record fails closed.
 */
export async function unlockAccount(
  passphrase: string,
  salt: Uint8Array,
  mkWrappedPass: Uint8Array,
  iterations?: number,
): Promise<Uint8Array> {
  if (salt.length !== SALT_LEN) throw new CryptoError("BAD_FORMAT");
  if (
    iterations !== undefined &&
    (!Number.isInteger(iterations) || iterations < PBKDF2_ITERATIONS || iterations > MAX_ITERATIONS)
  ) {
    throw new CryptoError("BAD_FORMAT");
  }
  const kek = await derivePassphraseKek(passphrase, salt, iterations ?? PBKDF2_ITERATIONS);
  try {
    return await unwrapKey(kek, mkWrappedPass, WRAP_CONTEXT_ACCOUNT);
  } catch (error) {
    if (error instanceof CryptoError && error.code === "DECRYPT_FAILED") {
      throw new CryptoError("WRONG_PASSPHRASE");
    }
    throw error;
  } finally {
    wipe(kek);
  }
}

/** Unwrap the master key with a recovery code; a malformed code or a salt that is not 16 bytes is BAD_FORMAT. */
export async function recoverAccount(
  recoveryCode: string,
  salt: Uint8Array,
  mkWrappedRecovery: Uint8Array,
): Promise<Uint8Array> {
  if (salt.length !== SALT_LEN) throw new CryptoError("BAD_FORMAT");
  const recoverySecret = recoverySecretFromCode(recoveryCode);
  let kek: Uint8Array | undefined;
  try {
    kek = await deriveRecoveryKek(recoverySecret, salt);
    try {
      return await unwrapKey(kek, mkWrappedRecovery, WRAP_CONTEXT_RECOVERY);
    } catch (error) {
      if (error instanceof CryptoError && error.code === "DECRYPT_FAILED") {
        throw new CryptoError("WRONG_RECOVERY_CODE");
      }
      throw error;
    }
  } finally {
    if (kek) wipe(kek);
    wipe(recoverySecret);
  }
}

/**
 * A new mk_wrapped_pass for the same master key under a new passphrase. BAD_FORMAT
 * on an unacceptable passphrase, a master key that is not 32 bytes or a salt that
 * is not 16 bytes — all before any derivation. The KEK is wiped in finally, on
 * success and on error. Change-passphrase flows prove the current passphrase
 * themselves and then call this; the caller replaces the stored wrap with the
 * result in a compare-and-swap PUT.
 */
export async function rewrapAccountPassphrase(
  masterKey: Uint8Array,
  newPassphrase: string,
  salt: Uint8Array,
  rng?: Rng,
  iterations: number = PBKDF2_ITERATIONS,
): Promise<Uint8Array> {
  if (!isAcceptablePassphrase(newPassphrase)) throw new CryptoError("BAD_FORMAT");
  if (masterKey.length !== KEY_LEN) throw new CryptoError("BAD_FORMAT");
  if (salt.length !== SALT_LEN) throw new CryptoError("BAD_FORMAT");
  if (!Number.isInteger(iterations) || iterations < PBKDF2_ITERATIONS || iterations > MAX_ITERATIONS) {
    throw new CryptoError("BAD_FORMAT");
  }
  const kek = await derivePassphraseKek(newPassphrase, salt, iterations);
  try {
    return await wrapKey(kek, masterKey, WRAP_CONTEXT_ACCOUNT, rng);
  } finally {
    wipe(kek);
  }
}

/**
 * A fresh recovery wrap for the same master key: a new 15-byte secret drawn from
 * rng, its derived code, and the wrap of the master key under the recovery KEK.
 * BAD_FORMAT on a master key that is not 32 bytes or a salt that is not 16 bytes.
 * The secret and the KEK are wiped in finally, on success and on error; only the
 * derived code leaves the module and it is shown to the caller exactly once.
 */
export async function newRecoveryWrap(
  masterKey: Uint8Array,
  salt: Uint8Array,
  rng?: Rng,
): Promise<{ recoveryCode: string; mkWrappedRecovery: Uint8Array }> {
  if (masterKey.length !== KEY_LEN) throw new CryptoError("BAD_FORMAT");
  if (salt.length !== SALT_LEN) throw new CryptoError("BAD_FORMAT");
  let recoverySecret: Uint8Array | undefined;
  let kek: Uint8Array | undefined;
  try {
    recoverySecret = draw(rng, RECOVERY_SECRET_LEN);
    kek = await deriveRecoveryKek(recoverySecret, salt);
    const mkWrappedRecovery = await wrapKey(kek, masterKey, WRAP_CONTEXT_RECOVERY, rng);
    return { recoveryCode: recoveryCodeFromSecret(recoverySecret), mkWrappedRecovery };
  } finally {
    if (kek) wipe(kek);
    if (recoverySecret) wipe(recoverySecret);
  }
}

// --- Web Crypto helpers (no window/document here: the module runs in Node too) ---

function toBuffer(bytes: Uint8Array): ArrayBuffer {
  const out = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(out).set(bytes);
  return out;
}

/**
 * Copies `bytes` into a fresh ArrayBuffer, hands it to the Web Crypto call, and
 * zeroes the copy as soon as that call has returned — on success and on every
 * throw. A key object keeps its own copy of its material (the vectors prove it);
 * only the buffer SubtleCrypto was handed is wiped, so no secret copy outlives
 * the call.
 */
async function withWipedBuffer<T>(bytes: Uint8Array, call: (buffer: ArrayBuffer) => Promise<T>): Promise<T> {
  const buffer = toBuffer(bytes);
  try {
    return await call(buffer);
  } finally {
    wipe(new Uint8Array(buffer));
  }
}

function draw(rng: Rng | undefined, n: number): Uint8Array {
  const bytes = rng ? rng(n) : globalThis.crypto.getRandomValues(new Uint8Array(n));
  if (bytes.length !== n) throw new CryptoError("BAD_FORMAT");
  return bytes;
}

async function pbkdf2(password: ArrayBuffer, salt: Uint8Array, iterations: number): Promise<Uint8Array> {
  const material = await globalThis.crypto.subtle.importKey(
    "raw",
    password,
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const bits = await globalThis.crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: toBuffer(salt), iterations },
    material,
    KEY_LEN * 8,
  );
  return new Uint8Array(bits);
}

async function hkdf32(ikm: Uint8Array, salt: Uint8Array, info: Uint8Array): Promise<Uint8Array> {
  const material = await withWipedBuffer(ikm, (ikmBuffer) =>
    globalThis.crypto.subtle.importKey("raw", ikmBuffer, "HKDF", false, ["deriveBits"]),
  );
  const bits = await globalThis.crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: toBuffer(salt), info: toBuffer(info) },
    material,
    KEY_LEN * 8,
  );
  return new Uint8Array(bits);
}

async function importAesKey(raw: Uint8Array): Promise<CryptoKey> {
  return withWipedBuffer(raw, (rawBuffer) =>
    globalThis.crypto.subtle.importKey("raw", rawBuffer, { name: "AES-GCM" }, false, [
      "encrypt",
      "decrypt",
    ]),
  );
}

async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
  const digest = await withWipedBuffer(bytes, (bytesBuffer) =>
    globalThis.crypto.subtle.digest("SHA-256", bytesBuffer),
  );
  return new Uint8Array(digest);
}
