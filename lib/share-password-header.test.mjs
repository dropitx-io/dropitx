// Run from the repo root: node --test lib/share-password-header.test.mjs
// G1 companion: comments of a password share need the password the page already unlocked with.
import { test } from "node:test";
import assert from "node:assert/strict";
import { SHARE_PASSWORD_HEADER, withSharePassword } from "./share-password-header.ts";

test("the header name matches the API", () => {
  assert.equal(SHARE_PASSWORD_HEADER, "X-Share-Password");
});

test("a password is added next to the auth headers", () => {
  assert.deepEqual(withSharePassword({ Authorization: "Bearer t" }, "hunter2"), {
    Authorization: "Bearer t",
    "X-Share-Password": "hunter2",
  });
});

test("no password, no header", () => {
  assert.deepEqual(withSharePassword({ Authorization: "Bearer t" }, undefined), { Authorization: "Bearer t" });
  assert.deepEqual(withSharePassword({}, ""), {});
});
