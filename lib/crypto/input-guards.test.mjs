// Spec section 9, item 8: record and input guards. Each guard gives its CryptoError
// code and never another exception (no raw DOMException may leave the module).
import { test } from "node:test";
import assert from "node:assert/strict";
import { loadVectors, b64urlDecode, hexDecode } from "./test-support.mjs";
import {
  PBKDF2_ITERATIONS,
  MAX_ITERATIONS,
  DEFAULT_MAX_PLAIN,
  isAcceptablePassphrase,
  wrapKey,
  unwrapKey,
  wrapItemKey,
  unwrapItemKey,
  unlockAccount,
  recoverAccount,
  createAccount,
  encryptItem,
  decryptItem,
  validateItemMeta,
  withKeyFragment,
  WRAP_CONTEXT_ACCOUNT,
  CryptoError,
  equalBytes,
  concatBytes,
  b64urlEncode,
  utf8Encode,
} from "./index.ts";

const vectors = loadVectors();
const account = vectors.account;
const salt = hexDecode(account.accountSalt);
const mkWrappedPass = b64urlDecode(account.mkWrappedPass);
const passphrase = account.passphrase;
const META = { v: 1, name: "guard.bin", mime: "application/octet-stream", kind: "binary" };
const META_LEN = utf8Encode(JSON.stringify(META)).length; // plain_len = 4 + META_LEN + content

function junk(n) {
  return crypto.getRandomValues(new Uint8Array(n));
}

async function rejectsCode(run, code, label) {
  await assert.rejects(
    run,
    (error) => error instanceof CryptoError && error.code === code,
    `${label}: expected ${code}`,
  );
}

test("a salt that is not 16 bytes is rejected before any derivation", async () => {
  for (const badSalt of [new Uint8Array(0), new Uint8Array(15), new Uint8Array(17)]) {
    await rejectsCode(
      unlockAccount(passphrase, badSalt, mkWrappedPass),
      "BAD_FORMAT",
      `unlock with ${badSalt.length}-byte salt`,
    );
    await rejectsCode(
      recoverAccount(account.recoveryCode, badSalt, b64urlDecode(account.mkWrappedRecovery)),
      "BAD_FORMAT",
      `recover with ${badSalt.length}-byte salt`,
    );
  }
});

test("iterations outside 600000..10000000 are rejected: 599999, 10000001, NaN, 1.5", async () => {
  assert.equal(MAX_ITERATIONS, 10000000);
  for (const iterations of [599999, MAX_ITERATIONS + 1, NaN, 1.5]) {
    await rejectsCode(
      unlockAccount(passphrase, salt, mkWrappedPass, iterations),
      "BAD_FORMAT",
      `iterations=${iterations}`,
    );
  }
});

test("a wrap that is not exactly 60 bytes is CORRUPT: 59 and 61", async () => {
  const kek = hexDecode(account.kekPass);
  const short = mkWrappedPass.slice(0, 59);
  const long = concatBytes(mkWrappedPass, new Uint8Array(1));
  assert.equal(short.length, 59);
  assert.equal(long.length, 61);
  for (const [wrap, label] of [[short, "59"], [long, "61"]]) {
    await rejectsCode(unwrapKey(kek, wrap, WRAP_CONTEXT_ACCOUNT), "CORRUPT", `wrap of ${label} bytes`);
    // Through unlockAccount the same bytes stay CORRUPT, not WRONG_PASSPHRASE.
    await rejectsCode(unlockAccount(passphrase, salt, wrap), "CORRUPT", `unlock with a ${label}-byte wrap`);
  }
});

test("a wrap built from a 31-byte key is 59 bytes: CORRUPT on the wrap-length check", async () => {
  const kek = hexDecode(account.kekPass);
  const shortWrap = await wrapKey(kek, junk(31), WRAP_CONTEXT_ACCOUNT);
  assert.equal(shortWrap.length, 59);
  await rejectsCode(unwrapKey(kek, shortWrap, WRAP_CONTEXT_ACCOUNT), "CORRUPT", "wrap of a 31-byte key");
});

test("a passphrase with a lone surrogate is unacceptable, in createAccount and in a name", async () => {
  const withSurrogate = "abc\uD800defg"; // 8 code points: passes the length floor, fails the surrogate check
  assert.equal([...withSurrogate].length, 8);
  assert.equal(isAcceptablePassphrase(withSurrogate), false);
  await rejectsCode(createAccount(withSurrogate), "BAD_FORMAT", "createAccount with a lone surrogate");
  assert.throws(
    () => validateItemMeta({ v: 1, name: "a\uD800b.md", mime: "text/markdown", kind: "text" }),
    (error) => error instanceof CryptoError && error.code === "BAD_FORMAT",
  );
});

