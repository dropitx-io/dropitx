// The account decision of an authenticated call, under Node: which account
// signs a request, and when a 401 may be retried. The rule: a retried request
// keeps the account that signed the first one.
import { test } from "node:test";
import assert from "node:assert/strict";
import { fetchAsSignedInAccount } from "./auth-fetch.ts";

/** A fake signed-in account recording every getIdToken call. */
function account(uid, token, refreshedToken = `${token}r`) {
  const tokenCalls = [];
  return {
    uid,
    tokenCalls,
    getIdToken: async (forceRefresh) => {
      tokenCalls.push(forceRefresh);
      return forceRefresh ? refreshedToken : token;
    },
  };
}

/** A fake network recording every request (input, method, headers, body). */
function network(handler) {
  const requests = [];
  const doFetch = async (input, init) => {
    const headers = new Headers(init?.headers);
    const request = { input, method: init?.method ?? "GET", headers, body: init?.body };
    requests.push(request);
    return handler(request, requests.length);
  };
  return { doFetch, requests };
}

const url = (path) => `http://api.local${path}`;
const answer = (status, token) => {
  const res = new Response("{}", { status });
  res.__madeBy = token ?? status;
  return res;
};

function call(args) {
  return fetchAsSignedInAccount({ url, ...args });
}

test("a 401 as the same account is retried once, with its refreshed token, the same method, path and body", async () => {
  const holder = { current: account("u1", "t1", "t1r") };
  const second = answer(200, "second");
  const api = network((request, n) => (n === 1 ? answer(401, "first") : second));
  const returned = await call({
    path: "/api/items",
    options: { method: "POST", body: JSON.stringify({ a: 1 }) },
    currentUser: () => holder.current,
    doFetch: api.doFetch,
  });

  assert.equal(api.requests.length, 2, "exactly two requests");
  const [first, retry] = api.requests;
  assert.equal(first.headers.get("Authorization"), "Bearer t1", "the first carries the first token");
  assert.equal(retry.headers.get("Authorization"), "Bearer t1r", "the retry carries the refreshed token");
  assert.deepEqual(holder.current.tokenCalls, [undefined, true], "getIdToken: once plain, once forced");
  assert.equal(retry.method, first.method, "the same method");
  assert.equal(retry.input, first.input, "the same path");
  assert.equal(retry.body, first.body, "the same body");
  assert.equal(
    first.headers.get("Content-Type"),
    "application/json",
    "the first request gets the JSON content type for a string body",
  );
  assert.equal(
    retry.headers.get("Content-Type"),
    "application/json",
    "the retry gets the JSON content type for a string body",
  );
  assert.equal(returned, second, "the second answer is what the function returns");
});

test("a 401 is never retried as another account", async () => {
  const holder = { current: account("u1", "t1") };
  const second = account("u2", "t2");
  const api = network(() => {
    holder.current = second; // the account switches while the request is on the wire
    return answer(401);
  });
  const returned = await call({
    path: "/api/items",
    options: { method: "POST", body: "{}" },
    currentUser: () => holder.current,
    doFetch: api.doFetch,
  });

  assert.equal(api.requests.length, 1, "one request, no retry");
  assert.equal(api.requests[0].headers.get("Authorization"), "Bearer t1", "the request went out as u1");
  assert.equal(returned.status, 401, "the 401 answer is returned");
  assert.deepEqual(second.tokenCalls, [], "u2 is never asked for a token");
  assert.ok(!api.requests.some((r) => r.headers.get("Authorization") === "Bearer t2"), "no request carries u2's token");
});

test("a 401 after a sign-out is not retried", async () => {
  const holder = { current: account("u1", "t1") };
  const api = network(() => {
    holder.current = null; // signed out during the flight
    return answer(401);
  });
  const returned = await call({
    path: "/api/items",
    options: { method: "POST", body: "{}" },
    currentUser: () => holder.current,
    doFetch: api.doFetch,
  });

  assert.equal(api.requests.length, 1, "one request, no retry");
  assert.equal(returned.status, 401, "the 401 answer is returned");
  assert.deepEqual(holder.current, null, "nobody is signed in");
  assert.deepEqual(api.requests[0].headers.get("Authorization"), "Bearer t1", "the first went out as u1");
});

test("a request made by nobody carries no Authorization of its own, and its 401 is not retried", async () => {
  const holder = { current: null };
  const latecomer = account("u2", "t2");
  const api = network(() => {
    holder.current = latecomer; // an account signs in while the request is on the wire
    return answer(401);
  });
  const returned = await call({
    path: "/api/items",
    options: { method: "GET" },
    currentUser: () => holder.current,
    doFetch: api.doFetch,
  });

  assert.equal(api.requests.length, 1, "one request, no retry");
  assert.equal(api.requests[0].headers.get("Authorization"), null, "no Authorization of its own");
  assert.deepEqual(latecomer.tokenCalls, [], "the account signed in now is never asked for a token");
  assert.equal(returned.status, 401, "the 401 answer is returned");
});

