// The generated blocklist (lib/passphrase-blocklist.generated.ts): 10,000 sorted
// 16-byte digests, header records the pinned source, and known passwords decode
// into it at the documented hash.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const GENERATED_PATH = fileURLToPath(new URL("./passphrase-blocklist.generated.ts", import.meta.url));

function digestHex(entry) {
  const normalized = entry.normalize("NFC").toLowerCase();
  return createHash("sha256").update(Buffer.from(normalized, "utf8")).digest().subarray(0, 16).toString("hex");
}

function loadDigestIndex() {
  const mod = readFileSync(GENERATED_PATH, "utf8");
  const match = mod.match(/COMMON_PASSPHRASE_DIGESTS_B64 =\n  "([^"]+)"/);
  assert.ok(match, "the generated file exports COMMON_PASSPHRASE_DIGESTS_B64");
  const bytes = Buffer.from(match[1], "base64");
  const hexes = [];
  for (let offset = 0; offset < bytes.length; offset += 16) {
    hexes.push(bytes.subarray(offset, offset + 16).toString("hex"));
  }
  return { source: mod, hexes };
}

test("the generated file has exactly 10,000 entries", () => {
  const { hexes } = loadDigestIndex();
  assert.equal(hexes.length, 10000);
});

test("the generated digests are sorted", () => {
  const { hexes } = loadDigestIndex();
  const sorted = hexes.slice().sort();
  assert.deepEqual(hexes, sorted);
});

test("the generated file records repository, path, pinned commit and license", () => {
  const { source } = loadDigestIndex();
  assert.match(source, /Repository: https:\/\/github\.com\/danielmiessler\/SecLists/);
  assert.match(source, /Passwords\/Common-Credentials\/10-million-password-list-top-1000000\.txt/);
  assert.match(source, /Pinned commit: [0-9a-f]{40}/);
  assert.match(source, /License: MIT/);
});

test("known common passwords decode into the list; real passphrases do not", () => {
  const { hexes } = loadDigestIndex();
  function present(entry) {
    const digest = digestHex(entry);
    let low = 0;
    let high = hexes.length - 1;
    while (low <= high) {
      const mid = (low + high) >> 1;
      if (hexes[mid] === digest) return true;
      if (hexes[mid] < digest) low = mid + 1;
      else high = mid - 1;
    }
    return false;
  }
  assert.equal(present("password"), true);
  assert.equal(present("123456"), true);
  assert.equal(present("PASSWORD"), true, "the generator lowercases before hashing");
  assert.equal(present("tangerine vault soda quilt"), false);
});
