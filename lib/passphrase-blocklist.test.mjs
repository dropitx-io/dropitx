// The generated blocklist (lib/passphrase-blocklist.generated.ts): one sorted
// 16-byte digest per distinct entry of the pinned SecLists source whose
// NFC-lowercased form has at least 15 code points (the product minimum), the
// header recording the rule, the count and the unchanged pin, and known
// 15-code-point passwords decoding into it at the documented hash.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const GENERATED_PATH = fileURLToPath(new URL("./passphrase-blocklist.generated.ts", import.meta.url));
const PINNED_COMMIT = "2d5dc7504a40962c53f932a6d9d5ece4b213dfc6";
const SOURCE_SHA256 = "1843265e3860a97f417b2236dfa332a0d93b38efef0fee1a0a291fdba5458478";
/** The rule the generator applies, mirrored here so a silent change cannot pass. */
const MIN_ENTRY_CODE_POINTS = 15;

function digestHex(entry) {
  const normalized = entry.normalize("NFC").toLowerCase();
  return createHash("sha256").update(Buffer.from(normalized, "utf8")).digest().subarray(0, 16).toString("hex");
}

function loadBlocklist() {
  const source = readFileSync(GENERATED_PATH, "utf8");
  const match = source.match(/COMMON_PASSPHRASE_DIGESTS_B64 =\n  "([^"]+)"/);
  assert.ok(match, "the generated file exports COMMON_PASSPHRASE_DIGESTS_B64");
  const bytes = Buffer.from(match[1], "base64");
  assert.equal(bytes.length % 16, 0, "the base64 payload is whole 16-byte digests");
  const hexes = [];
  for (let offset = 0; offset < bytes.length; offset += 16) {
    hexes.push(bytes.subarray(offset, offset + 16).toString("hex"));
  }
  const headerCount = source.match(/Entries kept: (\d+)/);
  assert.ok(headerCount, "the header states the entry count");
  return { source, hexes, headerCount: Number(headerCount[1]) };
}

function present(sortedHexes, entry) {
  const digest = digestHex(entry);
  let low = 0;
  let high = sortedHexes.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (sortedHexes[mid] === digest) return true;
    if (sortedHexes[mid] < digest) low = mid + 1;
    else high = mid - 1;
  }
  return false;
}

test("the decoded count equals the count the header states", () => {
  const { hexes, headerCount } = loadBlocklist();
  assert.equal(hexes.length, headerCount);
});

test("the header keeps the pin and the source sha unchanged", () => {
  const { source } = loadBlocklist();
  assert.match(source, new RegExp(`Pinned commit: ${PINNED_COMMIT}`));
  assert.match(source, new RegExp(`Source sha256: ${SOURCE_SHA256}`));
});

test("the header states the rule: entries of the minimum length only, one digest per distinct entry", () => {
  const { source } = loadBlocklist();
  assert.match(
    source,
    new RegExp(`least ${MIN_ENTRY_CODE_POINTS} code points`),
    "the header names the minimum length the generator kept",
  );
  assert.match(source, /one SHA-256 digest per distinct entry/);
});

test("the generated digests are sorted and distinct", () => {
  const { hexes } = loadBlocklist();
  const sorted = hexes.slice().sort();
  assert.deepEqual(hexes, sorted);
  assert.equal(new Set(hexes).size, hexes.length, "one digest per distinct entry");
});

test("the generated file records repository, path, pinned commit and license", () => {
  const { source } = loadBlocklist();
  assert.match(source, /Repository: https:\/\/github\.com\/danielmiessler\/SecLists/);
  assert.match(source, /Passwords\/Common-Credentials\/10-million-password-list-top-1000000\.txt/);
  assert.match(source, /Pinned commit: [0-9a-f]{40}/);
  assert.match(source, /License: MIT/);
});

test("known 15-code-point passwords decode into the list; real passphrases and short classics do not", () => {
  const { hexes } = loadBlocklist();
  // All five sit in the whole pinned source at 15 or more code points.
  assert.equal(present(hexes, "passwordpassword"), true);
  assert.equal(present(hexes, "qwertyuiopasdfgh"), true);
  assert.equal(present(hexes, "aaaaaaaaaaaaaaa"), true);
  assert.equal(present(hexes, "123456789012345"), true);
  assert.equal(present(hexes, "1234567890123456"), true);
  assert.equal(present(hexes, "PASSWORDPASSWORD"), true, "the generator lowercases before hashing");
  // Under the minimum they are refused by length, not by the list.
  assert.equal(present(hexes, "password"), false);
  assert.equal(present(hexes, "123456"), false);
  assert.equal(present(hexes, "tangerine vault soda quilt"), false);
});
