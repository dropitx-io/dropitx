import { test } from "node:test";
import assert from "node:assert/strict";
import { accountLeft } from "./account-left.ts";

test("A1: the account the page was opened for has not left", () => {
  assert.equal(accountLeft("uid-a", false, "uid-a"), null);
});

test("A2: nothing is decided while the sign-in state is still loading", () => {
  assert.equal(accountLeft("uid-a", true, null), null);
  assert.equal(accountLeft("uid-a", true, "uid-b"), null);
});

test("A3: another account, and a sign-out, are told apart", () => {
  assert.equal(accountLeft("uid-a", false, "uid-b"), "other-account");
  assert.equal(accountLeft("uid-a", false, null), "signed-out");
});