test("a caller's own Authorization header is kept and its 401 is not retried", async () => {
  const holder = { current: null };
  const latecomer = account("u2", "t2");
  const api = network(() => {
    holder.current = latecomer; // an account signs in while the request is on the wire
    return answer(401);
  });
  const returned = await call({
    path: "/api/items",
    options: { method: "GET", headers: { Authorization: "Bearer caller-token" } },
    currentUser: () => holder.current,
    doFetch: api.doFetch,
  });

  assert.equal(api.requests.length, 1, "one request, no retry");
  assert.equal(api.requests[0].headers.get("Authorization"), "Bearer caller-token", "the caller's header is kept");
  assert.deepEqual(latecomer.tokenCalls, [], "the account signed in now is never asked for a token");
  assert.equal(returned.status, 401, "the 401 answer is returned");
});

test("an answer that is not 401 makes one request", async () => {
  for (const status of [200, 403, 500]) {
    const holder = { current: account("u1", "t1") };
    const api = network(() => answer(status));
    const returned = await call({
      path: "/api/items",
      options: { method: "POST", body: "{}" },
      currentUser: () => holder.current,
      doFetch: api.doFetch,
    });
    assert.equal(api.requests.length, 1, `${status}: one request, no retry`);
    assert.equal(returned.status, status, `${status}: the answer is returned`);
  }
});

test("the same account signed in again during the flight is still retried", async () => {
  const first = account("u1", "t1", "t1r");
  const again = account("u1", "again-token", "again-refreshed");
  const holder = { current: first };
  const second = answer(200, "second");
  const api = network((request, n) => {
    if (n === 1) {
      holder.current = again; // the same uid signs in again mid-flight
      return answer(401, "first");
    }
    return second;
  });
  const returned = await call({
    path: "/api/items",
    options: { method: "POST", body: "{}" },
    currentUser: () => holder.current,
    doFetch: api.doFetch,
  });

  assert.equal(api.requests.length, 2, "two requests");
  assert.equal(api.requests[0].headers.get("Authorization"), "Bearer t1", "the first carries the first token");
  assert.equal(
    api.requests[1].headers.get("Authorization"),
    "Bearer t1r",
    "the retry carries the same account's refreshed token",
  );
  assert.deepEqual(again.tokenCalls, [], "the replacement object is never asked for a token");
  assert.equal(returned, second, "the second answer is what the function returns");
});

test("a FormData body gets no Content-Type from the helper", async () => {
  const holder = { current: account("u1", "t1") };
  const api = network(() => answer(200));
  const body = new FormData();
  body.set("file", "hello");
  await call({
    path: "/api/upload",
    options: { method: "POST", body },
    currentUser: () => holder.current,
    doFetch: api.doFetch,
  });

  assert.equal(api.requests.length, 1, "one request");
  assert.equal(api.requests[0].headers.get("Content-Type"), null, "no Content-Type for a FormData body");
});

test("an empty refreshed token means no retry", async () => {
  const holder = { current: account("u1", "t1", "") };
  const api = network(() => answer(401));
  const returned = await call({
    path: "/api/items",
    options: { method: "POST", body: "{}" },
    currentUser: () => holder.current,
    doFetch: api.doFetch,
  });

  assert.equal(api.requests.length, 1, "one request, no retry");
  assert.deepEqual(holder.current.tokenCalls, [undefined, true], "the refresh was asked for once");
  assert.equal(returned.status, 401, "the 401 answer is returned");
});

// The switch happens inside the token read itself, before any request exists:
// the first request still goes out as u1, and its 401 comes back as it is —
// the account signed in now is never asked to sign anything.
test("the account is read once, at the call: an account that signs in during the token read does not sign the first request", async () => {
  const second = account("u2", "t2");
  const holder = { current: null };
  const first = {
    uid: "u1",
    tokenCalls: [],
    getIdToken: async (forceRefresh) => {
      first.tokenCalls.push(forceRefresh);
      holder.current = second; // u2 signs in during u1's token read
      return "t1";
    },
  };
  holder.current = first;
  const refused = answer(401, "first");
  const api = network(() => refused);
  const returned = await call({
    path: "/api/items",
    options: { method: "POST", body: "{}" },
    currentUser: () => holder.current,
    doFetch: api.doFetch,
  });

  assert.equal(api.requests.length, 1, "exactly one request");
  assert.equal(api.requests[0].headers.get("Authorization"), "Bearer t1", "the request carries u1's token");
  assert.equal(returned, refused, "the 401 answer is what the function returns");
  assert.deepEqual(first.tokenCalls, [undefined], "u1's token was read once, plainly, before any request");
  assert.deepEqual(second.tokenCalls, [], "u2 is never asked for a token");
  assert.ok(!api.requests.some((r) => r.headers.get("Authorization") === "Bearer t2"), "no request carries u2's token");
});