test("base64url decoding is canonical: non-canonical trailing bits and 4k+1 lengths are rejected", () => {
  // One byte = two symbols; the second symbol carries 2 data bits and 4 padding bits.
  // 0xAE = 10101110b -> "rg" ('g' = 100000, padding zero). 'h' = 100001: same 2 data
  // bits, non-zero padding — the same bytes in a spelling the encoder never emits.
  const canonical = b64urlEncode(new Uint8Array([0xae]));
  assert.equal(canonical, "rg");
  const sloppy = canonical[0] + "h";
  assert.notEqual(sloppy, canonical);
  assert.deepEqual([...b64urlDecode(canonical)], [0xae]);
  assert.throws(
    () => b64urlDecode(sloppy),
    (error) => error instanceof CryptoError && error.code === "BAD_FORMAT",
    "non-canonical spelling must be rejected",
  );
  assert.throws(
    () => b64urlDecode("A"),
    (error) => error instanceof CryptoError && error.code === "BAD_FORMAT",
    "length 4k+1 must be rejected",
  );
});

test("a 15-byte data key gives a CryptoError, never another exception", async () => {
  const encrypted = await encryptItem(new Uint8Array(64), META);
  await rejectsCode(decryptItem(encrypted.container, junk(15)), "BAD_FORMAT", "decrypt with a 15-byte data key");
  // On encrypt: a hostile rng draws a wrong-length data key.
  const shortRng = (n) => (n === 32 ? new Uint8Array(15) : junk(n));
  await rejectsCode(encryptItem(new Uint8Array(64), META, shortRng), "BAD_FORMAT", "encrypt with a 15-byte drawn key");
});

test("encryptItem rejects a maxPlainSize that is not a non-negative safe integer", async () => {
  for (const bad of [NaN, -1, 1.5, "100", Infinity]) {
    await rejectsCode(
      encryptItem(new Uint8Array(16), META, undefined, { maxPlainSize: bad }),
      "BAD_FORMAT",
      `encrypt maxPlainSize=${String(bad)}`,
    );
  }
});

test("wrapItemKey rejects wrong-length dataKey and itemWrapKey with BAD_FORMAT, never a DOMException", async () => {
  const encrypted = await encryptItem(new Uint8Array(16), META);
  const dataKey = encrypted.dataKey;
  for (const length of [0, 16, 31, 33]) {
    await rejectsCode(wrapItemKey(encrypted.container, junk(length), dataKey), "BAD_FORMAT", `dataKey of ${length} bytes`);
    await rejectsCode(wrapItemKey(encrypted.container, dataKey, junk(length)), "BAD_FORMAT", `itemWrapKey of ${length} bytes`);
  }
});

test("unwrapItemKey rejects a wrong-length itemWrapKey with BAD_FORMAT, never a DOMException", async () => {
  const encrypted = await encryptItem(new Uint8Array(16), META);
  const wrapped = await wrapItemKey(encrypted.container, encrypted.dataKey, junk(32));
  for (const length of [0, 16, 31, 33]) {
    await rejectsCode(
      unwrapItemKey(encrypted.container, wrapped, junk(length)),
      "BAD_FORMAT",
      `itemWrapKey of ${length} bytes`,
    );
  }
});

test("decryptItem rejects a maxPlainSize that is not a non-negative safe integer", async () => {
  const encrypted = await encryptItem(new Uint8Array(64), META);
  for (const bad of [NaN, -1, 1.5, "100", Infinity]) {
    await rejectsCode(decryptItem(encrypted.container, encrypted.dataKey, { maxPlainSize: bad }), "BAD_FORMAT", `decrypt maxPlainSize=${String(bad)}`);
  }
});

test("encryptItem enforces the writer cap: one byte over DEFAULT_MAX_PLAIN is TOO_LARGE", async () => {
  await rejectsCode(
    encryptItem(new Uint8Array(DEFAULT_MAX_PLAIN + 1), META),
    "TOO_LARGE",
    "plaintext one byte over the cap",
  );
  // The same guard at a small caller cap: plain_len exactly the cap passes, one over fails.
  const atCap = await encryptItem(new Uint8Array(100 - 4 - META_LEN), META, undefined, { maxPlainSize: 100 });
  assert.ok(atCap.container.length > 0);
  await rejectsCode(
    encryptItem(new Uint8Array(101 - 4 - META_LEN), META, undefined, { maxPlainSize: 100 }),
    "TOO_LARGE",
    "one over a caller cap",
  );
});

test("withKeyFragment rejects a key that is not 32 bytes", () => {
  assert.throws(
    () => withKeyFragment("https://dropitx.site/s/demo", junk(31)),
    (error) => error instanceof CryptoError && error.code === "BAD_FORMAT",
  );
  assert.throws(
    () => withKeyFragment("https://dropitx.site/s/demo", junk(33)),
    (error) => error instanceof CryptoError && error.code === "BAD_FORMAT",
  );
});

test("sanity: the honest vector pair still unlocks and unwraps after the guards", async () => {
  const unlocked = await unlockAccount(passphrase, salt, mkWrappedPass, PBKDF2_ITERATIONS);
  assert.ok(equalBytes(unlocked, hexDecode(account.masterKey)));
  const dataKey = b64urlDecode(vectors.fragment.dataKey);
  const fragment = withKeyFragment("https://dropitx.site/s/demo", dataKey);
  assert.ok(fragment.endsWith("#key=" + b64urlEncode(dataKey)));
});

test("guards compose: concat keeps the honest pair decryptable", async () => {
  const encrypted = await encryptItem(new Uint8Array(10), META);
  const again = await decryptItem(concatBytes(encrypted.container.slice(0)), encrypted.dataKey);
  assert.equal(again.plaintext.length, 10);
});
