// The passphrase policy (lib/passphrase-policy.ts): the product minimum of 15
// code points (decided in the round-3 review: no second factor, OWASP treats
// under 15 as weak without MFA), the 128 ceiling, reader counting (surrogate
// pairs, combining sequences), NFC equivalence, the bundled common list (which
// keeps only entries of 15 or more code points), lone surrogates.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  assessPassphrase,
  isCommonPassphrase,
  PASSPHRASE_HINT,
  PASSPHRASE_UNCHECKED_HINT,
} from "./passphrase-policy.ts";

const BASE_14 = "qz7xk92vbw3m8n"; // 14 code points, not on the common list
const BASE_13 = "qz7xk92vbw3m8"; // 13 code points
const WORD_14 = "xkq2v9zu1wpm4r"; // 14 code points
const FOUR_WORDS = "tangerine vault soda quilt";

// U16 (PR 4a-2 item 15 b): a failed blocklist load is not cached. This file's
// first test: the blocklist has not loaded yet in this process, so the lazy
// import can be made to fail exactly once by breaking the global atob the
// loader decodes with. Every decode goes through a counting wrapper, so the
// reload after the failure is counted too.
test("a failed blocklist load is not cached: the next check loads again, in-flight checks share the load", async () => {
  const realAtob = globalThis.atob;
  let atobCalls = 0;
  const countingAtob = (text) => {
    atobCalls += 1;
    return realAtob(text);
  };
  globalThis.atob = () => {
    atobCalls += 1;
    throw new TypeError("the blocklist chunk failed to load");
  };
  // Two checks arriving during the one failing load share it (one decode call)
  // and both refuse (fail closed): the verdict is `unchecked` with the one
  // sentence, never an unhandled rejection.
  const results = await Promise.allSettled([assessPassphrase(FOUR_WORDS), assessPassphrase(BASE_14 + "r")]);
  assert.equal(atobCalls, 1, "the two checks shared the single in-flight load");
  for (const result of results) {
    assert.equal(result.status, "fulfilled", "a failed load answers, it does not reject");
    assert.equal(result.value.ok, false, "a failed load still refuses the passphrase");
    assert.equal(result.value.reason, "unchecked");
    assert.equal(result.value.hint, PASSPHRASE_UNCHECKED_HINT, "the sentence is the unchecked hint");
  }
  // The next check loads again and answers as on a fresh page.
  globalThis.atob = countingAtob;
  const verdict = await assessPassphrase(FOUR_WORDS);
  assert.equal(verdict.ok, true, JSON.stringify(verdict));
  assert.equal(atobCalls, 2, "the failed load was not cached: the second check loaded again");
  // A second failure cannot be forced from the test runner: the successful load
  // has set the module's digest index, which never reloads. Covered instead:
  // the share, the fail-closed refusal, and the reload after the failure.
  globalThis.atob = realAtob;
});

test("14 code points is too short and 15 code points has ok length", async () => {
  const short = await assessPassphrase(BASE_14);
  assert.equal([...BASE_14].length, 14);
  assert.equal(short.ok, false);
  assert.equal(short.reason, "too_short");
  assert.equal(short.hint, PASSPHRASE_HINT);
  const atMinimum = await assessPassphrase(BASE_14 + "r");
  assert.equal([...(BASE_14 + "r")].length, 15);
  assert.equal(atMinimum.ok, true, JSON.stringify(atMinimum));
  assert.equal(atMinimum.reason, undefined);
  assert.equal(atMinimum.hint, PASSPHRASE_HINT);
});

test("128 code points is accepted and 129 code points is too long", async () => {
  const atCeiling = BASE_13.repeat(9) + "qz7xk92vbw3"; // exactly 128 code points
  assert.equal([...atCeiling].length, 128);
  const ok = await assessPassphrase(atCeiling);
  assert.equal(ok.ok, true, JSON.stringify(ok));
  const over = atCeiling + "q";
  assert.equal([...over].length, 129);
  const long = await assessPassphrase(over);
  assert.equal(long.ok, false);
  assert.equal(long.reason, "too_long");
  assert.equal(long.hint, PASSPHRASE_HINT);
});

test("a surrogate pair counts as one code point, as a reader counts", async () => {
  // 13 + 1 = 14 code points: too short at the 15 minimum. A UTF-16-unit counter would read 15.
  const withPair = BASE_13 + "🔐";
  assert.equal(withPair.length, 15, "15 UTF-16 units");
  assert.equal([...withPair].length, 14, "14 code points");
  const short = await assessPassphrase(withPair);
  assert.equal(short.ok, false);
  assert.equal(short.reason, "too_short");
  // 13 + 2 pairs = 15 code points: length passes (and the words are not common).
  const twoPairs = BASE_13 + "🔐🔑";
  assert.equal([...twoPairs].length, 15);
  const ok = await assessPassphrase(twoPairs);
  assert.equal(ok.ok, true, JSON.stringify(ok));
});

test("a combining sequence composes before counting: NFC-equivalent inputs get the same verdict", async () => {
  // word_14 + combining acute is 16 raw code points but 15 after NFC: length ok.
  const decomposed = WORD_14 + "e\u0301";
  assert.equal([...decomposed].length, 16, "16 code points before NFC");
  const composed = await assessPassphrase(WORD_14 + "é");
  const verdict = await assessPassphrase(decomposed);
  assert.equal(composed.ok, true, JSON.stringify(composed));
  assert.deepEqual(verdict, composed, "NFC-equivalent inputs must get the same verdict");

  // One shorter: base_13 + e + combining acute is 15 raw code points, 14 after NFC: too short.
  const shortDecomposed = BASE_13 + "e\u0301";
  const shortComposed = await assessPassphrase(BASE_13 + "é");
  const shortVerdict = await assessPassphrase(shortDecomposed);
  assert.equal(shortVerdict.ok, false);
  assert.equal(shortVerdict.reason, "too_short");
  assert.deepEqual(shortVerdict, shortComposed);
});

