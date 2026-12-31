// Which documents may show the vault.
import { test } from "node:test";
import assert from "node:assert/strict";
import { enteredByClientNavigation } from "./document-guard.ts";

test("a document loaded from another page is reloaded before the vault shows", () => {
  for (const url of ["https://app.test/dashboard", "https://app.test/", "https://app.test/s/vault", "https://app.test/vaults"]) {
    assert.equal(enteredByClientNavigation(url), true, url);
  }
});

test("a document loaded from a vault address is not", () => {
  for (const url of ["https://app.test/vault", "https://app.test/vault/all?x=1", "https://app.test/vault/a/b"]) {
    assert.equal(enteredByClientNavigation(url), false, url);
  }
});

test("a browser that reports no navigation entry is left alone (no reload loop)", () => {
  assert.equal(enteredByClientNavigation(undefined), false);
  assert.equal(enteredByClientNavigation(""), false);
});
