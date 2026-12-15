// Spec sections 2, 3 and 7 at the edges: encodings, passphrase policy, recovery mapping,
// link fragments, error hygiene.
import { test } from "node:test";
import assert from "node:assert/strict";
import { loadVectors } from "./test-support.mjs";
import {
  b64urlEncode,
  b64urlDecode,
  hexEncode,
  hexDecode,
  utf8Encode,
  utf8Decode,
  concatBytes,
  equalBytes,
  wipe,
  normalizePassphrase,
  isAcceptablePassphrase,
  recoveryCodeFromSecret,
  recoverySecretFromCode,
  createAccount,
  withKeyFragment,
  parseKeyFragment,
  stripFragment,
  dataKeyToFragment,
  CryptoError,
  PBKDF2_ITERATIONS,
} from "./index.ts";

const vectors = loadVectors();

test("base64url: no padding, strict decode", () => {
  assert.equal(b64urlEncode(new Uint8Array(0)), "");
  assert.equal(b64urlEncode(new Uint8Array([255])), "_w");
  assert.ok(!b64urlEncode(hexDecode("00")).includes("="));
  assert.ok(equalBytes(b64urlDecode(""), new Uint8Array(0)));
  assert.ok(equalBytes(b64urlDecode("_w"), new Uint8Array([255])));
  assert.ok(equalBytes(b64urlDecode("A-B_"), hexDecode("03e07f")));
  for (const bad of ["AA=", "A A", "A+B", "A/B", "AA.!", "á"]) {
    assert.throws(() => b64urlDecode(bad), CryptoError, `input ${JSON.stringify(bad)}`);
  }
  assert.throws(() => b64urlDecode("A"), CryptoError); // length % 4 == 1
});

test("hex: lower-case out, pairs in", () => {
  assert.equal(hexEncode(new Uint8Array([0, 1, 254, 255])), "0001feff");
  assert.ok(equalBytes(hexDecode("0001FEFF"), new Uint8Array([0, 1, 254, 255])));
  assert.throws(() => hexDecode("abc"), CryptoError);
  assert.throws(() => hexDecode("zz"), CryptoError);
});

test("utf8: strict decode", () => {
  assert.equal(utf8Decode(utf8Encode("báo 🔐")), "báo 🔐");
  assert.throws(() => utf8Decode(new Uint8Array([0xff, 0xfe])), Error);
  assert.throws(() => utf8Decode(new Uint8Array([0xc0, 0x80])), Error);
});

test("concat, equal, wipe", () => {
  assert.ok(equalBytes(concatBytes(new Uint8Array([1, 2]), new Uint8Array(), new Uint8Array([3])), hexDecode("010203")));
  assert.ok(!equalBytes(new Uint8Array([1, 2]), new Uint8Array([1, 2, 3])));
  const secret = new Uint8Array([9, 8, 7]);
  wipe(secret);
  assert.ok(equalBytes(secret, new Uint8Array(3)));
});

test("passphrase policy: NFC then 8..128 code points", () => {
  assert.equal(normalizePassphrase("e\u0301clair"), "éclair");
  assert.equal(isAcceptablePassphrase("1234567"), false);
  assert.equal(isAcceptablePassphrase("12345678"), true);
  assert.equal(isAcceptablePassphrase("🔐".repeat(8)), true);
  assert.equal(isAcceptablePassphrase("🔐".repeat(7)), false);
  assert.equal(isAcceptablePassphrase("a".repeat(128)), true);
  assert.equal(isAcceptablePassphrase("a".repeat(129)), false);
  assert.equal(isAcceptablePassphrase("e\u0301".repeat(8)), true); // 8 code points after NFC
});