test("the 15-code-point entries of the source are refused as common", async () => {
  // Every one is on the rebuilt list (entries of 15 or more code points of the
  // whole pinned source), and the common check runs before the length check.
  for (const input of [
    "passwordpassword",
    "qwertyuiopasdfgh",
    "aaaaaaaaaaaaaaa",
    "123456789012345",
    "1234567890123456",
  ]) {
    const verdict = await assessPassphrase(input);
    assert.equal(verdict.ok, false, input);
    assert.equal(verdict.reason, "common", input);
    assert.equal(verdict.hint, PASSPHRASE_HINT);
  }
});

test("short classics are still refused, now by the length below the 15 minimum", async () => {
  // The rebuilt list keeps only entries of 15 or more code points, so these no
  // longer sit on it; the length check refuses them instead. Refused either way.
  for (const input of ["password", "123456", "Password", "PASSWORD"]) {
    const verdict = await assessPassphrase(input);
    assert.equal(verdict.ok, false, input);
    assert.equal(verdict.reason, "too_short", input);
  }
});

test("isCommonPassphrase matches the list through NFC and lower casing", async () => {
  assert.equal(await isCommonPassphrase("passwordpassword"), true);
  assert.equal(await isCommonPassphrase("PASSWORDPASSWORD"), true, "the candidate is lowercased before hashing");
  assert.equal(await isCommonPassphrase("1234567890123456"), true);
  assert.equal(await isCommonPassphrase("qwertyuiopasdfgh"), true);
  assert.equal(await isCommonPassphrase("password"), false, "entries under 15 code points are not on the list");
  assert.equal(await isCommonPassphrase("123456"), false);
  assert.equal(await isCommonPassphrase(FOUR_WORDS), false);
  assert.equal(await isCommonPassphrase(BASE_14 + "r"), false);
});

test("a random four-word passphrase is accepted", async () => {
  const verdict = await assessPassphrase(FOUR_WORDS);
  assert.equal(verdict.ok, true, JSON.stringify(verdict));
  assert.equal(verdict.reason, undefined);
});

test("a lone surrogate is refused", async () => {
  const verdict = await assessPassphrase(BASE_14 + "\uD800");
  assert.equal(verdict.ok, false);
  assert.equal(verdict.reason, "lone_surrogate");
  // Even a long passphrase with a lone surrogate is refused.
  const long = await assessPassphrase(BASE_13.repeat(9) + "\uDFFF");
  assert.equal(long.ok, false);
  assert.equal(long.reason, "lone_surrogate");
});

// PR 4a-3 item 6: the policy's own buffers are wiped — the passphrase's UTF-8
// bytes handed to digest, and the full digest — on success and on a throw.
test("the policy's digest buffers are wiped: the passphrase bytes and the full digest", async () => {
  const subtle = globalThis.crypto.subtle;
  const realDigest = subtle.digest;
  const captured = [];
  const answers = [];
  let failNext = false;
  subtle.digest = function (...args) {
    const data = args[1];
    // The policy hands digest a Uint8Array view over its own exact-size buffer
    // (TextEncoder output); record that buffer.
    const isBuffer = data instanceof ArrayBuffer || ArrayBuffer.isView(data);
    const buffer = data instanceof ArrayBuffer ? data : (isBuffer ? data.buffer : null);
    if (isBuffer) captured.push({ buffer, atCapture: new Uint8Array(buffer).slice() });
    if (failNext && isBuffer) {
      failNext = false;
      throw new TypeError("the digest failed");
    }
    const result = realDigest.apply(this, args);
    if (result instanceof Promise) {
      return result.then((answered) => {
        // The digest's own answer: the full 32-byte digest the policy wipes before returning.
        answers.push({ buffer: answered, atCapture: new Uint8Array(answered).slice() });
        return answered;
      });
    }
    answers.push({ buffer: result, atCapture: new Uint8Array(result).slice() });
    return result;
  };
  try {
    const verdict = await assessPassphrase(FOUR_WORDS);
    assert.equal(verdict.ok, true, JSON.stringify(verdict));
    assert.ok(captured.length >= 1, "the digest input was captured");
    for (const entry of captured) {
      assert.ok(entry.atCapture.some((byte) => byte !== 0), "the buffer held the passphrase bytes");
      assert.ok(
        new Uint8Array(entry.buffer).every((byte) => byte === 0),
        "the passphrase byte copy reads all zero after the call",
      );
    }
    assert.ok(answers.length >= 1, "the digest's answer was captured");
    for (const answer of answers) {
      assert.ok(answer.atCapture.some((byte) => byte !== 0), "the answer buffer held the full digest");
      assert.ok(
        new Uint8Array(answer.buffer).every((byte) => byte === 0),
        "the full digest reads all zero after the call",
      );
    }

    // The throw path: the bytes are wiped all the same.
    captured.length = 0;
    answers.length = 0;
    failNext = true;
    await assert.rejects(isCommonPassphrase("some other passphrase here"), /the digest failed/);
    assert.ok(captured.length >= 1, "the failed call's buffer was captured");
    for (const entry of captured) {
      assert.ok(
        new Uint8Array(entry.buffer).every((byte) => byte === 0),
        "the passphrase byte copy reads all zero after the digest threw",
      );
    }
  } finally {
    subtle.digest = realDigest;
  }
});
