// UUID version 4 (contract section 2): random, lowercase with hyphens.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUuid } from "./uuid.ts";

const FORM = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

test("the form: 36 characters, lowercase hex with hyphens, version nibble 4", () => {
  for (let i = 0; i < 1_000; i += 1) {
    const id = randomUuid();
    assert.equal(id.length, 36);
    assert.match(id, FORM);
    assert.equal(id[14], "4"); // the version nibble
    assert.ok(["8", "9", "a", "b"].includes(id[19])); // the variant
  }
});

test("200,000 draws have no collision", () => {
  const seen = new Set();
  for (let i = 0; i < 200_000; i += 1) {
    const id = randomUuid();
    assert.equal(seen.has(id), false);
    seen.add(id);
  }
  assert.equal(seen.size, 200_000);
});

test("a random source that fails stops the caller; no fixed id comes back (ruling of 22 Dec 2026)", () => {
  const realGetRandomValues = globalThis.crypto.getRandomValues.bind(globalThis.crypto);
  globalThis.crypto.getRandomValues = () => {
    throw new Error("no random source");
  };
  try {
    assert.throws(() => randomUuid(), /no random source/);
  } finally {
    globalThis.crypto.getRandomValues = realGetRandomValues;
  }
});
