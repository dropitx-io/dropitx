// The passphrase policy (lib/passphrase-policy.ts): the product minimum of 12
// code points, the 128 ceiling, reader counting (surrogate pairs, combining
// sequences), NFC equivalence, the bundled common list, lone surrogates.
import { test } from "node:test";
import assert from "node:assert/strict";
import { assessPassphrase, isCommonPassphrase, PASSPHRASE_HINT } from "./passphrase-policy.ts";

const BASE_10 = "qz7xk92vbw"; // 10 code points, not on the common list
const BASE_8 = "qz7xk92v"; // 8 code points
const WORD_11 = "xkq2v9zu1wp"; // 11 code points
const FOUR_WORDS = "tangerine vault soda quilt";

test("11 code points is too short and 12 code points has ok length", async () => {
  const short = await assessPassphrase(BASE_10 + "e");
  assert.equal([...(BASE_10 + "e")].length, 11);
  assert.equal(short.ok, false);
  assert.equal(short.reason, "too_short");
  assert.equal(short.hint, PASSPHRASE_HINT);
  const atMinimum = await assessPassphrase(BASE_10 + "ex");
  assert.equal([...(BASE_10 + "ex")].length, 12);
  assert.equal(atMinimum.ok, true, JSON.stringify(atMinimum));
  assert.equal(atMinimum.reason, undefined);
  assert.equal(atMinimum.hint, PASSPHRASE_HINT);
});

test("128 code points is accepted and 129 code points is too long", async () => {
  const atCeiling = BASE_8.repeat(16); // exactly 128 code points
  assert.equal([...atCeiling].length, 128);
  const ok = await assessPassphrase(atCeiling);
  assert.equal(ok.ok, true, JSON.stringify(ok));
  const over = BASE_8.repeat(16) + "q";
  assert.equal([...over].length, 129);
  const long = await assessPassphrase(over);
  assert.equal(long.ok, false);
  assert.equal(long.reason, "too_long");
  assert.equal(long.hint, PASSPHRASE_HINT);
});

test("a surrogate pair counts as one code point, as a reader counts", async () => {
  // 10 + 1 = 11 code points: too short. A UTF-16-unit counter would read 12.
  const withPair = BASE_10 + "🔐";
  assert.equal(withPair.length, 12, "12 UTF-16 units");
  assert.equal([...withPair].length, 11, "11 code points");
  const short = await assessPassphrase(withPair);
  assert.equal(short.ok, false);
  assert.equal(short.reason, "too_short");
  // 10 + 2 pairs = 12 code points: length passes (and the words are not common).
  const twoPairs = BASE_10 + "🔐🔑";
  assert.equal([...twoPairs].length, 12);
  const ok = await assessPassphrase(twoPairs);
  assert.equal(ok.ok, true, JSON.stringify(ok));
});

test("a combining sequence composes before counting: NFC-equivalent inputs get the same verdict", async () => {
  // word_11 + e + combining acute is 13 raw code points but 12 after NFC: length ok.
  const decomposed = WORD_11 + "e\u0301";
  assert.equal([...decomposed].length, 13, "13 code points before NFC");
  const composed = await assessPassphrase(WORD_11 + "é");
  const verdict = await assessPassphrase(decomposed);
  assert.equal(composed.ok, true, JSON.stringify(composed));
  assert.deepEqual(verdict, composed, "NFC-equivalent inputs must get the same verdict");

  // One shorter: base_10 + e + combining acute is 12 raw code points, 11 after NFC: too short.
  const shortDecomposed = BASE_10 + "e\u0301";
  const shortComposed = await assessPassphrase(BASE_10 + "é");
  const shortVerdict = await assessPassphrase(shortDecomposed);
  assert.equal(shortVerdict.ok, false);
  assert.equal(shortVerdict.reason, "too_short");
  assert.deepEqual(shortVerdict, shortComposed);
});

test("password, 123456, Password and PASSWORD are refused as common", async () => {
  for (const input of ["password", "123456", "Password", "PASSWORD"]) {
    const verdict = await assessPassphrase(input);
    assert.equal(verdict.ok, false, input);
    assert.equal(verdict.reason, "common", input);
    assert.equal(verdict.hint, PASSPHRASE_HINT);
  }
});

test("isCommonPassphrase matches the list through NFC and lower casing", async () => {
  assert.equal(await isCommonPassphrase("password"), true);
  assert.equal(await isCommonPassphrase("123456"), true);
  assert.equal(await isCommonPassphrase("PASSWORD"), true);
  assert.equal(await isCommonPassphrase("PaSsWoRd"), true, "the candidate is lowercased before hashing");
  assert.equal(await isCommonPassphrase("qwerty"), true);
  assert.equal(await isCommonPassphrase(FOUR_WORDS), false);
  assert.equal(await isCommonPassphrase(BASE_10 + "ex"), false);
});

test("a random four-word passphrase is accepted", async () => {
  const verdict = await assessPassphrase(FOUR_WORDS);
  assert.equal(verdict.ok, true, JSON.stringify(verdict));
  assert.equal(verdict.reason, undefined);
});

test("a lone surrogate is refused", async () => {
  const verdict = await assessPassphrase(BASE_10 + "ex\uD800");
  assert.equal(verdict.ok, false);
  assert.equal(verdict.reason, "lone_surrogate");
  // Even a long passphrase with a lone surrogate is refused.
  const long = await assessPassphrase(BASE_8.repeat(16) + "\uDFFF");
  assert.equal(long.ok, false);
  assert.equal(long.reason, "lone_surrogate");
});
