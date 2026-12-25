// isSameAccount, under Node: whether the account the auth SDK holds now is the
// one a part of the page was shown for. node --test runs this file with the
// project's type stripping, as lib/account-fence.test.mjs imports its module.
// Run from dropitx-fe/: node --test lib/same-account.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { isSameAccount } from "./same-account.ts";

test("1. the same account is the same account", () => {
  assert.equal(isSameAccount("u1", "u1"), true);
});

test("2. another account is not", () => {
  assert.equal(isSameAccount("u2", "u1"), false);
  assert.equal(isSameAccount("u1", "u2"), false);
});

test("3. an account against no account is not, both ways", () => {
  assert.equal(isSameAccount("u1", null), false);
  assert.equal(isSameAccount(null, "u1"), false);
});

test("4. no account against no account is the same", () => {
  assert.equal(isSameAccount(null, null), true);
});

test("5. undefined counts as no account", () => {
  assert.equal(isSameAccount(undefined, null), true);
  assert.equal(isSameAccount(undefined, null), isSameAccount(null, null));
});