test("recovery codes: grouped alphabet output, sloppy typing, look-alike mapping, rejection", () => {
  const secret = crypto.getRandomValues(new Uint8Array(15));
  const code = recoveryCodeFromSecret(secret);
  assert.match(code, /^[0-9A-HJKMNPQRSTVWXYZ]{4}(-[0-9A-HJKMNPQRSTVWXYZ]{4}){5}$/);
  assert.ok(equalBytes(recoverySecretFromCode(code), secret));
  assert.ok(equalBytes(recoverySecretFromCode(code.toLowerCase()), secret));
  assert.ok(equalBytes(recoverySecretFromCode(code.replace(/-/g, " ")), secret));

  // O -> 0 and I, L -> 1 on a code that contains those digits.
  const zeros = recoveryCodeFromSecret(new Uint8Array(15));
  const mappedZeros = zeros.split("").map((c) => (c === "0" ? "O" : c)).join("");
  assert.ok(mappedZeros.includes("O"));
  assert.ok(equalBytes(recoverySecretFromCode(mappedZeros), new Uint8Array(15)));
  const one = new Uint8Array(15);
  one[14] = 1;
  const ones = recoveryCodeFromSecret(one);
  const mappedOnes = ones.split("").map((c) => (c === "1" ? "L" : c)).join("");
  assert.ok(mappedOnes.includes("L"));
  assert.ok(equalBytes(recoverySecretFromCode(mappedOnes), one));

  for (const bad of [
    "QG09", // too short
    "QG09-ZC9Q-G2TS-QEJK-T0CS-636", // 23 symbols
    "QG09-ZC9Q-G2TS-QEJK-T0CS-636GG", // 26 symbols
    "QG09-ZC9Q-G2TS-QEJK-T0CS-U36G", // U is not in the alphabet
  ]) {
    assert.throws(() => recoverySecretFromCode(bad), CryptoError, `code ${bad}`);
  }
});

test("createAccount rejects unacceptable passphrases", async () => {
  await assert.rejects(createAccount("short"), CryptoError);
  await assert.rejects(createAccount("a".repeat(129)), CryptoError);
});

test("link fragments: append, replace, strip, parse", () => {
  const dataKey = b64urlDecode(vectors.fragment.dataKey);
  assert.equal(dataKeyToFragment(dataKey), "key=" + vectors.fragment.dataKey);
  const url = "https://dropitx.site/s/abc";
  assert.equal(withKeyFragment(url, dataKey), url + "#key=" + vectors.fragment.dataKey);
  assert.equal(withKeyFragment(url + "#old=1", dataKey), url + "#key=" + vectors.fragment.dataKey);
  assert.equal(stripFragment(withKeyFragment(url, dataKey)), url);
  assert.equal(stripFragment(url), url);
  assert.ok(equalBytes(parseKeyFragment("#key=" + vectors.fragment.dataKey) ?? new Uint8Array(0), dataKey));
  assert.ok(equalBytes(parseKeyFragment("key=" + vectors.fragment.dataKey) ?? new Uint8Array(0), dataKey));
  assert.equal(parseKeyFragment("#other=1"), null);
  assert.equal(parseKeyFragment("#"), null);
  assert.equal(parseKeyFragment("#key=not!valid"), null);
  assert.equal(parseKeyFragment("#key=" + "A".repeat(42)), null); // decodes to 31 bytes, not 32
});

test("errors: fixed messages, no secrets, correct name", () => {
  for (const code of ["BAD_FORMAT", "UNSUPPORTED_VERSION", "TOO_LARGE", "CORRUPT", "DECRYPT_FAILED", "WRONG_PASSPHRASE", "WRONG_RECOVERY_CODE"]) {
    const error = new CryptoError(code);
    assert.equal(error.code, code);
    assert.equal(error.name, "CryptoError");
    assert.ok(error.message.length > 0);
    assert.ok(!error.message.includes("secret"), code);
    assert.ok(!/passphrase text|key bytes/i.test(error.message), code);
  }
  assert.equal(PBKDF2_ITERATIONS, vectors.constants.pbkdf2Iterations);
});
