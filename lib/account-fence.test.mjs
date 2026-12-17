// accountFenceOpen, under Node: whether the dashboard's parts may be shown for
// the account the server rendered the page for. node --test runs this file with
// the project's type stripping, as lib/account-settled.test.mjs imports its
// module.
// Run from dropitx-fe/: node --test lib/account-fence.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { accountFenceOpen } from "./account-fence.ts";

test("1. loading opens the fence, whatever the two accounts are", () => {
  assert.equal(accountFenceOpen(true, "u1", "u2"), true);
  assert.equal(accountFenceOpen(true, "u1", null), true);
  assert.equal(accountFenceOpen(true, null, "u1"), true);
  assert.equal(accountFenceOpen(true, null, null), true);
});

test("2. not loading: open for the same uid, and for no account against no account", () => {
  assert.equal(accountFenceOpen(false, "u1", "u1"), true);
  assert.equal(accountFenceOpen(false, null, null), true);
});

test("3. not loading: closed for u1 against u2", () => {
  assert.equal(accountFenceOpen(false, "u1", "u2"), false);
});

test("4. not loading: closed for u1 against no account, and for no account against u1", () => {
  assert.equal(accountFenceOpen(false, "u1", null), false);
  assert.equal(accountFenceOpen(false, null, "u1"), false);
});
