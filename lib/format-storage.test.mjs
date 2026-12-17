// T5: the storage line's numbers — decimal units, as the plans promise them.
// Run from dropitx-fe/: node --test lib/format-storage.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { formatStorageBytes, formatStorageLine } from "./format-storage.ts";

test("formatStorageBytes reads bytes, then decimal units", () => {
  assert.equal(formatStorageBytes(0), "0 bytes");
  assert.equal(formatStorageBytes(999), "999 bytes");
  assert.equal(formatStorageBytes(1000), "1 kB");
  assert.equal(formatStorageBytes(12345678), "12 MB");
  assert.equal(formatStorageBytes(1234567), "1.2 MB");
  assert.equal(formatStorageBytes(1000000000), "1 GB");
  assert.equal(formatStorageBytes(5000000000), "5 GB");
});

test("formatStorageLine prints a usage above the limit as the real number", () => {
  assert.equal(formatStorageLine(1234567890, 1000000000), "1.2 GB of 1 GB used");
  assert.equal(formatStorageLine(12300000, 1000000000), "12 MB of 1 GB used");
});
