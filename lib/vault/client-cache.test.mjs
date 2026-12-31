// The client cache (brief F2): no React, so it runs under Node. Each test
// starts from an empty cache.
import { test } from "node:test";
import assert from "node:assert/strict";
import { getClient, dropClient, keepOnlyAccount, __resetClientCache } from "./client-cache.ts";

function clientStub(uid) {
  return { uid };
}

test("X1: two calls with one uid call open once and answer the same promise", async () => {
  __resetClientCache();
  let calls = 0;
  const open = async (uid) => {
    calls += 1;
    return clientStub(uid);
  };
  const a = getClient("u1", open);
  const b = getClient("u1", open);
  assert.equal(a, b, "the same promise object");
  assert.equal(await a, await b);
  assert.equal((await a).uid, "u1");
  const c = getClient("u1", open);
  assert.equal(c, a, "a third call is still the first promise");
  assert.equal(calls, 1);
});

test("X2: when open rejects, the next call calls open again", async () => {
  __resetClientCache();
  let calls = 0;
  const open = async (uid) => {
    calls += 1;
    if (calls === 1) throw new Error("first open fails");
    return clientStub(uid);
  };
  await assert.rejects(getClient("u2", open), /first open fails/);
  const second = await getClient("u2", open);
  assert.equal(second.uid, "u2");
  assert.equal(calls, 2);
  const again = await getClient("u2", open);
  assert.equal(again, second, "a settled client is not opened again");
  assert.equal(calls, 2);
});

test("X3: keepOnlyAccount(uid) drops every other uid and keeps that one", async () => {
  __resetClientCache();
  let calls = 0;
  const open = async (uid) => {
    calls += 1;
    return clientStub(uid);
  };
  const a = getClient("a", open);
  const b = getClient("b", open);
  const c = getClient("c", open);
  assert.equal(calls, 3);
  keepOnlyAccount("b");
  assert.equal(await getClient("b", open), await b, "b is kept without a new open");
  assert.equal(calls, 3);
  assert.notEqual(getClient("c", open), c, "c was dropped, so a new open starts");
  assert.equal(calls, 4);
  const aAgain = getClient("a", open);
  assert.notEqual(aAgain, a, "a was dropped, so a new open starts");
  assert.equal(await aAgain, await aAgain);
  assert.equal(calls, 5);
  dropClient("a");
  const aThird = getClient("a", open);
  assert.notEqual(aThird, aAgain, "dropClient makes the next call open again");
  assert.equal((await aThird).uid, "a");
  assert.equal(calls, 6);
});

test("X4: a rejected promise is never answered twice", async () => {
  __resetClientCache();
  let calls = 0;
  const open = async () => {
    calls += 1;
    throw new Error(`boom ${calls}`);
  };
  const first = getClient("u4", open);
  let firstRejections = 0;
  first.catch(() => {
    firstRejections += 1;
  });
  await assert.rejects(first, /boom 1/);
  // The failed entry is gone: the next caller opens again and gets its own
  // promise and its own rejection, never the first one's.
  const second = getClient("u4", open);
  assert.notEqual(second, first);
  await assert.rejects(second, /boom 2/);
  assert.equal(calls, 2);
  assert.equal(firstRejections, 1, "the first caller saw its rejection exactly once");
  await assert.rejects(getClient("u4", open), /boom 3/);
  assert.equal(firstRejections, 1, "and it was never answered again");
});
