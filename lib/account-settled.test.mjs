// settleAccount and ownChangeMade, under Node: what the auth provider does with
// the SDK's report of the signed-in account, and how a change this tab starts
// itself is marked so it is not taken for another tab's. node --test runs this
// file with the project's type stripping, as lib/account-key-session.test.mjs
// imports its module.
// Run from dropitx-fe/: node --test lib/account-settled.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { settleAccount, ownChangeMade } from "./account-settled.ts";

test("1. the tab's first report only settles the account", () => {
  assert.deepEqual(settleAccount(null, { uid: "u1", own: false }), {
    settled: { uid: "u1" },
    follow: false,
  });
  assert.deepEqual(settleAccount(null, { uid: null, own: false }), {
    settled: { uid: null },
    follow: false,
  });
});

test("2. a change this tab made itself is not followed", () => {
  const out = settleAccount({ uid: "u1" }, { uid: null, own: true });
  assert.equal(out.follow, false);
  assert.deepEqual(out.settled, { uid: null });
});

test("3. the same account again is not followed", () => {
  assert.equal(settleAccount({ uid: "u1" }, { uid: "u1", own: false }).follow, false);
});

test("4. another account, changed in another tab, is followed", () => {
  const out = settleAccount({ uid: "u1" }, { uid: "u2", own: false });
  assert.equal(out.follow, true);
  assert.deepEqual(out.settled, { uid: "u2" });
});

test("5. a sign-out in another tab is followed", () => {
  const out = settleAccount({ uid: "u1" }, { uid: null, own: false });
  assert.equal(out.follow, true);
  assert.deepEqual(out.settled, { uid: null });
});

test("6. ownChangeMade holds the flag up while the change is in flight", async () => {
  const flag = { current: false };
  const seen = await ownChangeMade(flag, () => Promise.resolve(flag.current));
  assert.equal(seen, true);
  assert.equal(flag.current, false);
});

test("7. ownChangeMade puts the flag down when the change fails", async () => {
  const flag = { current: false };
  const boom = new Error("the change failed");
  await assert.rejects(
    ownChangeMade(flag, () => Promise.reject(boom)),
    (err) => err === boom,
  );
  assert.equal(flag.current, false);
});

test("8. ownChangeMade returns what the change returns", async () => {
  const flag = { current: false };
  const value = { token: "tok" };
  assert.equal(await ownChangeMade(flag, () => Promise.resolve(value)), value);
});

test("9. ownChangeMade leaves the flag up when the change is still pending", () => {
  const flag = { current: false };
  // The flag goes up synchronously, before the first await: reading it right
  // after the call, before a microtask runs, sees it up while `run` pends.
  const pending = ownChangeMade(flag, () => new Promise(() => {}));
  assert.equal(flag.current, true);
  assert.ok(pending instanceof Promise);
});

test("10. settleAccount never keeps its input", () => {
  const settled = { uid: "u1" };
  const out = settleAccount(settled, { uid: "u1", own: false });
  assert.notEqual(out.settled, settled);
  settled.uid = "mutated-after";
  assert.equal(out.settled.uid, "u1");
});
