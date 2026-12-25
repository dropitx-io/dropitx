// The account key session, under Node: a fake fetch (capturing every request body)
// and injectable timers. The assertions named "the setup body …" and "the replace
// bodies …" are the no-secret-on-the-wire guards the brief asks to be able to name.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  configureAccountKeySession,
  refresh,
  setup,
  unlock,
  recover,
  changePassphrase,
  newRecoveryCode,
  lock,
  sealItem,
  openItem,
  unwrapItemDataKey,
  isAccountPassphrase,
  captureAccountKeyGuard,
  assertAccountKeyGuard,
  notifyAccountKeyActivity,
  notifyAccountKeyPageHidden,
  notifyAccountKeyUserChanged,
  getAccountKeyStatus,
  getAccountKeySnapshot,
  subscribe,
  __accountKeySessionInternals,
  AccountKeyError,
} from "./account-key-session.ts";
import { fetchAsSignedInAccount } from "./auth-fetch.ts";
import {
  createAccount,
  PBKDF2_ITERATIONS,
  b64urlEncode,
  rewrapAccountPassphrase,
  derivePassphraseKek,
  decryptItem,
  equalBytes,
  wipe,
  CryptoError,
} from "./crypto/index.ts";
import { streamRng } from "./crypto/test-support.mjs";
import { PASSPHRASE_UNCHECKED_HINT } from "./passphrase-policy.ts";

const PASSPHRASE = "granite harbor vinyl kettle";
const NEW_PASSPHRASE = "quartz elm drift moose";
const RECOVERY_PASS = "orchid lantern cedar drake";
const RNG_HEX = Array.from(crypto.getRandomValues(new Uint8Array(256)))
  .map((b) => b.toString(16).padStart(2, "0"))
  .join("");

/** A queue-driven fetch: each entry answers one call; `echoUpdatedAt` makes a PUT answer the stored row.
 *  `transportError` makes the fetch throw (the request never answered). A `store` holder plus
 *  `applyToStore` models a server that applied the write before the connection died; `fromStore`
 *  answers a GET with whatever the store holds. */
function fakeFetch(responses, options = {}) {
  const calls = [];
  let index = 0;
  const fn = async (path, init) => {
    const entry = responses[Math.min(index, responses.length - 1)];
    index += 1;
    const body = init?.body ? JSON.parse(init.body) : null;
    calls.push({ path, method: init?.method ?? "GET", body });
    if (entry.applyToStore && body && options.store) {
      const stored = { ...body };
      delete stored.prev_updated_at;
      options.store.value = { ...stored, updated_at: entry.storeUpdatedAt };
    }
    if (entry.storePatch && options.store?.value) {
      // The stored row differs from what was sent in exactly the patched fields.
      options.store.value = { ...options.store.value, ...entry.storePatch };
    }
    if (entry.transportError) throw new TypeError("Failed to fetch");
    let responseBody = entry.body ?? {};
    if (entry.echoUpdatedAt) {
      const stored = { ...body };
      delete stored.prev_updated_at;
      responseBody = { ...stored, updated_at: entry.echoUpdatedAt };
    }
    if (entry.fromStore && options.store) responseBody = options.store.value;
    return new Response(entry.rawBody !== undefined ? entry.rawBody : JSON.stringify(responseBody), {
      status: entry.status ?? 200,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  };
  return { fetch: fn, calls };
}

/** A clock the tests advance by hand. */
function fakeTimers() {
  let now = 0;
  let nextId = 1;
  const pending = new Map();
  const scheduleTimeout = (fn, ms) => {
    const id = nextId++;
    pending.set(id, { fn, at: now + ms });
    return id;
  };
  const cancelTimeout = (id) => pending.delete(id);
  const advance = (ms) => {
    now += ms;
    for (const [id, timer] of [...pending]) {
      if (timer.at <= now) {
        pending.delete(id);
        timer.fn();
      }
    }
  };
  return { scheduleTimeout, cancelTimeout, advance };
}

// Every test arms the auto-lock on injectable timers: a failing test then leaves no
// real 15-minute setTimeout pending, which would keep this file's process alive.
const testTimers = fakeTimers();
function configureSession(api) {
  configureAccountKeySession({
    fetch: api.fetch,
    scheduleTimeout: testTimers.scheduleTimeout,
    cancelTimeout: testTimers.cancelTimeout,
  });
}

async function makeFixture(passphrase, updatedAt) {
  const material = await createAccount(passphrase);
  const record = {
    v: 1,
    kdf: { id: "PBKDF2-SHA256", iterations: PBKDF2_ITERATIONS },
    salt: b64urlEncode(material.salt),
    mk_wrapped_pass: b64urlEncode(material.mkWrappedPass),
    mk_wrapped_recovery: b64urlEncode(material.mkWrappedRecovery),
    updated_at: updatedAt,
  };
  return { material, record };
}

const fixture = await makeFixture(PASSPHRASE, "2026-12-15T12:00:00.000Z");

// No real 15-minute auto-lock timer may stay pending when the file ends: lock()
// cancels whatever a test left armed, so the test process can exit.
after(() => {
  lock();
});

test("refresh maps a 404 to none and a record to locked", async () => {
  const api = fakeFetch([{ status: 404, body: { detail: { code: "account_key_missing" } } }, { status: 200, body: fixture.record }]);
  configureSession(api);
  await refresh();
  assert.equal(getAccountKeyStatus(), "none");
  await refresh();
  assert.equal(getAccountKeyStatus(), "locked");
  assert.equal(getAccountKeySnapshot().status, "locked");
});

/**
 * V7 (PR 4a-3): a failed blocklist load answers POLICY with the unchecked
 * sentence and the flow sends nothing; the next check loads again. This test
 * must run before any policy check has loaded the blocklist in this process —
 * the lazy import and its success are cached for the file's lifetime — so it
 * sits here, before the first passphrase flow of the file.
 */
test("a failed blocklist load answers POLICY with the unchecked sentence and sends nothing", async () => {
  const realAtob = globalThis.atob;
  // Break only the blocklist's own decode: the chunk is by far the longest
  // base64 string in the app (the record fields are 24 to 80 characters), so a
  // length guard leaves the session's b64urlDecode working.
  globalThis.atob = (text) => {
    if (text.length > 10000) throw new TypeError("the blocklist chunk failed to load");
    return realAtob(text);
  };
  // setup: refused as POLICY (unchecked) before anything is drawn or sent.
  lock();
  const api = fakeFetch([
    { status: 404, body: { detail: { code: "account_key_missing" } } },
    { status: 201, echoUpdatedAt: "2026-12-16T06:00:00.000Z" },
  ]);
  configureSession(api);
  let caught;
  try {
    await setup(PASSPHRASE, streamRng(RNG_HEX));
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof AccountKeyError && caught.code === "POLICY", "setup answers POLICY");
  assert.equal(caught.policy?.reason, "unchecked", "the reason is unchecked");
  assert.equal(caught.policy?.hint, PASSPHRASE_UNCHECKED_HINT, "the words are the one sentence");
  assert.equal(api.calls.filter((call) => call.method === "PUT").length, 0, "setup sent nothing");

  // recover (from locked): the same, nothing sent.
  lock();
  const api2 = fakeFetch([{ status: 200, body: fixture.record }]);
  configureSession(api2);
  await refresh();
  await assert.rejects(
    recover(fixture.material.recoveryCode, RECOVERY_PASS),
    (error) => error instanceof AccountKeyError && error.code === "POLICY" && error.policy?.reason === "unchecked",
  );
  assert.equal(api2.calls.filter((call) => call.method === "PUT").length, 0, "recover sent nothing");

  // changePassphrase (from unlocked): the same, nothing sent.
  lock();
  const api3 = fakeFetch([{ status: 200, body: fixture.record }]);
  configureSession(api3);
  await refresh();
  await unlock(PASSPHRASE);
  await assert.rejects(
    changePassphrase(PASSPHRASE, NEW_PASSPHRASE),
    (error) => error instanceof AccountKeyError && error.code === "POLICY" && error.policy?.reason === "unchecked",
  );
  assert.equal(api3.calls.filter((call) => call.method === "PUT").length, 0, "changePassphrase sent nothing");

  // The load heals: with atob restored the next check loads again, and a flow
  // runs to its PUT.
  globalThis.atob = realAtob;
  lock(); // the changePassphrase step left the tab unlocked
  const api4 = fakeFetch([
    { status: 404, body: { detail: { code: "account_key_missing" } } },
    { status: 201, echoUpdatedAt: "2026-12-16T06:05:00.000Z" },
  ]);
  configureSession(api4);
  const code = await setup(PASSPHRASE, streamRng(RNG_HEX));
  assert.match(code, /^[0-9A-Z]{4}(-[0-9A-Z]{4}){5}$/, "the next check loaded again: setup runs");
  assert.equal(api4.calls.filter((call) => call.method === "PUT").length, 1, "the healed load lets the PUT through");
});

test("setup sends exactly the five public fields, no prev_updated_at, and no secret", async () => {
  lock(); // a prior test may have left keys in memory
  const api = fakeFetch([{ status: 404, body: { detail: { code: "account_key_missing" } } }, { status: 201, echoUpdatedAt: "2026-12-15T12:01:00.000Z" }]);
  configureSession(api);
  const expected = await createAccount(PASSPHRASE, streamRng(RNG_HEX));
  const recoveryCode = await setup(PASSPHRASE, streamRng(RNG_HEX));
  assert.equal(getAccountKeyStatus(), "unlocked");
  assert.equal(recoveryCode, expected.recoveryCode, "the same rng replay yields the same recovery code");
  const put = api.calls.find((call) => call.method === "PUT");
  assert.ok(put, "a PUT was sent");
  assert.equal(put.path, "/api/account/key");
  const body = put.body;
  assert.deepEqual(
    Object.keys(body).sort(),
    ["kdf", "mk_wrapped_pass", "mk_wrapped_recovery", "salt", "v"],
    "the setup body carries exactly the five public fields",
  );
  assert.ok(!("prev_updated_at" in body), "the setup body carries no prev_updated_at");
  assert.equal(body.v, 1);
  assert.deepEqual(body.kdf, { id: "PBKDF2-SHA256", iterations: PBKDF2_ITERATIONS });
  assert.equal(body.salt, b64urlEncode(expected.salt), "the setup body decodes to the createAccount material under the same rng");
  assert.equal(body.mk_wrapped_pass, b64urlEncode(expected.mkWrappedPass));
  assert.equal(body.mk_wrapped_recovery, b64urlEncode(expected.mkWrappedRecovery));
  const raw = JSON.stringify(body);
  assert.ok(!raw.includes(PASSPHRASE), "the setup body carries no passphrase");
  assert.ok(!("recoveryCode" in body) && !("recovery_code" in body), "the setup body carries no recovery code");
  assert.ok(!("masterKey" in body) && !("master_key" in body), "the setup body carries no master key");
});

test("setup refuses when the refetch finds a record (exists), and sends no PUT", async () => {
  lock();
  const api = fakeFetch([{ status: 200, body: fixture.record }]);
  configureSession(api);
  await assert.rejects(setup(PASSPHRASE), (error) => error instanceof AccountKeyError && error.code === "EXISTS");
  assert.equal(api.calls.filter((call) => call.method === "PUT").length, 0, "no PUT when a record already exists");
  assert.equal(api.calls.length, 1, "only the refetch GET was sent");
});

test("setup refuses a passphrase below the product minimum with a policy error", async () => {
  lock();
  const api = fakeFetch([{ status: 404, body: { detail: { code: "account_key_missing" } } }]);
  configureSession(api);
  await assert.rejects(
    setup("qz7xk92vbwe"), // 11 code points
    (error) => error instanceof AccountKeyError && error.code === "POLICY" && error.policy?.reason === "too_short",
  );
  assert.equal(api.calls.filter((call) => call.method === "PUT").length, 0);
});

test("unlock with a wrong passphrase keeps locked and throws WRONG_PASSPHRASE", async () => {
  lock();
  const api = fakeFetch([{ status: 200, body: fixture.record }]);
  configureSession(api);
  await refresh();
  assert.equal(getAccountKeyStatus(), "locked");
  await assert.rejects(
    unlock("not the passphrase at all"),
    (error) => error instanceof CryptoError && error.code === "WRONG_PASSPHRASE",
  );
  assert.equal(getAccountKeyStatus(), "locked", "a wrong passphrase keeps locked");
});

test("unlock with the right passphrase unlocks; a later refresh keeps the tab unlocked", async () => {
  const api = fakeFetch([{ status: 200, body: fixture.record }]);
  configureSession(api);
  await unlock(PASSPHRASE);
  assert.equal(getAccountKeyStatus(), "unlocked");
  await refresh();
  assert.equal(getAccountKeyStatus(), "unlocked", "a record this tab has just unlocked keeps unlocked");
  const internals = __accountKeySessionInternals();
  assert.ok(internals.masterKey && internals.itemWrapKey && internals.passphraseDigest);
  assert.equal(internals.passphraseDigest.length, 16, "the passphrase digest is 16 bytes");
});

test("changePassphrase sends prev_updated_at; a 409 refetches and throws conflict, staying unlocked", async () => {
  const api = fakeFetch([
    { status: 409, body: { detail: { code: "account_key_conflict" } } },
    { status: 200, body: fixture.record },
  ]);
  configureSession(api);
  await assert.rejects(
    changePassphrase(PASSPHRASE, NEW_PASSPHRASE),
    (error) => error instanceof AccountKeyError && error.code === "CONFLICT",
  );
  const put = api.calls.find((call) => call.method === "PUT");
  assert.ok(put, "a replace PUT was attempted");
  assert.equal(put.body.prev_updated_at, fixture.record.updated_at, "the replace bodies carry prev_updated_at");
  assert.ok(!JSON.stringify(put.body).includes(PASSPHRASE), "the replace bodies carry no passphrase");
  assert.ok(!JSON.stringify(put.body).includes(NEW_PASSPHRASE), "the replace bodies carry no passphrase");
  const putIndex = api.calls.indexOf(put);
  assert.ok(api.calls.length > putIndex + 1, "the 409 was followed by a refetch");
  assert.equal(api.calls[putIndex + 1].method, "GET");
  assert.equal(getAccountKeyStatus(), "unlocked", "the tab keeps its keys after a refetch");
});

test("changePassphrase with a wrong current passphrase is refused before any request", async () => {
  const api = fakeFetch([]);
  configureSession(api);
  await assert.rejects(
    changePassphrase("mistaken" + PASSPHRASE.slice(8), NEW_PASSPHRASE),
    (error) => error instanceof CryptoError && error.code === "WRONG_PASSPHRASE",
  );
  assert.equal(api.calls.length, 0, "a failed proof sends nothing");
});

test("lock zeroes the key bytes and sets locked", async () => {
  const internals = __accountKeySessionInternals();
  assert.ok(internals.masterKey, "unlocked before locking");
  lock();
  assert.equal(getAccountKeyStatus(), "locked");
  assert.ok(internals.masterKey.every((byte) => byte === 0), "the master key is zeroed");
  assert.ok(internals.itemWrapKey?.every((byte) => byte === 0), "the item wrap key is zeroed");
  assert.ok(internals.passphraseDigest?.every((byte) => byte === 0), "the passphrase digest is zeroed");
  await unlock(PASSPHRASE); // the record survived the wipe: the tab can unlock again
  assert.equal(getAccountKeyStatus(), "unlocked");
  await assert.rejects(
    unlock(PASSPHRASE),
    (error) => error instanceof AccountKeyError && error.code === "INVALID_STATE",
    "unlock is only for a locked tab",
  );
});

test("auto-lock fires after 15 idle minutes with injected timers, and activity re-arms it", async () => {
  lock();
  const api = fakeFetch([{ status: 200, body: fixture.record }]);
  const timers = fakeTimers();
  configureAccountKeySession({ fetch: api.fetch, scheduleTimeout: timers.scheduleTimeout, cancelTimeout: timers.cancelTimeout });
  await unlock(PASSPHRASE);
  assert.equal(getAccountKeyStatus(), "unlocked");
  timers.advance(15 * 60 * 1000 - 1);
  assert.equal(getAccountKeyStatus(), "unlocked", "14:59.999 still unlocked");
  notifyAccountKeyActivity();
  timers.advance(10 * 60 * 1000);
  assert.equal(getAccountKeyStatus(), "unlocked", "10 minutes after activity still unlocked");
  timers.advance(5 * 60 * 1000 - 1);
  assert.equal(getAccountKeyStatus(), "unlocked", "14:59.999 after the last activity still unlocked");
  timers.advance(2000);
  assert.equal(getAccountKeyStatus(), "locked", "the idle timer locks the session");
  await unlock(PASSPHRASE);
  assert.equal(getAccountKeyStatus(), "unlocked");
  notifyAccountKeyPageHidden();
  assert.equal(getAccountKeyStatus(), "locked", "pagehide locks at once");
});

test("sealItem then openItem round-trips; a broken wrap surfaces DECRYPT_FAILED", async () => {
  lock();
  const api = fakeFetch([]);
  configureSession(api);
  await unlock(PASSPHRASE);
  const plaintext = new TextEncoder().encode("# hello\nencrypted body");
  const meta = { v: 1, name: "note.md", mime: "text/markdown", kind: "text" };
  const sealed = await sealItem(plaintext, meta);
  assert.equal(sealed.container[0], 0x44, "the container starts with the DXE1 magic");
  const opened = await openItem(sealed.container, sealed.dekWrapped);
  assert.deepEqual(opened.plaintext, plaintext);
  assert.equal(opened.meta.name, "note.md");
  const broken = sealed.dekWrapped.slice();
  broken[broken.length - 3] ^= 0x40;
  await assert.rejects(
    openItem(sealed.container, broken),
    (error) => error instanceof CryptoError && error.code === "DECRYPT_FAILED",
    "a DECRYPT_FAILED from openItem surfaces as such",
  );
});

test("recover replaces the passphrase from the recovery code, PUTting prev_updated_at", async () => {
  lock();
  const api = fakeFetch([{ status: 200, body: fixture.record }, { status: 200, echoUpdatedAt: "2026-12-15T12:05:00.000Z" }]);
  configureSession(api);
  await refresh(); // locked
  await assert.rejects(
    recover("AAAA-AAAA-AAAA-AAAA-AAAA-AAAA", RECOVERY_PASS),
    (error) => error instanceof CryptoError && error.code === "WRONG_RECOVERY_CODE",
  );
  const code = await recover(fixture.material.recoveryCode, RECOVERY_PASS);
  assert.equal(code, undefined, "recover returns nothing; the recovery code is the caller's own");
  const put = api.calls.find((call) => call.method === "PUT");
  assert.ok(put, "the recover replace PUT was sent");
  assert.equal(put.body.prev_updated_at, fixture.record.updated_at);
  assert.equal(put.body.kdf.iterations, PBKDF2_ITERATIONS);
  assert.equal(getAccountKeyStatus(), "unlocked");
  lock();
  await unlock(RECOVERY_PASS);
  assert.equal(getAccountKeyStatus(), "unlocked", "the new passphrase opens the recovered record");
});

test("newRecoveryCode rotates the recovery wrap; the old code stops recovering", async () => {
  lock();
  const api = fakeFetch([{ status: 200, body: fixture.record }, { status: 200, echoUpdatedAt: "2026-12-15T12:09:00.000Z" }]);
  configureSession(api);
  await refresh();
  await unlock(PASSPHRASE);
  const freshCode = await newRecoveryCode();
  assert.notEqual(freshCode, fixture.material.recoveryCode);
  const put = api.calls.find((call) => call.method === "PUT");
  assert.ok(put);
  assert.equal(put.body.prev_updated_at, fixture.record.updated_at);
  assert.notEqual(put.body.mk_wrapped_recovery, b64urlEncode(fixture.material.mkWrappedRecovery));
  lock();
  await assert.rejects(
    recover(fixture.material.recoveryCode, NEW_PASSPHRASE),
    (error) => error instanceof CryptoError && error.code === "WRONG_RECOVERY_CODE",
    "the old recovery code no longer opens the rotated record",
  );
  await recover(freshCode, NEW_PASSPHRASE);
  assert.equal(getAccountKeyStatus(), "unlocked", "the new recovery code recovers");
});

test("subscribe notifies on state changes and the snapshot identity moves only then", async () => {
  lock();
  const api = fakeFetch([{ status: 200, body: fixture.record }]);
  configureSession(api);
  await refresh(); // the record the tab unlocks against
  const events = [];
  const unsubscribe = subscribe(() => events.push(getAccountKeySnapshot().status));
  const first = getAccountKeySnapshot();
  await unlock(PASSPHRASE);
  const second = getAccountKeySnapshot();
  assert.notEqual(first, second, "the snapshot identity changes when the status changes");
  assert.deepEqual(events, ["unlocked"]);
  lock();
  assert.deepEqual(events, ["unlocked", "locked"]);
  const third = getAccountKeySnapshot();
  lock();
  assert.equal(getAccountKeySnapshot(), third, "a redundant lock keeps the identity");
  unsubscribe();
});

// --- review round 1: a lock during a flow must stop it, not corrupt it ---

/** Fires lock() once, at the next subtle.digest call (the policy check's common-list hash). */
function lockOnNextDigest() {
  const realDigest = globalThis.crypto.subtle.digest;
  let armed = true;
  globalThis.crypto.subtle.digest = async function (alg, data) {
    if (armed) {
      armed = false;
      lock();
    }
    return realDigest.call(this, alg, data);
  };
  return () => {
    globalThis.crypto.subtle.digest = realDigest;
  };
}

/** Fires lock() once, at the given subtle.importKey call number (inside the wrap derivations). */
function lockOnImportKey(number) {
  const realImportKey = globalThis.crypto.subtle.importKey;
  let seen = 0;
  globalThis.crypto.subtle.importKey = function (...args) {
    seen += 1;
    if (seen === number) lock();
    return realImportKey.apply(this, args);
  };
  return () => {
    globalThis.crypto.subtle.importKey = realImportKey;
  };
}

test("a lock during the changePassphrase policy check stops the flow: no PUT, the old passphrase still opens", async () => {
  lock();
  const api = fakeFetch([{ status: 200, body: fixture.record }]);
  configureSession(api);
  await refresh();
  await unlock(PASSPHRASE);
  const restore = lockOnNextDigest(); // fires inside the policy check
  try {
    await assert.rejects(
      changePassphrase(PASSPHRASE, NEW_PASSPHRASE),
      (error) => error instanceof AccountKeyError && error.code === "INVALID_STATE",
    );
  } finally {
    restore();
  }
  assert.equal(api.calls.filter((call) => call.method === "PUT").length, 0, "no PUT after a mid-flow lock");
  assert.equal(getAccountKeyStatus(), "locked", "the flow leaves the lock standing");
  await unlock(PASSPHRASE);
  assert.equal(getAccountKeyStatus(), "unlocked", "the stored record still opens with the old passphrase");
});

test("a lock during newRecoveryCode stops the flow: no PUT", async () => {
  lock();
  const api = fakeFetch([{ status: 200, body: fixture.record }]);
  configureSession(api);
  await refresh();
  await unlock(PASSPHRASE);
  const restore = lockOnImportKey(2); // fires inside newRecoveryWrap, before the wrap is built
  try {
    await assert.rejects(
      newRecoveryCode(),
      (error) => error instanceof AccountKeyError && error.code === "INVALID_STATE",
    );
  } finally {
    restore();
  }
  assert.equal(api.calls.filter((call) => call.method === "PUT").length, 0, "no PUT after a mid-flow lock");
  assert.equal(getAccountKeyStatus(), "locked");
});

test("a lock during sealItem throws INVALID_STATE and returns nothing", async () => {
  lock();
  const api = fakeFetch([]);
  configureSession(api);
  await unlock(PASSPHRASE);
  const restore = lockOnNextDigest(); // fires inside wrapItemKey's container hash, before the wrap
  let sealed;
  try {
    sealed = await sealItem(new TextEncoder().encode("canary"), { v: 1, name: "a.md", mime: "text/markdown", kind: "text" });
  } catch (error) {
    assert.ok(error instanceof AccountKeyError && error.code === "INVALID_STATE", "sealItem rejects INVALID_STATE");
  } finally {
    restore();
  }
  assert.equal(sealed, undefined, "nothing is returned after a mid-flow lock");
  assert.equal(getAccountKeyStatus(), "locked");
  // After a real unlock the session still works: the failed seal left nothing behind.
  await unlock(PASSPHRASE);
  const round = await sealItem(new TextEncoder().encode("still works"), { v: 1, name: "b.md", mime: "text/markdown", kind: "text" });
  const opened = await openItem(round.container, round.dekWrapped);
  assert.equal(new TextDecoder().decode(opened.plaintext), "still works");
});

// --- review round 1: a lost PUT response must not lie about "Nothing was changed" ---

test("setup finishes as a success when the PUT landed and the response was lost", async () => {
  lock();
  const store = { value: null };
  const api = fakeFetch(
    [
      { status: 404, body: { detail: { code: "account_key_missing" } } },
      { applyToStore: true, storeUpdatedAt: "2026-12-15T14:00:00.000Z", transportError: true },
      { fromStore: true },
    ],
    { store },
  );
  configureSession(api);
  const code = await setup(PASSPHRASE, streamRng(RNG_HEX));
  assert.match(code, /^[0-9A-Z]{4}(-[0-9A-Z]{4}){5}$/, "the recovery code is returned");
  assert.equal(getAccountKeyStatus(), "unlocked", "the tab is unlocked after the confirmed write");
  const getAfterPut = api.calls.filter((call) => call.method === "GET")[1];
  assert.ok(getAfterPut, "one confirm GET followed the failed PUT");
});

test("newRecoveryCode returns the code when the PUT landed and the response was lost", async () => {
  lock();
  const store = { value: null };
  const api = fakeFetch(
    [
      { status: 200, body: fixture.record },
      { applyToStore: true, storeUpdatedAt: "2026-12-15T14:05:00.000Z", transportError: true },
      { fromStore: true },
    ],
    { store },
  );
  configureSession(api);
  await refresh();
  await unlock(PASSPHRASE);
  const code = await newRecoveryCode();
  assert.match(code, /^[0-9A-Z]{4}(-[0-9A-Z]{4}){5}$/, "the new recovery code is returned");
  assert.equal(getAccountKeyStatus(), "unlocked");
  assert.notEqual(code, fixture.material.recoveryCode);
});

test("changePassphrase resolves when the PUT landed and the response was lost", async () => {
  lock();
  const store = { value: null };
  const api = fakeFetch(
    [
      { status: 200, body: fixture.record },
      { applyToStore: true, storeUpdatedAt: "2026-12-15T14:10:00.000Z", transportError: true },
      { fromStore: true },
    ],
    { store },
  );
  configureSession(api);
  await refresh();
  await unlock(PASSPHRASE);
  await changePassphrase(PASSPHRASE, NEW_PASSPHRASE);
  assert.equal(getAccountKeyStatus(), "unlocked");
  lock();
  await unlock(NEW_PASSPHRASE);
  assert.equal(getAccountKeyStatus(), "unlocked", "the stored record opens with the new passphrase");
});

test("recover resolves when the PUT landed and the response was lost", async () => {
  lock();
  const store = { value: null };
  const api = fakeFetch(
    [
      { status: 200, body: fixture.record },
      { applyToStore: true, storeUpdatedAt: "2026-12-15T14:15:00.000Z", transportError: true },
      { fromStore: true },
    ],
    { store },
  );
  configureSession(api);
  await refresh();
  await recover(fixture.material.recoveryCode, RECOVERY_PASS);
  assert.equal(getAccountKeyStatus(), "unlocked");
  lock();
  await unlock(RECOVERY_PASS);
  assert.equal(getAccountKeyStatus(), "unlocked", "the stored record opens with the new passphrase");
});

test("a PUT that dies without landing still answers NETWORK", async () => {
  lock();
  const store = { value: null };
  const api = fakeFetch(
    [
      { status: 200, body: fixture.record },
      { transportError: true },
      { status: 200, body: fixture.record }, // the confirm GET: nothing was stored
    ],
    { store },
  );
  configureSession(api);
  await refresh();
  await unlock(PASSPHRASE);
  await assert.rejects(
    changePassphrase(PASSPHRASE, NEW_PASSPHRASE),
    (error) => error instanceof AccountKeyError && error.code === "NETWORK",
    "when the confirm GET shows the old record, the network error surfaces",
  );
  assert.equal(getAccountKeyStatus(), "unlocked");
});

// --- review round 1: statuses and work factors ---

test("a 401 maps to SERVER_REJECTED with its status, not NETWORK", async () => {
  lock();
  const api = fakeFetch([{ status: 401, body: { detail: { code: "unauthenticated" } } }]);
  configureSession(api);
  let caught;
  try {
    await refresh();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof AccountKeyError, "refresh rejected");
  assert.equal(caught.code, "SERVER_REJECTED");
  assert.equal(caught.status, 401);
});

test("a record at 1,200,000 iterations keeps 1,200,000 after a change", async () => {
  lock();
  const material1200 = await createAccount(PASSPHRASE);
  const wrap1200 = await rewrapAccountPassphrase(material1200.masterKey, PASSPHRASE, material1200.salt, undefined, 1200000);
  const record1200 = {
    v: 1,
    kdf: { id: "PBKDF2-SHA256", iterations: 1200000 },
    salt: b64urlEncode(material1200.salt),
    mk_wrapped_pass: b64urlEncode(wrap1200),
    mk_wrapped_recovery: b64urlEncode(material1200.mkWrappedRecovery),
    updated_at: "2026-12-15T15:00:00.000Z",
  };
  const api = fakeFetch([{ status: 200, body: record1200 }, { status: 200, echoUpdatedAt: "2026-12-15T15:01:00.000Z" }]);
  configureSession(api);
  await refresh();
  await unlock(PASSPHRASE);
  await changePassphrase(PASSPHRASE, NEW_PASSPHRASE);
  const put = api.calls.find((call) => call.method === "PUT");
  assert.equal(put.body.kdf.iterations, 1200000, "the replace keeps the record's work factor");
  assert.equal(getAccountKeyStatus(), "unlocked");
  lock();
  await unlock(NEW_PASSPHRASE);
  assert.equal(getAccountKeyStatus(), "unlocked", "the new passphrase opens the wrap that was derived at 1,200,000");
});

// --- review round 2: an unlocked tab holds keys for exactly one record ---

const OTHER_PASSPHRASE = "a wholly different set of words";
const other = await makeFixture(OTHER_PASSPHRASE, "2026-12-15T17:00:00.000Z");

test("refresh with the record the tab holds keeps it unlocked", async () => {
  lock();
  const later = { ...fixture.record, updated_at: "2026-12-15T16:00:00.000Z" };
  const api = fakeFetch([
    { status: 200, body: fixture.record },
    { status: 200, body: later },
    { status: 200, echoUpdatedAt: "2026-12-15T16:01:00.000Z" },
  ]);
  configureSession(api);
  await refresh();
  await unlock(PASSPHRASE);
  await refresh(); // the same record, a later updated_at
  assert.equal(getAccountKeyStatus(), "unlocked", "the same record keeps the tab unlocked");
  const code = await newRecoveryCode();
  assert.match(code, /^[0-9A-Z]{4}(-[0-9A-Z]{4}){5}$/, "a replace still succeeds");
  const put = api.calls.find((call) => call.method === "PUT");
  assert.equal(put.body.prev_updated_at, "2026-12-15T16:00:00.000Z", "recordUpdatedAt moved with the record");
});

test("refresh with another record's passphrase wrap locks the tab and adopts its public fields", async () => {
  lock();
  const api = fakeFetch([{ status: 200, body: fixture.record }, { status: 200, body: other.record }]);
  configureSession(api);
  await refresh();
  await unlock(PASSPHRASE);
  const held = __accountKeySessionInternals(); // the live arrays lock() wipes in place
  await refresh(); // another device's record
  assert.equal(getAccountKeyStatus(), "locked", "a foreign record locks the tab");
  assert.ok(held.masterKey?.every((byte) => byte === 0), "the master key is zeroed");
  assert.ok(held.itemWrapKey?.every((byte) => byte === 0), "the item wrap key is zeroed");
  assert.ok(held.passphraseDigest?.every((byte) => byte === 0), "the passphrase digest is zeroed");
  await unlock(OTHER_PASSPHRASE);
  assert.equal(getAccountKeyStatus(), "unlocked", "the adopted record unlocks with the other account's passphrase");
});

test("a 404 on an unlocked tab locks it and shows none", async () => {
  lock();
  const api = fakeFetch([{ status: 200, body: fixture.record }, { status: 404, body: { detail: { code: "account_key_missing" } } }]);
  configureSession(api);
  await refresh();
  await unlock(PASSPHRASE);
  const held = __accountKeySessionInternals();
  assert.ok(held.masterKey, "unlocked before the 404");
  assert.ok(held.recordSalt, "the record salt is held before the 404");
  assert.ok(held.recordMkWrappedPass, "the record passphrase wrap is held before the 404");
  assert.ok(held.recordMkWrappedRecovery, "the record recovery wrap is held before the 404");
  assert.ok(held.recordIterations, "the record iterations are held before the 404");
  assert.ok(held.recordUpdatedAt, "the record updated_at is held before the 404");
  await refresh(); // the record is gone
  assert.equal(getAccountKeyStatus(), "none", "no record, no unlocked tab");
  assert.ok(held.masterKey?.every((byte) => byte === 0), "the master key is zeroed");
  assert.ok(held.itemWrapKey?.every((byte) => byte === 0), "the item wrap key is zeroed");
  const after = __accountKeySessionInternals();
  assert.equal(after.recordSalt, null, "the record salt is cleared");
  assert.equal(after.recordMkWrappedPass, null, "the record passphrase wrap is cleared");
  assert.equal(after.recordMkWrappedRecovery, null, "the record recovery wrap is cleared");
  assert.equal(after.recordIterations, null, "the record iterations are cleared");
  assert.equal(after.recordUpdatedAt, null, "the record updated_at is cleared");
  await assert.rejects(
    unlock(PASSPHRASE),
    (error) => error instanceof AccountKeyError && error.code === "INVALID_STATE",
    "the record fields are cleared: nothing to unlock against",
  );
});

test("after a conflict on newRecoveryCode the tab is locked and a second call sends no PUT", async () => {
  lock();
  const api = fakeFetch([
    { status: 200, body: fixture.record },
    { status: 409, body: { detail: { code: "account_key_conflict" } } },
    { status: 200, body: other.record },
  ]);
  configureSession(api);
  await refresh();
  await unlock(PASSPHRASE);
  await assert.rejects(
    newRecoveryCode(),
    (error) => error instanceof AccountKeyError && error.code === "CONFLICT",
    "the 409 surfaces as a conflict",
  );
  assert.equal(getAccountKeyStatus(), "locked", "the refresh inside the conflict handler locked the tab");
  await assert.rejects(
    newRecoveryCode(),
    (error) => error instanceof AccountKeyError && error.code === "INVALID_STATE",
    "a second call from a locked tab is refused",
  );
  assert.equal(api.calls.filter((call) => call.method === "PUT").length, 1, "exactly one PUT was sent");
});

// --- review round 3 (security M1, QA M10/M11, security L5): a lock is honoured after every await ---

/** Fires lock() once, at the n-th call of one subtle method, counted from when the hook is armed. */
function lockOnMethod(method, number) {
  const subtle = globalThis.crypto.subtle;
  const original = subtle[method];
  let seen = 0;
  subtle[method] = function (...args) {
    seen += 1;
    if (seen === number) lock();
    return original.apply(this, args);
  };
  return { restore: () => { subtle[method] = original; }, fired: () => seen >= number };
}

/** Fires lock() once, at the k-th SubtleCrypto call of the flow (counting across all subtle methods). */
function lockOnCryptoCall(number) {
  const subtle = globalThis.crypto.subtle;
  const names = ["digest", "importKey", "deriveBits", "encrypt", "decrypt"];
  const originals = new Map(names.map((name) => [name, subtle[name]]));
  const state = { fired: false, method: null };
  let seen = 0;
  for (const name of names) {
    subtle[name] = function (...args) {
      seen += 1;
      if (seen === number && !state.fired) {
        state.fired = true;
        state.method = name;
        lock();
      }
      return originals.get(name).apply(this, args);
    };
  }
  return {
    state,
    restore: () => {
      for (const [name, original] of originals) subtle[name] = original;
    },
  };
}

/**
 * Keeps the answer ArrayBuffer of the flow's first subtle.decrypt call — the
 * unwrap's answer, whose bytes ARE the data key openItem unwraps (unwrapKey
 * returns a view of the decrypt answer, and lock() wipes that memory in place).
 * The bytes at capture time are kept, so the assertion shows the same memory
 * going from key bytes to zero.
 */
function captureUnwrapAnswerBytes() {
  const subtle = globalThis.crypto.subtle;
  const real = subtle.decrypt;
  let captured = null;
  let atCapture = null;
  subtle.decrypt = async function (...args) {
    const result = await real.apply(this, args);
    if (captured === null) {
      captured = result;
      atCapture = new Uint8Array(result).slice();
    }
    return result;
  };
  return {
    restore: () => {
      subtle.decrypt = real;
    },
    atCapture: () => atCapture,
    now: () => (captured === null ? null : new Uint8Array(captured)),
  };
}

/** A fresh locked tab on the fixture record, unlocked: every sweep round starts here. */
async function freshUnlocked() {
  lock();
  const api = fakeFetch([{ status: 200, body: fixture.record }]);
  configureSession(api);
  await refresh();
  await unlock(PASSPHRASE);
  return api;
}

const SWEEP_PLAIN = new TextEncoder().encode("sweep canary body");
const SWEEP_META = { v: 1, name: "sweep.md", mime: "text/markdown", kind: "text" };

// Sealed lazily on first use (never at module level: the runner starts tests
// during the file's top-level awaits, and a module-level session call would
// race them). openItem always opens the same container.
let sweepSealed = null;
async function sweepFixture() {
  if (sweepSealed === null) {
    lock();
    const api = fakeFetch([{ status: 200, body: fixture.record }]);
    configureSession(api);
    await refresh(); // the record fields this tab unlocks against (a prior test may hold another record)
    await unlock(PASSPHRASE);
    sweepSealed = await sealItem(SWEEP_PLAIN, SWEEP_META);
  }
  return sweepSealed;
}

const SWEEP_FLOWS = [
  { name: "changePassphrase", run: () => changePassphrase(PASSPHRASE, NEW_PASSPHRASE) },
  { name: "newRecoveryCode", run: () => newRecoveryCode() },
  { name: "recover (started unlocked)", run: () => recover(fixture.material.recoveryCode, RECOVERY_PASS) },
  { name: "sealItem", run: () => sealItem(SWEEP_PLAIN, SWEEP_META) },
  {
    name: "openItem",
    run: async () => {
      const sealed = await sweepFixture();
      return openItem(sealed.container, sealed.dekWrapped);
    },
  },
];

test("a lock inside the decrypt of openItem answers INVALID_STATE and returns nothing", async () => {
  const sealed = await sweepFixture();
  lock();
  const api = fakeFetch([]);
  configureSession(api);
  await unlock(PASSPHRASE);
  // openItem's SubtleCrypto calls: digest, importKey, decrypt (the unwrap), importKey, decrypt (the item decrypt).
  const hook = lockOnMethod("decrypt", 2); // the decrypt inside decryptItem
  let error;
  try {
    await openItem(sealed.container, sealed.dekWrapped);
  } catch (caught) {
    error = caught;
  } finally {
    hook.restore();
  }
  assert.ok(hook.fired(), "the hook fired inside the item decrypt");
  assert.ok(error, "openItem did not resolve");
  assert.equal(error.code, "INVALID_STATE", "a lock during the decrypt never returns the plaintext");
  assert.equal(getAccountKeyStatus(), "locked", "the tab stays locked");
});

test("a lock inside the unwrap of openItem answers INVALID_STATE, never DECRYPT_FAILED", async () => {
  const sealed = await sweepFixture();
  // Position 1: the lock lands before the wrap key is imported (the wrap-context hash).
  {
    const api = await freshUnlocked();
    const hook = lockOnMethod("digest", 1);
    let error;
    try {
      await openItem(sealed.container, sealed.dekWrapped);
    } catch (caught) {
      error = caught;
    } finally {
      hook.restore();
    }
    assert.ok(hook.fired(), "the hook fired inside the unwrap");
    assert.ok(error, "openItem did not resolve");
    assert.equal(error.code, "INVALID_STATE", "the wiped wrap key fails the unwrap, and the lock says so");
    assert.notEqual(error.code, "DECRYPT_FAILED");
    assert.equal(getAccountKeyStatus(), "locked");
    assert.equal(api.calls.filter((call) => call.method === "PUT").length, 0);
  }
  // Position 2: the lock lands inside the import of the wrap key itself.
  {
    const api = await freshUnlocked();
    const hook = lockOnMethod("importKey", 1);
    let error;
    try {
      await openItem(sealed.container, sealed.dekWrapped);
    } catch (caught) {
      error = caught;
    } finally {
      hook.restore();
    }
    assert.ok(hook.fired(), "the hook fired inside the import");
    assert.ok(error, "openItem did not resolve");
    assert.equal(error.code, "INVALID_STATE");
    assert.notEqual(error.code, "DECRYPT_FAILED");
    assert.equal(getAccountKeyStatus(), "locked");
    assert.equal(api.calls.filter((call) => call.method === "PUT").length, 0);
  }
});

test("the data key of openItem reads all zero after the call", async () => {
  const sealed = await sweepFixture();
  lock();
  const api = fakeFetch([]);
  configureSession(api);
  await unlock(PASSPHRASE);
  // (a) openItem resolves: the same memory that held the data key reads all zero after.
  {
    const capture = captureUnwrapAnswerBytes();
    await openItem(sealed.container, sealed.dekWrapped);
    capture.restore();
    assert.ok(capture.atCapture().some((byte) => byte !== 0), "the unwrap's answer held the data key");
    assert.ok(capture.now().every((byte) => byte === 0), "the data key reads all zero after openItem resolves");
  }
  // (b) openItem rejects (a lock inside the item decrypt, as in the test above): wiped too.
  {
    const capture = captureUnwrapAnswerBytes();
    const hook = lockOnMethod("decrypt", 2);
    let error;
    try {
      await openItem(sealed.container, sealed.dekWrapped);
    } catch (caught) {
      error = caught;
    } finally {
      hook.restore();
      capture.restore();
    }
    assert.equal(error?.code, "INVALID_STATE");
    assert.ok(capture.atCapture().some((byte) => byte !== 0), "the unwrap's answer held the data key");
    assert.ok(capture.now().every((byte) => byte === 0), "the data key reads all zero after openItem rejects");
  }
});

/** Configures the session so that lock() fires while each PUT is in flight. */
function configureSessionWithPutLock(responses, options = {}) {
  const api = fakeFetch(responses, options);
  const base = api.fetch;
  api.fetch = async (path, init) => {
    if (init?.method === "PUT") lock();
    return base(path, init);
  };
  configureSession(api);
  return api;
}

test("a lock during the PUT of changePassphrase stores no digest; the new passphrase then unlocks the record", async () => {
  lock();
  configureSessionWithPutLock([
    { status: 200, body: fixture.record },
    { status: 200, echoUpdatedAt: "2026-12-15T20:00:00.000Z" },
  ]);
  await refresh();
  await unlock(PASSPHRASE);
  await changePassphrase(PASSPHRASE, NEW_PASSPHRASE); // resolves: the write landed
  assert.equal(getAccountKeyStatus(), "locked", "the tab stays locked through a landed write");
  const internals = __accountKeySessionInternals();
  assert.equal(internals.passphraseDigest, null, "no digest was stored while locked");
  assert.equal(internals.masterKey, null, "no master key in memory");
  assert.equal(internals.itemWrapKey, null, "no item wrap key in memory");
  await unlock(NEW_PASSPHRASE);
  assert.equal(getAccountKeyStatus(), "unlocked", "the new passphrase then unlocks the record");
});

test("a lock during the PUT of recover (started unlocked) stores nothing; the new passphrase then unlocks the record", async () => {
  lock();
  configureSessionWithPutLock([
    { status: 200, body: fixture.record },
    { status: 200, echoUpdatedAt: "2026-12-15T20:05:00.000Z" },
  ]);
  await refresh();
  await unlock(PASSPHRASE);
  await recover(fixture.material.recoveryCode, RECOVERY_PASS); // resolves: the write landed
  assert.equal(getAccountKeyStatus(), "locked", "the tab stays locked through a landed write");
  const internals = __accountKeySessionInternals();
  assert.equal(internals.masterKey, null, "no master key stored");
  assert.equal(internals.itemWrapKey, null, "no item wrap key stored");
  assert.equal(internals.passphraseDigest, null, "no digest stored");
  await unlock(RECOVERY_PASS);
  assert.equal(getAccountKeyStatus(), "unlocked", "the new passphrase opens the recovered record");
});

test("sweep: a lock inside each SubtleCrypto call of every unlocked flow is honoured", async () => {
  for (const flow of SWEEP_FLOWS) {
    for (let k = 1; k <= 40; k += 1) {
      const api = await freshUnlocked();
      const putsBefore = api.calls.filter((call) => call.method === "PUT").length;
      const hook = lockOnCryptoCall(k);
      let error;
      try {
        await flow.run();
      } catch (caught) {
        error = caught;
      } finally {
        hook.restore();
      }
      if (!hook.state.fired) break; // the flow has k-1 crypto calls; this flow is done
      const internals = __accountKeySessionInternals();
      const putsAfter = api.calls.filter((call) => call.method === "PUT").length - putsBefore;
      const allNull =
        internals.masterKey === null && internals.itemWrapKey === null && internals.passphraseDigest === null;
      const where = `${flow.name} lock at crypto call ${k} (${hook.state.method})`;
      if (flow.name === "openItem") {
        assert.ok(error, `${where}: openItem never resolves`);
        assert.equal(error.code, "INVALID_STATE", `${where}: the answer is INVALID_STATE`);
        assert.equal(putsAfter, 0, `${where}: openItem sends nothing`);
        assert.ok(allNull, `${where}: nothing is stored`);
      } else if (error) {
        assert.equal(error.code, "INVALID_STATE", `${where}: a rejected flow answers INVALID_STATE, got ${error.code}`);
        assert.equal(putsAfter, 0, `${where}: a rejected flow sends no PUT`);
        assert.ok(allNull, `${where}: nothing is stored`);
      } else {
        // Only a PUT that landed may resolve the flow, into a locked tab with nothing in memory.
        assert.equal(getAccountKeyStatus(), "locked", `${where}: a resolved flow leaves the tab locked`);
        assert.ok(putsAfter >= 1, `${where}: the flow resolved only after its PUT landed`);
        assert.ok(allNull, `${where}: every key array is null`);
      }
    }
  }
});

// --- review round 3 (security L5): the read-back guards each of its three comparisons ---

test("a newRecoveryCode whose stored row differs only in the recovery wrap answers NETWORK", async () => {
  lock();
  const store = { value: null };
  const api = fakeFetch(
    [
      { status: 200, body: fixture.record },
      { applyToStore: true, storeUpdatedAt: "2026-12-15T21:00:00.000Z", transportError: true },
      { storePatch: { mk_wrapped_recovery: other.record.mk_wrapped_recovery }, fromStore: true },
    ],
    { store },
  );
  configureSession(api);
  await refresh();
  await unlock(PASSPHRASE);
  await assert.rejects(
    newRecoveryCode(),
    (error) => error instanceof AccountKeyError && error.code === "NETWORK",
    "a stored row that differs in the recovery wrap is not this body's write",
  );
});

test("a replace whose stored row differs only in the salt answers NETWORK", async () => {
  lock();
  const store = { value: null };
  const api = fakeFetch(
    [
      { status: 200, body: fixture.record },
      { applyToStore: true, storeUpdatedAt: "2026-12-15T21:05:00.000Z", transportError: true },
      { storePatch: { salt: other.record.salt }, fromStore: true },
    ],
    { store },
  );
  configureSession(api);
  await refresh();
  await unlock(PASSPHRASE);
  await assert.rejects(
    changePassphrase(PASSPHRASE, NEW_PASSPHRASE),
    (error) => error instanceof AccountKeyError && error.code === "NETWORK",
    "a stored row that differs in the salt is not this body's write",
  );
});

// --- PR 4a-2: the session pins its record across awaits ---

/** Runs one refresh() when the n-th call of one subtle method has answered. */
function refreshOnMethod(method, number) {
  const subtle = globalThis.crypto.subtle;
  const original = subtle[method];
  let seen = 0;
  subtle[method] = async function (...args) {
    const out = await original.apply(this, args);
    seen += 1;
    if (seen === number) await refresh();
    return out;
  };
  return { restore: () => { subtle[method] = original; }, fired: () => seen >= number };
}

/** Fires notifyAccountKeyPageHidden() once, at the k-th SubtleCrypto call of the flow. */
function hideOnCryptoCall(number) {
  const subtle = globalThis.crypto.subtle;
  const names = ["digest", "importKey", "deriveBits", "encrypt", "decrypt"];
  const originals = new Map(names.map((name) => [name, subtle[name]]));
  const state = { fired: false, method: null };
  let seen = 0;
  for (const name of names) {
    subtle[name] = function (...args) {
      seen += 1;
      if (seen === number && !state.fired) {
        state.fired = true;
        state.method = name;
        notifyAccountKeyPageHidden();
      }
      return originals.get(name).apply(this, args);
    };
  }
  return {
    state,
    restore: () => {
      for (const [name, original] of originals) subtle[name] = original;
    },
  };
}

/** Configures the session so that notifyAccountKeyPageHidden() fires when the PUT is issued. */
function configureSessionWithPutHide(responses, options = {}) {
  const api = fakeFetch(responses, options);
  const base = api.fetch;
  api.fetch = async (path, init) => {
    if (init?.method === "PUT") notifyAccountKeyPageHidden();
    return base(path, init);
  };
  configureSession(api);
  return api;
}

/** U1: a refresh that adopts a second account's record during unlock's derivation stops it. */
test("unlock with a mid-derivation adopt of another record: INVALID_STATE, locked, arrays null, the other passphrase then unlocks", async () => {
  lock();
  const api = fakeFetch([{ status: 200, body: fixture.record }, { status: 200, body: other.record }]);
  configureSession(api);
  await refresh(); // locked on the fixture record
  const hook = refreshOnMethod("deriveBits", 1); // fires inside unlockAccount's derivation
  try {
    await assert.rejects(
      unlock(PASSPHRASE),
      (error) => error instanceof AccountKeyError && error.code === "INVALID_STATE",
    );
  } finally {
    hook.restore();
  }
  assert.ok(hook.fired(), "the refresh ran during the derivation");
  assert.equal(getAccountKeyStatus(), "locked");
  const internals = __accountKeySessionInternals();
  assert.equal(internals.masterKey, null, "no master key was stored");
  assert.equal(internals.itemWrapKey, null, "no item wrap key was stored");
  assert.equal(internals.passphraseDigest, null, "no digest was stored");
  await unlock(OTHER_PASSPHRASE);
  assert.equal(getAccountKeyStatus(), "unlocked", "the second account's passphrase unlocks the adopted record");
});

/** U2: recover from locked with the same interleaving after recoverAccount. */
test("recover from locked with a mid-flight adopt: INVALID_STATE, exactly zero PUTs, stays locked", async () => {
  lock();
  const api = fakeFetch([{ status: 200, body: fixture.record }, { status: 200, body: other.record }]);
  configureSession(api);
  await refresh(); // locked
  const hook = refreshOnMethod("deriveBits", 1); // fires inside recoverAccount
  try {
    await assert.rejects(
      recover(fixture.material.recoveryCode, RECOVERY_PASS),
      (error) => error instanceof AccountKeyError && error.code === "INVALID_STATE",
    );
  } finally {
    hook.restore();
  }
  assert.ok(hook.fired(), "the refresh ran during recoverAccount");
  assert.equal(api.calls.filter((call) => call.method === "PUT").length, 0, "nothing was sent");
  assert.equal(getAccountKeyStatus(), "locked");
});

/** U3: recover from unlocked with the same interleaving. */
test("recover from unlocked with a mid-flight adopt: INVALID_STATE, zero PUTs, the refresh locked the tab", async () => {
  lock();
  const api = fakeFetch([{ status: 200, body: fixture.record }, { status: 200, body: other.record }]);
  configureSession(api);
  await refresh();
  await unlock(PASSPHRASE);
  const hook = refreshOnMethod("deriveBits", 1);
  try {
    await assert.rejects(
      recover(fixture.material.recoveryCode, RECOVERY_PASS),
      (error) => error instanceof AccountKeyError && error.code === "INVALID_STATE",
    );
  } finally {
    hook.restore();
  }
  assert.equal(api.calls.filter((call) => call.method === "PUT").length, 0, "nothing was sent");
  assert.equal(getAccountKeyStatus(), "locked", "the refresh that adopted another record locked the tab");
});

/** U4: the lock generation (and the record pin) stop changePassphrase and newRecoveryCode mid-flight. */
test("changePassphrase and newRecoveryCode with an adopt between the rewrap and the PUT: INVALID_STATE, zero PUTs", async () => {
  // changePassphrase: the adopt lands while the new digest is being derived.
  lock();
  const api = fakeFetch([{ status: 200, body: fixture.record }, { status: 200, body: other.record }]);
  configureSession(api);
  await refresh();
  await unlock(PASSPHRASE);
  const hook = refreshOnMethod("digest", 2); // digest 1 is the policy check; 2 is the new digest
  try {
    await assert.rejects(
      changePassphrase(PASSPHRASE, NEW_PASSPHRASE),
      (error) => error instanceof AccountKeyError && error.code === "INVALID_STATE",
    );
  } finally {
    hook.restore();
  }
  assert.ok(hook.fired(), "the refresh ran after the rewrap");
  assert.equal(api.calls.filter((call) => call.method === "PUT").length, 0, "changePassphrase sent nothing");

  // newRecoveryCode: the adopt lands right after the new wrap is built.
  lock();
  const api2 = fakeFetch([{ status: 200, body: fixture.record }, { status: 200, body: other.record }]);
  configureSession(api2);
  await refresh();
  await unlock(PASSPHRASE);
  const hook2 = refreshOnMethod("encrypt", 1); // the wrap's AES-GCM encrypt is the flow's last crypto call
  try {
    await assert.rejects(
      newRecoveryCode(),
      (error) => error instanceof AccountKeyError && error.code === "INVALID_STATE",
    );
  } finally {
    hook2.restore();
  }
  assert.ok(hook2.fired(), "the refresh ran after the new wrap");
  assert.equal(api2.calls.filter((call) => call.method === "PUT").length, 0, "newRecoveryCode sent nothing");
});

/** U5: setup stops when a refresh adopts a record between the refetch and the PUT. */
test("setup with an adopt after the refetch: nothing sent, the status is locked", async () => {
  lock();
  const api = fakeFetch([
    { status: 404, body: { detail: { code: "account_key_missing" } } },
    { status: 200, body: fixture.record },
  ]);
  configureSession(api);
  const hook = refreshOnMethod("digest", 1); // the policy check's common-list hash
  let caught;
  try {
    await setup(PASSPHRASE);
  } catch (error) {
    caught = error;
  } finally {
    hook.restore();
  }
  assert.ok(hook.fired(), "the refresh ran after the refetch");
  assert.ok(caught instanceof AccountKeyError, "setup refused");
  assert.equal(caught.code, "EXISTS", "a record appeared mid-flight: the refetch's 404 is no longer true");
  assert.equal(api.calls.filter((call) => call.method === "PUT").length, 0, "nothing was sent");
  assert.equal(getAccountKeyStatus(), "locked");
});

/** U6: a 404 on a locked tab clears the record fields. */
test("a 404 on a locked tab shows none and clears the record fields", async () => {
  lock();
  const api = fakeFetch([{ status: 200, body: fixture.record }, { status: 404, body: { detail: { code: "account_key_missing" } } }]);
  configureSession(api);
  await refresh();
  assert.equal(getAccountKeyStatus(), "locked");
  await refresh();
  assert.equal(getAccountKeyStatus(), "none");
  const internals = __accountKeySessionInternals();
  assert.equal(internals.recordSalt, null);
  assert.equal(internals.recordMkWrappedPass, null);
  assert.equal(internals.recordMkWrappedRecovery, null);
  assert.equal(internals.recordIterations, null);
  assert.equal(internals.recordUpdatedAt, null);
});

/** U7: a 200 whose body is malformed is refused as SERVER_REJECTED and never adopted. */
test("a malformed 200 body is refused as SERVER_REJECTED and never adopted", async () => {
  const badBodies = {
    "lacks mk_wrapped_recovery": (() => {
      const copy = { ...fixture.record };
      delete copy.mk_wrapped_recovery;
      return copy;
    })(),
    "44-byte mk_wrapped_pass": { ...fixture.record, mk_wrapped_pass: b64urlEncode(new Uint8Array(44).fill(7)) },
    "lacks v": (() => {
      const copy = { ...fixture.record };
      delete copy.v;
      return copy;
    })(),
    "v is 2": { ...fixture.record, v: 2 },
    "lacks kdf": (() => {
      const copy = { ...fixture.record };
      delete copy.kdf;
      return copy;
    })(),
    "wrong kdf.id": { ...fixture.record, kdf: { ...fixture.record.kdf, id: "PBKDF2" } },
    "kdf.iterations is a string": { ...fixture.record, kdf: { ...fixture.record.kdf, iterations: "600000" } },
    "kdf.iterations is not an integer": { ...fixture.record, kdf: { ...fixture.record.kdf, iterations: 600000.5 } },
    "salt is 20 bytes": { ...fixture.record, salt: b64urlEncode(new Uint8Array(20).fill(3)) },
    "lacks updated_at": (() => {
      const copy = { ...fixture.record };
      delete copy.updated_at;
      return copy;
    })(),
    "updated_at is a number": { ...fixture.record, updated_at: 123 },
  };
  for (const [what, bad] of Object.entries(badBodies)) {
    lock();
    const api = fakeFetch([{ status: 200, body: fixture.record }, { status: 200, body: bad }]);
    configureSession(api);
    await refresh();
    const before = __accountKeySessionInternals();
    let caught;
    try {
      await refresh();
    } catch (error) {
      caught = error;
    }
    assert.ok(caught instanceof AccountKeyError, `${what}: refresh rejected`);
    assert.equal(caught.code, "SERVER_REJECTED", what);
    const after = __accountKeySessionInternals();
    assert.equal(getAccountKeyStatus(), "locked", `${what}: the status is unchanged`);
    assert.deepEqual(b64urlEncode(after.recordSalt), b64urlEncode(before.recordSalt), `${what}: the salt was not adopted`);
    assert.deepEqual(
      b64urlEncode(after.recordMkWrappedPass),
      b64urlEncode(before.recordMkWrappedPass),
      `${what}: the passphrase wrap was not adopted`,
    );
    assert.equal(after.recordUpdatedAt, before.recordUpdatedAt, `${what}: updated_at was not adopted`);
  }
});

/** U8: with no interleaving, every replace PUT carries the record's own salt and prev_updated_at. */
test("with no interleaving the replace PUTs carry the record's own salt and prev_updated_at", async () => {
  const expectOwnRecord = (api, what) => {
    const put = api.calls.find((call) => call.method === "PUT");
    assert.ok(put, `${what}: a PUT was sent`);
    assert.equal(put.body.prev_updated_at, fixture.record.updated_at, `${what}: prev_updated_at is the record's own`);
    assert.equal(put.body.salt, fixture.record.salt, `${what}: the salt is the record's own`);
  };
  lock();
  const api = fakeFetch([{ status: 200, body: fixture.record }, { status: 200, echoUpdatedAt: "2026-12-16T02:00:00.000Z" }]);
  configureSession(api);
  await refresh();
  await unlock(PASSPHRASE);
  await changePassphrase(PASSPHRASE, NEW_PASSPHRASE);
  expectOwnRecord(api, "changePassphrase");

  lock();
  const api2 = fakeFetch([{ status: 200, body: fixture.record }, { status: 200, echoUpdatedAt: "2026-12-16T02:01:00.000Z" }]);
  configureSession(api2);
  await refresh();
  await unlock(PASSPHRASE);
  await newRecoveryCode();
  expectOwnRecord(api2, "newRecoveryCode");

  lock();
  const api3 = fakeFetch([{ status: 200, body: fixture.record }, { status: 200, echoUpdatedAt: "2026-12-16T02:02:00.000Z" }]);
  configureSession(api3);
  await refresh();
  await recover(fixture.material.recoveryCode, RECOVERY_PASS);
  expectOwnRecord(api3, "recover");
});

/** U9: a page hidden during a flow that starts from locked or none stops it (item 7). */
test("sweep: a page hidden at each crypto await of setup, unlock and recover (from locked) stops the flow", async () => {
  const flows = [
    {
      name: "setup (from none)",
      arm: () => {
        lock();
        const api = fakeFetch([
          { status: 404, body: { detail: { code: "account_key_missing" } } },
          { status: 201, echoUpdatedAt: "2026-12-16T03:00:00.000Z" },
        ]);
        configureSession(api);
        return api;
      },
      run: () => setup(PASSPHRASE),
      statusBeforePut: "none",
      puts: (api) => api.calls.filter((call) => call.method === "PUT").length,
    },
    {
      name: "unlock (from locked)",
      arm: async () => {
        lock();
        const api = fakeFetch([{ status: 200, body: fixture.record }]);
        configureSession(api);
        await refresh();
        return api;
      },
      run: () => unlock(PASSPHRASE),
      statusBeforePut: "locked",
      puts: (api) => api.calls.filter((call) => call.method === "PUT").length,
    },
    {
      name: "recover (from locked)",
      arm: async () => {
        lock();
        const api = fakeFetch([{ status: 200, body: fixture.record }, { status: 200, echoUpdatedAt: "2026-12-16T03:05:00.000Z" }]);
        configureSession(api);
        await refresh();
        return api;
      },
      run: () => recover(fixture.material.recoveryCode, RECOVERY_PASS),
      statusBeforePut: "locked",
      puts: (api) => api.calls.filter((call) => call.method === "PUT").length,
    },
  ];
  for (const flow of flows) {
    for (let k = 1; k <= 30; k += 1) {
      const api = await flow.arm();
      const hook = hideOnCryptoCall(k);
      let error;
      try {
        await flow.run();
      } catch (caught) {
        error = caught;
      } finally {
        hook.restore();
      }
      if (!hook.state.fired) break; // past the flow's crypto calls: this flow is done
      const where = `${flow.name} page hidden at crypto call ${k} (${hook.state.method})`;
      assert.ok(error, `${where}: the flow did not resolve before its PUT`);
      assert.equal(error.code, "INVALID_STATE", `${where}: the flow answers INVALID_STATE`);
      assert.equal(flow.puts(api), 0, `${where}: nothing was sent`);
      assert.equal(getAccountKeyStatus(), flow.statusBeforePut, `${where}: the status is unchanged`);
      const internals = __accountKeySessionInternals();
      assert.equal(internals.masterKey, null, `${where}: no master key in memory`);
      assert.equal(internals.itemWrapKey, null, `${where}: no item wrap key in memory`);
      assert.equal(internals.passphraseDigest, null, `${where}: no digest in memory`);
    }
  }

  // A page hidden while the PUT is in flight: the write lands, the record is
  // adopted, the tab stays locked, and no key material is stored. Never unlocked.
  lock();
  const setupApi = configureSessionWithPutHide([
    { status: 404, body: { detail: { code: "account_key_missing" } } },
    { status: 201, echoUpdatedAt: "2026-12-16T03:10:00.000Z" },
  ]);
  const setupCode = await setup(PASSPHRASE, streamRng(RNG_HEX));
  assert.match(setupCode, /^[0-9A-Z]{4}(-[0-9A-Z]{4}){5}$/, "setup still returns its code, once");
  assert.equal(getAccountKeyStatus(), "locked", "setup ends locked when the page hid during the PUT");
  assert.notEqual(getAccountKeyStatus(), "unlocked");
  const setupInternals = __accountKeySessionInternals();
  const setupPut = setupApi.calls.find((call) => call.method === "PUT");
  assert.equal(b64urlEncode(setupInternals.recordSalt), setupPut.body.salt, "the adopted record is the new one");
  assert.equal(setupInternals.recordUpdatedAt, "2026-12-16T03:10:00.000Z");
  assert.equal(setupInternals.masterKey, null);
  assert.equal(setupInternals.itemWrapKey, null);
  assert.equal(setupInternals.passphraseDigest, null);

  lock();
  const recoverApi = configureSessionWithPutHide([
    { status: 200, body: fixture.record },
    { status: 200, echoUpdatedAt: "2026-12-16T03:15:00.000Z" },
  ]);
  await refresh();
  await recover(fixture.material.recoveryCode, RECOVERY_PASS);
  assert.equal(recoverApi.calls.filter((call) => call.method === "PUT").length, 1, "the recover PUT landed");
  assert.equal(getAccountKeyStatus(), "locked", "recover ends locked when the page hid during the PUT");
  const recoverInternals = __accountKeySessionInternals();
  assert.equal(recoverInternals.recordUpdatedAt, "2026-12-16T03:15:00.000Z", "the adopted record is the new one");
  assert.equal(recoverInternals.masterKey, null);
  assert.equal(recoverInternals.itemWrapKey, null);
  assert.equal(recoverInternals.passphraseDigest, null);
});

/** U10: a slow refresh answer never overwrites a newer record (item 8). */
test("a GET with the old record answers after changePassphrase finished: the tab stays unlocked on the new record", async () => {
  const entries = [
    { status: 200, body: fixture.record }, // the initial refresh
    { status: 200, body: fixture.record, gate: true }, // the slow GET with the old record
    { status: 200, echoUpdatedAt: "2026-12-16T04:00:00.000Z" }, // the write
  ];
  const calls = [];
  const fetch = async (path, init) => {
    const entry = entries[Math.min(calls.length, entries.length - 1)];
    const body = init?.body ? JSON.parse(init.body) : null;
    calls.push({ path, method: init?.method ?? "GET", body });
    if (entry.gate) await new Promise((resolve) => { entry.release = resolve; });
    let responseBody = entry.body ?? {};
    if (entry.echoUpdatedAt) {
      const stored = { ...body };
      delete stored.prev_updated_at;
      responseBody = { ...stored, updated_at: entry.echoUpdatedAt };
    }
    return new Response(JSON.stringify(responseBody), {
      status: entry.status ?? 200,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  };
  lock();
  configureAccountKeySession({ fetch, scheduleTimeout: testTimers.scheduleTimeout, cancelTimeout: testTimers.cancelTimeout });
  await refresh(); // locked on the old record
  await unlock(PASSPHRASE); // unlocked
  const stale = refresh(); // the GET is in flight, held at the gate
  await changePassphrase(PASSPHRASE, NEW_PASSPHRASE); // the write lands first
  assert.equal(getAccountKeyStatus(), "unlocked");
  entries[1].release(); // now the old record's answer arrives
  await stale;
  assert.equal(getAccountKeyStatus(), "unlocked", "the stale answer did not lock or overwrite the tab");
  const internals = __accountKeySessionInternals();
  assert.equal(internals.recordUpdatedAt, "2026-12-16T04:00:00.000Z", "the tab still holds the new record");
  lock();
  await unlock(NEW_PASSPHRASE);
  assert.equal(getAccountKeyStatus(), "unlocked", "the new passphrase opens the tab");
  lock();
  await assert.rejects(
    unlock(PASSPHRASE),
    (error) => error instanceof CryptoError && error.code === "WRONG_PASSPHRASE",
    "the old passphrase does not",
  );
});

/** U11: the passphrase's byte copies are wiped (item 9), where the copies can be observed. */
test("the passphrase byte copies are wiped: the UTF-8 bytes, the imported buffer copy and the full digest", async () => {
  // (a) derivePassphraseKek directly: TextEncoder.encode's array and the PBKDF2 import's buffer.
  lock();
  const api = fakeFetch([{ status: 200, body: fixture.record }]);
  configureSession(api);
  await refresh();
  const realEncode = TextEncoder.prototype.encode;
  const encodeA = [];
  TextEncoder.prototype.encode = function (text) {
    const out = realEncode.call(this, text);
    encodeA.push(out);
    return out;
  };
  const subtle = globalThis.crypto.subtle;
  const realImportKey = subtle.importKey;
  const importedA = [];
  subtle.importKey = function (format, data, algorithm, ...rest) {
    if (algorithm === "PBKDF2") importedA.push({ data, atCapture: new Uint8Array(data).slice() });
    return realImportKey.call(this, format, data, algorithm, ...rest);
  };
  try {
    await derivePassphraseKek(PASSPHRASE, fixture.material.salt);
  } finally {
    TextEncoder.prototype.encode = realEncode;
    subtle.importKey = realImportKey;
  }
  assert.equal(importedA.length, 1, "one PBKDF2 import");
  assert.ok(importedA[0].atCapture.some((byte) => byte !== 0), "the imported buffer held the passphrase bytes");
  assert.ok(new Uint8Array(importedA[0].data).every((byte) => byte === 0), "the imported buffer copy is wiped");
  assert.ok(encodeA.length >= 1, "the UTF-8 encoding was captured");
  for (const bytes of encodeA) {
    assert.ok(bytes.every((byte) => byte === 0), "the UTF-8 passphrase bytes are wiped");
  }

  // (b) via unlock(): passphraseDigestOf's UTF-8 bytes and its full digest. unlock()
  // makes exactly one digest call, so the captured answer is unambiguous.
  lock();
  const encodeB = [];
  TextEncoder.prototype.encode = function (text) {
    const out = realEncode.call(this, text);
    encodeB.push(out);
    return out;
  };
  const realDigest = subtle.digest;
  const digestAnswers = [];
  subtle.digest = async function (...args) {
    const out = await realDigest.apply(this, args);
    digestAnswers.push({ buffer: out, atCapture: new Uint8Array(out).slice() });
    return out;
  };
  try {
    await unlock(PASSPHRASE);
  } finally {
    TextEncoder.prototype.encode = realEncode;
    subtle.digest = realDigest;
  }
  assert.equal(getAccountKeyStatus(), "unlocked", "unlock still works with the wipes in place");
  assert.equal(digestAnswers.length, 1, "unlock makes exactly one digest call");
  assert.ok(digestAnswers[0].atCapture.some((byte) => byte !== 0), "the full digest held real bytes");
  assert.ok(new Uint8Array(digestAnswers[0].buffer).every((byte) => byte === 0), "the full digest is wiped before the prefix is returned");
  assert.ok(encodeB.length >= 1);
  for (const bytes of encodeB) {
    assert.ok(bytes.every((byte) => byte === 0), "every UTF-8 passphrase copy of the flow is wiped");
  }
});

/** U12: a lost answer whose read-back shows another device's record locks the tab now (item 10). */
test("a lost answer with a foreign read-back refreshes before NETWORK: the tab locks now", async () => {
  lock();
  const api = fakeFetch([
    { status: 200, body: fixture.record },
    { status: 409, body: { detail: { code: "account_key_conflict" } }, transportError: true },
    { status: 200, body: other.record }, // the read-back: another device's record
    { status: 200, body: other.record }, // the refresh that locks the tab
  ]);
  configureSession(api);
  await refresh();
  await unlock(PASSPHRASE);
  await assert.rejects(
    changePassphrase(PASSPHRASE, NEW_PASSPHRASE),
    (error) => error instanceof AccountKeyError && error.code === "NETWORK",
  );
  assert.equal(getAccountKeyStatus(), "locked", "the tab locks now, not at its next write");
  const internals = __accountKeySessionInternals();
  assert.equal(internals.masterKey, null);
  assert.equal(internals.passphraseDigest, null);
});

test("a lost answer whose read-back shows the tab's own record changes nothing", async () => {
  lock();
  const api = fakeFetch([
    { status: 200, body: fixture.record },
    { transportError: true },
    { status: 200, body: fixture.record }, // the read-back: the write never landed
  ]);
  configureSession(api);
  await refresh();
  await unlock(PASSPHRASE);
  await assert.rejects(
    changePassphrase(PASSPHRASE, NEW_PASSPHRASE),
    (error) => error instanceof AccountKeyError && error.code === "NETWORK",
  );
  assert.equal(getAccountKeyStatus(), "unlocked", "the tab stays unlocked");
  assert.equal(api.calls.length, 3, "no extra refresh after a read-back that shows the tab's own record");
});

/** U13: every exit that does not store what a write flow drew wipes it (item 11). */
function captureFlowBuffers() {
  const subtle = globalThis.crypto.subtle;
  const realDecrypt = subtle.decrypt;
  const realDeriveBits = subtle.deriveBits;
  const realDigest = subtle.digest;
  const captured = [];
  const watchedDigestBuffers = new Set();
  subtle.decrypt = async function (...args) {
    const out = await realDecrypt.apply(this, args);
    captured.push({ tag: "decrypt", buffer: out, atCapture: new Uint8Array(out).slice() });
    return out;
  };
  subtle.deriveBits = async function (...args) {
    const out = await realDeriveBits.apply(this, args);
    captured.push({ tag: "deriveBits", buffer: out, atCapture: new Uint8Array(out).slice() });
    return out;
  };
  subtle.digest = async function (...args) {
    const out = await realDigest.apply(this, args);
    captured.push({ tag: "digest", buffer: out, atCapture: new Uint8Array(out).slice() });
    watchedDigestBuffers.add(out); // the flow's 16-byte prefix is a slice of one of these
    return out;
  };
  const realSlice = Uint8Array.prototype.slice;
  const prefixSlices = [];
  Uint8Array.prototype.slice = function (...args) {
    const out = realSlice.apply(this, args);
    if (watchedDigestBuffers.has(this.buffer) && out.length === 16) prefixSlices.push(out);
    return out;
  };
  return {
    restore() {
      subtle.decrypt = realDecrypt;
      subtle.deriveBits = realDeriveBits;
      subtle.digest = realDigest;
      Uint8Array.prototype.slice = realSlice;
    },
    captured,
    prefixSlices,
  };
}

test("a refused or lost write wipes the master key copy, the item wrap key and the digest", async () => {
  const scenarios = [
    {
      name: "recover (unlocked) with a CONFLICT",
      responses: [
        { status: 200, body: fixture.record },
        { status: 409, body: { detail: { code: "account_key_conflict" } } },
        { status: 200, body: fixture.record }, // the conflict handler's refresh
      ],
      run: () => recover(fixture.material.recoveryCode, RECOVERY_PASS),
      expectedCode: "CONFLICT",
      expectedStatus: "unlocked",
    },
    {
      name: "changePassphrase with a CONFLICT",
      responses: [
        { status: 200, body: fixture.record },
        { status: 409, body: { detail: { code: "account_key_conflict" } } },
        { status: 200, body: fixture.record },
      ],
      run: () => changePassphrase(PASSPHRASE, NEW_PASSPHRASE),
      expectedCode: "CONFLICT",
      expectedStatus: "unlocked",
    },
    {
      name: "recover (unlocked) with a lost answer",
      responses: [
        { status: 200, body: fixture.record },
        { transportError: true },
        { status: 200, body: fixture.record }, // the read-back: the tab's own record
      ],
      run: () => recover(fixture.material.recoveryCode, RECOVERY_PASS),
      expectedCode: "NETWORK",
      expectedStatus: "unlocked",
      expectedCalls: 3,
    },
    {
      name: "changePassphrase with a lost answer",
      responses: [
        { status: 200, body: fixture.record },
        { transportError: true },
        { status: 200, body: fixture.record },
      ],
      run: () => changePassphrase(PASSPHRASE, NEW_PASSPHRASE),
      expectedCode: "NETWORK",
      expectedStatus: "unlocked",
      expectedCalls: 3,
    },
  ];
  for (const scenario of scenarios) {
    lock();
    const api = fakeFetch(scenario.responses);
    configureSession(api);
    await refresh();
    await unlock(PASSPHRASE);
    const capture = captureFlowBuffers();
    let error;
    try {
      await scenario.run();
    } catch (caught) {
      error = caught;
    } finally {
      capture.restore();
    }
    const where = scenario.name;
    assert.ok(error, `${where}: the call rejected`);
    assert.equal(error.code, scenario.expectedCode, where);
    assert.equal(getAccountKeyStatus(), scenario.expectedStatus, where);
    if (scenario.expectedCalls !== undefined) {
      assert.equal(api.calls.length, scenario.expectedCalls, `${where}: no extra request after the read-back`);
    }
    const decryptAnswers = capture.captured.filter((entry) => entry.tag === "decrypt");
    assert.ok(decryptAnswers.length >= 1, `${where}: the unwrap answers were captured`);
    for (const entry of decryptAnswers) {
      assert.ok(entry.atCapture.some((byte) => byte !== 0), `${where}: the answer held real bytes`);
      assert.ok(
        new Uint8Array(entry.buffer).every((byte) => byte === 0),
        `${where}: the master key copy (the unwrap's answer) reads all zero`,
      );
    }
    const deriveAnswers = capture.captured.filter((entry) => entry.tag === "deriveBits");
    assert.ok(deriveAnswers.length >= 1, `${where}: the derivation answers were captured`);
    for (const entry of deriveAnswers) {
      assert.ok(
        new Uint8Array(entry.buffer).every((byte) => byte === 0),
        `${where}: the item wrap key (a derivation answer) reads all zero`,
      );
    }
    const digestAnswers = capture.captured.filter((entry) => entry.tag === "digest");
    const lastDigest = digestAnswers[digestAnswers.length - 1];
    assert.ok(lastDigest, `${where}: the digest answers were captured`);
    assert.ok(
      new Uint8Array(lastDigest.buffer).every((byte) => byte === 0),
      `${where}: the flow's full digest reads all zero`,
    );
    assert.ok(capture.prefixSlices.length >= 1, `${where}: the 16-byte digest prefix was captured`);
    for (const prefix of capture.prefixSlices) {
      assert.ok(prefix.every((byte) => byte === 0), `${where}: the digest copy reads all zero`);
    }
  }
});

/** U14: the key locks when the signed-in user is gone (item 12). */
test("notifyAccountKeyUserChanged locks an unlocked tab with no user, and does nothing with a user", async () => {
  lock();
  const api = fakeFetch([{ status: 200, body: fixture.record }]);
  configureSession(api);
  await refresh();
  await unlock(PASSPHRASE);
  const held = __accountKeySessionInternals();
  notifyAccountKeyUserChanged({ uid: "user-1" });
  assert.equal(getAccountKeyStatus(), "unlocked", "a user arriving changes nothing");
  assert.equal(api.calls.length, 1, "a user arriving sends nothing");
  notifyAccountKeyUserChanged(null);
  assert.equal(getAccountKeyStatus(), "locked", "no user: the key locks at once");
  assert.ok(held.masterKey.every((byte) => byte === 0), "the master key is zeroed");
  assert.ok(held.itemWrapKey.every((byte) => byte === 0), "the item wrap key is zeroed");
  assert.ok(held.passphraseDigest.every((byte) => byte === 0), "the digest is zeroed");
  assert.equal(api.calls.length, 1, "locking sends nothing");
  const after = __accountKeySessionInternals();
  assert.ok(after.recordSalt, "the record fields stay, so a later sign-in refreshes");
});

/** U15: a 5xx after a PUT never says "Nothing was changed" (item 13). */
test("a 5xx whose read-back confirms the write resolves as a 200 does", async () => {
  lock();
  const store = { value: null };
  const api = fakeFetch(
    [
      { status: 200, body: fixture.record },
      { applyToStore: true, storeUpdatedAt: "2026-12-16T05:00:00.000Z", status: 502, body: { detail: { code: "readback_failed" } } },
      { fromStore: true },
    ],
    { store },
  );
  configureSession(api);
  await refresh();
  await unlock(PASSPHRASE);
  await changePassphrase(PASSPHRASE, NEW_PASSPHRASE);
  assert.equal(getAccountKeyStatus(), "unlocked", "the flow resolves as after a 200");
  lock();
  await unlock(NEW_PASSPHRASE);
  assert.equal(getAccountKeyStatus(), "unlocked", "the new passphrase opens the tab");
  lock();
  await assert.rejects(
    unlock(PASSPHRASE),
    (error) => error instanceof CryptoError && error.code === "WRONG_PASSPHRASE",
    "the old passphrase does not",
  );

  // The same answer with a lock in flight: the flow resolves into a locked tab.
  lock();
  const store2 = { value: null };
  configureSessionWithPutLock(
    [
      { status: 200, body: fixture.record },
      { applyToStore: true, storeUpdatedAt: "2026-12-16T05:01:00.000Z", status: 502, body: { detail: { code: "readback_failed" } } },
      { fromStore: true },
    ],
    { store: store2 },
  );
  await refresh();
  await unlock(PASSPHRASE);
  await changePassphrase(PASSPHRASE, NEW_PASSPHRASE);
  assert.equal(getAccountKeyStatus(), "locked", "a lock in flight ends the flow locked");
  const internals = __accountKeySessionInternals();
  assert.equal(internals.masterKey, null);
  assert.equal(internals.itemWrapKey, null);
  assert.equal(internals.passphraseDigest, null);
});

test("a 5xx whose read-back shows another record or fails rejects with mayHaveLanded words", async () => {
  // (b) the read-back shows another device's record: the refresh that follows
  // adopts it, so the tab locks on it before the error surfaces.
  lock();
  const api = fakeFetch([
    { status: 200, body: fixture.record },
    { status: 503, body: { detail: { code: "backend" } } },
    { status: 200, body: other.record }, // the confirm GET
    { status: 200, body: other.record }, // the refresh
  ]);
  configureSession(api);
  await refresh();
  await unlock(PASSPHRASE);
  let caught;
  try {
    await changePassphrase(PASSPHRASE, NEW_PASSPHRASE);
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof AccountKeyError, "the call rejected");
  assert.equal(caught.code, "SERVER_REJECTED");
  assert.equal(caught.status, 503);
  assert.equal(caught.mayHaveLanded, true, "the words are the may-or-may-not sentence, never Nothing was changed");
  assert.equal(api.calls.length, 4, "one confirm GET and one refresh on the 5xx path");
  assert.equal(getAccountKeyStatus(), "locked", "the tab locks on the other device's record now");
  const internals = __accountKeySessionInternals();
  assert.equal(internals.recordUpdatedAt, other.record.updated_at, "the adopted record is the server's");

  // (b) the read-back itself fails: the refresh is still attempted before the
  // error surfaces; here it succeeds, and the tab locks on the server's record.
  lock();
  const api2 = fakeFetch([
    { status: 200, body: fixture.record },
    { status: 503, body: { detail: { code: "backend" } } },
    { transportError: true }, // the confirm GET fails
    { status: 200, body: other.record }, // the refresh
  ]);
  configureSession(api2);
  await refresh();
  await unlock(PASSPHRASE);
  let caught2;
  try {
    await changePassphrase(PASSPHRASE, NEW_PASSPHRASE);
  } catch (error) {
    caught2 = error;
  }
  assert.ok(caught2 instanceof AccountKeyError && caught2.code === "SERVER_REJECTED");
  assert.equal(caught2.status, 503);
  assert.equal(caught2.mayHaveLanded, true);
  assert.equal(api2.calls.length, 4);
  assert.equal(getAccountKeyStatus(), "locked", "the refresh before the error locked the tab");

  // (c) a 400 keeps today's words: no mayHaveLanded flag, no confirm GET.
  lock();
  const api3 = fakeFetch([
    { status: 200, body: fixture.record },
    { status: 400, body: { detail: { code: "bad_record" } } },
  ]);
  configureSession(api3);
  await refresh();
  await unlock(PASSPHRASE);
  let caught3;
  try {
    await changePassphrase(PASSPHRASE, NEW_PASSPHRASE);
  } catch (error) {
    caught3 = error;
  }
  assert.ok(caught3 instanceof AccountKeyError && caught3.code === "SERVER_REJECTED");
  assert.equal(caught3.status, 400);
  assert.equal(caught3.mayHaveLanded, undefined, "a 4xx keeps the Nothing-was-changed words");
  assert.equal(api3.calls.length, 2, "a 4xx gets no confirm GET");

  // (d) setup in case (a) returns its code once.
  lock();
  const store = { value: null };
  const api4 = fakeFetch(
    [
      { status: 404, body: { detail: { code: "account_key_missing" } } },
      { applyToStore: true, storeUpdatedAt: "2026-12-16T05:05:00.000Z", status: 502, body: { detail: { code: "readback_failed" } } },
      { fromStore: true },
    ],
    { store },
  );
  configureSession(api4);
  const code = await setup(PASSPHRASE, streamRng(RNG_HEX));
  assert.match(code, /^[0-9A-Z]{4}(-[0-9A-Z]{4}){5}$/, "setup returns its code once");
  assert.equal(getAccountKeyStatus(), "unlocked");
});

// --- T6: unwrapItemDataKey, the dashboard Copy link's helper (PR 5, B3) ---

test("a locked tab gives INVALID_STATE before any call", async () => {
  const sealed = await sweepFixture();
  lock();
  const api = fakeFetch([]);
  configureSession(api);
  await assert.rejects(
    unwrapItemDataKey(sealed.container, sealed.dekWrapped),
    (error) => error instanceof AccountKeyError && error.code === "INVALID_STATE",
  );
  assert.equal(api.calls.length, 0, "no request before any call");
});

test("the key it returns opens the container it was wrapped for and no other", async () => {
  const sealed = await sweepFixture();
  lock();
  const api = fakeFetch([{ status: 200, body: fixture.record }]);
  configureSession(api);
  await refresh(); // hold the record this tab's earlier unlock used
  await unlock(PASSPHRASE);
  const other = await sealItem(new TextEncoder().encode("another page"), {
    v: 1,
    name: "other.md",
    mime: "text/plain",
    kind: "text",
  });
  let key = null;
  try {
    key = await unwrapItemDataKey(sealed.container, sealed.dekWrapped);
    const opened = await decryptItem(sealed.container, key);
    assert.deepEqual(opened.meta, SWEEP_META);
    await assert.rejects(decryptItem(other.container, key), (error) => error instanceof CryptoError);
  } finally {
    if (key) wipe(key);
  }
});

test("a lock during the unwrap gives INVALID_STATE and the key array reads all zero", async () => {
  const sealed = await sweepFixture();
  lock();
  configureSession(fakeFetch([{ status: 200, body: fixture.record }]));
  await refresh(); // hold the record this tab's earlier unlock used
  await unlock(PASSPHRASE);
  const capture = captureUnwrapAnswerBytes();
  const hook = lockOnMethod("importKey", 1);
  let error;
  try {
    await unwrapItemDataKey(sealed.container, sealed.dekWrapped);
  } catch (caught) {
    error = caught;
  } finally {
    hook.restore();
    capture.restore();
  }
  assert.ok(hook.fired(), "the hook fired inside the unwrap");
  assert.ok(error, "unwrapItemDataKey did not resolve");
  assert.equal(error.code, "INVALID_STATE");
  assert.ok(capture.atCapture() && capture.atCapture().some((byte) => byte !== 0), "the unwrap's answer held the data key");
  assert.ok(capture.now().every((byte) => byte === 0), "the data key reads all zero after the throw");
  assert.equal(getAccountKeyStatus(), "locked");
});

test("a page hide during the unwrap gives INVALID_STATE and the key array reads all zero", async () => {
  const sealed = await sweepFixture();
  lock();
  configureSession(fakeFetch([{ status: 200, body: fixture.record }]));
  await refresh(); // hold the record this tab's earlier unlock used
  await unlock(PASSPHRASE);
  const capture = captureUnwrapAnswerBytes();
  const subtle = globalThis.crypto.subtle;
  const original = subtle.importKey;
  subtle.importKey = function (...args) {
    notifyAccountKeyPageHidden();
    return original.apply(this, args);
  };
  let error;
  try {
    await unwrapItemDataKey(sealed.container, sealed.dekWrapped);
  } catch (caught) {
    error = caught;
  } finally {
    subtle.importKey = original;
    capture.restore();
  }
  assert.ok(error, "unwrapItemDataKey did not resolve");
  assert.equal(error.code, "INVALID_STATE");
  assert.ok(capture.atCapture() && capture.atCapture().some((byte) => byte !== 0), "the unwrap's answer held the data key");
  assert.ok(capture.now().every((byte) => byte === 0), "the data key reads all zero after the throw");
});

// --- PR 4a-3: the user leaving, or changing, stops every flow ---

/** Fires notifyAccountKeyUserChanged(who) once, at the k-th SubtleCrypto call of the flow. */
function userChangeOnCryptoCall(number, who) {
  const subtle = globalThis.crypto.subtle;
  const names = ["digest", "importKey", "deriveBits", "encrypt", "decrypt"];
  const originals = new Map(names.map((name) => [name, subtle[name]]));
  const state = { fired: false, method: null };
  let seen = 0;
  for (const name of names) {
    subtle[name] = function (...args) {
      seen += 1;
      if (seen === number && !state.fired) {
        state.fired = true;
        state.method = name;
        notifyAccountKeyUserChanged(who);
      }
      return originals.get(name).apply(this, args);
    };
  }
  return {
    state,
    restore: () => {
      for (const [name, original] of originals) subtle[name] = original;
    },
  };
}

/**
 * Configures the session so notifyAccountKeyUserChanged(who) fires at the PUT's
 * entry, after its answer landed, or inside the confirm GET that follows a PUT.
 */
function configureSessionWithUserChange(responses, when, who, options = {}) {
  const api = fakeFetch(responses, options);
  const base = api.fetch;
  let putSeen = false;
  api.fetch = async (path, init) => {
    const method = init?.method ?? "GET";
    if (method === "PUT") {
      putSeen = true;
      if (when === "entry") notifyAccountKeyUserChanged(who);
      const res = await base(path, init);
      if (when === "landed") notifyAccountKeyUserChanged(who);
      return res;
    }
    if (when === "confirm" && putSeen) notifyAccountKeyUserChanged(who);
    return base(path, init);
  };
  configureSession(api);
  return api;
}

/** The locked-start flows of the sweep, in the shape the page-hidden sweep uses. */
const USER_GONE_LOCKED_FLOWS = [
  {
    name: "setup (from none)",
    arm: async () => {
      lock();
      notifyAccountKeyUserChanged(null);
      const api = fakeFetch([
        { status: 404, body: { detail: { code: "account_key_missing" } } },
        { status: 201, echoUpdatedAt: "2026-12-16T06:10:00.000Z" },
      ]);
      configureSession(api);
      return api;
    },
    run: () => setup(PASSPHRASE, streamRng(RNG_HEX)),
    statusWhile: "none",
  },
  {
    name: "unlock (from locked)",
    arm: async () => {
      lock();
      notifyAccountKeyUserChanged(null);
      const api = fakeFetch([{ status: 200, body: fixture.record }]);
      configureSession(api);
      await refresh();
      return api;
    },
    run: () => unlock(PASSPHRASE),
    statusWhile: "locked",
  },
  {
    name: "recover (from locked)",
    arm: async () => {
      lock();
      notifyAccountKeyUserChanged(null);
      const api = fakeFetch([
        { status: 200, body: fixture.record },
        { status: 200, echoUpdatedAt: "2026-12-16T06:15:00.000Z" },
      ]);
      configureSession(api);
      await refresh();
      return api;
    },
    run: () => recover(fixture.material.recoveryCode, RECOVERY_PASS),
    statusWhile: "locked",
  },
];

/** The flows that run from an unlocked tab, armed with a uid already remembered. */
const USER_CHANGE_UNLOCKED_FLOWS = [
  {
    name: "changePassphrase",
    arm: async (who) => {
      lock();
      const api = fakeFetch([
        { status: 200, body: fixture.record },
        { status: 200, echoUpdatedAt: "2026-12-16T06:16:00.000Z" },
      ]);
      configureSession(api);
      await refresh();
      notifyAccountKeyUserChanged(who);
      await unlock(PASSPHRASE);
      return api;
    },
    run: () => changePassphrase(PASSPHRASE, NEW_PASSPHRASE),
  },
  {
    name: "newRecoveryCode",
    arm: async (who) => {
      lock();
      const api = fakeFetch([
        { status: 200, body: fixture.record },
        { status: 200, echoUpdatedAt: "2026-12-16T06:17:00.000Z" },
      ]);
      configureSession(api);
      await refresh();
      notifyAccountKeyUserChanged(who);
      await unlock(PASSPHRASE);
      return api;
    },
    run: () => newRecoveryCode(),
  },
  {
    name: "sealItem",
    arm: async (who) => {
      lock();
      const api = fakeFetch([{ status: 200, body: fixture.record }]);
      configureSession(api);
      await refresh();
      notifyAccountKeyUserChanged(who);
      await unlock(PASSPHRASE);
      return api;
    },
    run: () => sealItem(SWEEP_PLAIN, SWEEP_META),
  },
  {
    name: "openItem",
    arm: async (who) => {
      lock();
      const api = fakeFetch([{ status: 200, body: fixture.record }]);
      configureSession(api);
      await refresh();
      notifyAccountKeyUserChanged(who);
      await unlock(PASSPHRASE);
      return api;
    },
    run: async () => {
      const sealed = await sweepFixture();
      return openItem(sealed.container, sealed.dekWrapped);
    },
  },
];

test("sweep: the user leaving at each crypto await of unlock, setup and recover (from locked) stops the flow", async () => {
  for (const flow of USER_GONE_LOCKED_FLOWS) {
    for (let k = 1; k <= 30; k += 1) {
      const api = await flow.arm();
      const hook = userChangeOnCryptoCall(k, null);
      let error;
      try {
        await flow.run();
      } catch (caught) {
        error = caught;
      } finally {
        hook.restore();
      }
      if (!hook.state.fired) break; // past the flow's crypto calls: this flow is done
      const where = `${flow.name} user gone at crypto call ${k} (${hook.state.method})`;
      assert.ok(error, `${where}: the flow did not resolve`);
      assert.equal(error.code, "INVALID_STATE", `${where}: the flow answers INVALID_STATE`);
      assert.equal(
        api.calls.filter((call) => call.method === "PUT").length,
        0,
        `${where}: nothing was sent`,
      );
      assert.equal(getAccountKeyStatus(), flow.statusWhile, `${where}: the status is as it was`);
      const internals = __accountKeySessionInternals();
      assert.equal(internals.masterKey, null, `${where}: no master key in memory`);
      assert.equal(internals.itemWrapKey, null, `${where}: no item wrap key in memory`);
      assert.equal(internals.passphraseDigest, null, `${where}: no digest in memory`);
    }
  }
});

test("the user leaving while the PUT is in flight: a landed PUT ends locked with the record adopted, a lost PUT answers NETWORK", async () => {
  const PUT_FLOWS = [
    {
      name: "setup (from none)",
      arm: async (when) => {
        lock();
        notifyAccountKeyUserChanged(null);
        return configureSessionWithUserChange(
          [
            { status: 404, body: { detail: { code: "account_key_missing" } } },
            { status: 201, echoUpdatedAt: "2026-12-16T06:20:00.000Z" },
          ],
          when,
          null,
        );
      },
      run: () => setup(PASSPHRASE, streamRng(RNG_HEX)),
      adoptedUpdatedAt: "2026-12-16T06:20:00.000Z",
      lostStatus: "none",
      confirmStoreUpdatedAt: "2026-12-16T06:21:00.000Z",
      confirmResponses: [
        { status: 404, body: { detail: { code: "account_key_missing" } } },
        { applyToStore: true, storeUpdatedAt: "2026-12-16T06:21:00.000Z", transportError: true },
        { fromStore: true },
      ],
      lostResponses: [
        { status: 404, body: { detail: { code: "account_key_missing" } } },
        { transportError: true },
        { status: 404, body: { detail: { code: "account_key_missing" } } },
      ],
    },
    {
      name: "recover (from unlocked)",
      arm: async (when) => {
        lock();
        notifyAccountKeyUserChanged(null);
        const api = configureSessionWithUserChange(
          [
            { status: 200, body: fixture.record },
            { status: 200, echoUpdatedAt: "2026-12-16T06:25:00.000Z" },
          ],
          when,
          null,
        );
        await refresh();
        await unlock(PASSPHRASE);
        return api;
      },
      run: () => recover(fixture.material.recoveryCode, RECOVERY_PASS),
      adoptedUpdatedAt: "2026-12-16T06:25:00.000Z",
      lostStatus: "locked",
      confirmStoreUpdatedAt: "2026-12-16T06:27:00.000Z",
      confirmResponses: [
        { status: 200, body: fixture.record },
        { applyToStore: true, storeUpdatedAt: "2026-12-16T06:27:00.000Z", transportError: true },
        { fromStore: true },
      ],
      lostResponses: [
        { status: 200, body: fixture.record },
        { transportError: true },
        { status: 200, body: fixture.record },
      ],
    },
    {
      name: "changePassphrase",
      arm: async (when) => {
        lock();
        notifyAccountKeyUserChanged(null);
        const api = configureSessionWithUserChange(
          [
            { status: 200, body: fixture.record },
            { status: 200, echoUpdatedAt: "2026-12-16T06:26:00.000Z" },
          ],
          when,
          null,
        );
        await refresh();
        await unlock(PASSPHRASE);
        return api;
      },
      run: () => changePassphrase(PASSPHRASE, NEW_PASSPHRASE),
      adoptedUpdatedAt: "2026-12-16T06:26:00.000Z",
      lostStatus: "locked",
      confirmStoreUpdatedAt: "2026-12-16T06:27:00.000Z",
      confirmResponses: [
        { status: 200, body: fixture.record },
        { applyToStore: true, storeUpdatedAt: "2026-12-16T06:27:00.000Z", transportError: true },
        { fromStore: true },
      ],
      lostResponses: [
        { status: 200, body: fixture.record },
        { transportError: true },
        { status: 200, body: fixture.record },
      ],
    },
  ];
  for (const flow of PUT_FLOWS) {
    // entry and landed: the PUT's answer lands; the flow resolves locked with
    // the record adopted.
    for (const when of ["entry", "landed"]) {
      lock();
      const api = await flow.arm(when);
      const result = await flow.run();
      const where = `${flow.name} user gone at the PUT's ${when}`;
      assert.equal(getAccountKeyStatus(), "locked", `${where}: the tab ends locked`);
      const internals = __accountKeySessionInternals();
      assert.equal(internals.recordUpdatedAt, flow.adoptedUpdatedAt, `${where}: the record is adopted`);
      assert.equal(internals.masterKey, null, `${where}: no master key in memory`);
      assert.equal(internals.itemWrapKey, null, `${where}: no item wrap key in memory`);
      assert.equal(internals.passphraseDigest, null, `${where}: no digest in memory`);
      assert.equal(
        api.calls.filter((call) => call.method === "PUT").length,
        1,
        `${where}: exactly the flow's PUT was sent`,
      );
      if (flow.name.startsWith("setup")) {
        assert.match(result, /^[0-9A-Z]{4}(-[0-9A-Z]{4}){5}$/, `${where}: setup returns its code once`);
      }
    }
    // confirm: the answer was lost but the write landed; the user leaves inside
    // the confirm GET, which shows the landed record — the flow still resolves
    // locked with the record adopted.
    lock();
    const confirmStore = { value: null };
    configureSessionWithUserChange(flow.confirmResponses, "confirm", null, {
      store: confirmStore,
    });
    if (!flow.name.startsWith("setup")) {
      await refresh();
      await unlock(PASSPHRASE);
    }
    const result = await flow.run();
    const where = `${flow.name} user gone inside the confirm GET`;
    assert.equal(getAccountKeyStatus(), "locked", `${where}: the tab ends locked`);
    const internals = __accountKeySessionInternals();
    assert.equal(
      internals.recordUpdatedAt,
      flow.confirmStoreUpdatedAt,
      `${where}: the landed record is adopted`,
    );
    assert.equal(internals.masterKey, null, `${where}: no master key in memory`);
    assert.equal(internals.itemWrapKey, null, `${where}: no item wrap key in memory`);
    assert.equal(internals.passphraseDigest, null, `${where}: no digest in memory`);
    if (flow.name.startsWith("setup")) {
      assert.match(result, /^[0-9A-Z]{4}(-[0-9A-Z]{4}){5}$/, `${where}: setup returns its code once`);
    }
    // A PUT that did not land answers NETWORK, with the tab locked and no keys.
    lock();
    notifyAccountKeyUserChanged(null);
    configureSessionWithUserChange(flow.lostResponses, "entry", null);
    if (!flow.name.startsWith("setup")) {
      await refresh();
      await unlock(PASSPHRASE);
    }
    await assert.rejects(
      flow.run(),
      (error) => error instanceof AccountKeyError && error.code === "NETWORK",
      `${flow.name}: a PUT that did not land answers NETWORK`,
    );
    assert.equal(getAccountKeyStatus(), flow.lostStatus, `${flow.name}: the status after the lost PUT`);
    const lostInternals = __accountKeySessionInternals();
    assert.equal(lostInternals.masterKey, null, `${flow.name}: no master key in memory`);
    assert.equal(lostInternals.itemWrapKey, null, `${flow.name}: no item wrap key in memory`);
    assert.equal(lostInternals.passphraseDigest, null, `${flow.name}: no digest in memory`);
  }
});

test("sweep: a second, different user at each crypto await of every flow stops it", async () => {
  const flows = [...USER_GONE_LOCKED_FLOWS.map((flow) => ({ ...flow, arm2: flow.arm })), ...USER_CHANGE_UNLOCKED_FLOWS];
  for (const flow of flows) {
    for (let k = 1; k <= 30; k += 1) {
      // USER_GONE_LOCKED_FLOWS arms tell no uid; tell user-1 here so the hook's
      // user-2 is a change with no sign-out in between.
      let api;
      if (flow.arm2) {
        api = await flow.arm2();
        notifyAccountKeyUserChanged({ uid: "user-1" });
      } else {
        api = await flow.arm({ uid: "user-1" });
      }
      const hook = userChangeOnCryptoCall(k, { uid: "user-2" });
      let error;
      try {
        await flow.run();
      } catch (caught) {
        error = caught;
      } finally {
        hook.restore();
      }
      if (!hook.state.fired) break;
      const where = `${flow.name} second user at crypto call ${k} (${hook.state.method})`;
      assert.ok(error, `${where}: the flow did not resolve`);
      assert.equal(error.code, "INVALID_STATE", `${where}: the flow answers INVALID_STATE`);
      assert.equal(
        api.calls.filter((call) => call.method === "PUT").length,
        0,
        `${where}: nothing was sent`,
      );
      const internals = __accountKeySessionInternals();
      assert.equal(internals.masterKey, null, `${where}: no master key in memory`);
      assert.equal(internals.itemWrapKey, null, `${where}: no item wrap key in memory`);
      assert.equal(internals.passphraseDigest, null, `${where}: no digest in memory`);
      notifyAccountKeyUserChanged(null);
      // The next arm tells user-1 again; make that a same-uid arrival, not a
      // second user. Under the round-1 rule a different uid clears the record
      // and re-reads, so arrive as user-1 here (one reset against the exhausted
      // queue), and the arm's own notify then changes nothing.
      notifyAccountKeyUserChanged({ uid: "user-1" });
      await settle();
    }
  }
});

test("the same uid again changes nothing and sends nothing; the first call of a tab only remembers", async () => {
  lock();
  const holder = { value: fixture.record };
  const api = recordHolderFetch({ holder });
  configureSession(api);
  // Whatever uid a previous test left remembered, this scenario starts at
  // user-1: the arrival may reset once, and from here the same uid twice
  // changes nothing and sends nothing.
  notifyAccountKeyUserChanged({ uid: "user-1" });
  await settle();
  api.calls.length = 0;
  await refresh();
  await unlock(PASSPHRASE);
  const held = __accountKeySessionInternals();
  // The same uid again: nothing changes, nothing is sent.
  notifyAccountKeyUserChanged({ uid: "user-1" });
  assert.equal(getAccountKeyStatus(), "unlocked", "the same uid changes nothing");
  assert.equal(api.calls.length, 1, "the same uid sends nothing");
  notifyAccountKeyUserChanged({ uid: "user-1" });
  assert.equal(getAccountKeyStatus(), "unlocked", "the same uid again changes nothing");
  assert.equal(api.calls.length, 1, "the same uid again sends nothing");
  const still = __accountKeySessionInternals();
  assert.ok(still.masterKey, "the keys are still held");
  assert.ok(still.masterKey.every((byte, i) => byte === held.masterKey[i]), "the key bytes are untouched");
  notifyAccountKeyUserChanged(null); // leave the module with no uid remembered
});

// --- PR 4a-3: a refresh during a landed write ---

/** Runs the provider's refresh() while the PUT is in flight, before its answer returns. */
function configureSessionWithPutRefresh(responses, options = {}) {
  const api = fakeFetch(responses, options);
  const base = api.fetch;
  api.fetch = async (path, init) => {
    if (init?.method === "PUT") {
      await refresh(); // adopts another device's record mid-write
    }
    return base(path, init);
  };
  configureSession(api);
  return api;
}

function assertHoldsOtherRecord(where) {
  assert.equal(getAccountKeyStatus(), "locked", `${where}: the tab is locked`);
  const internals = __accountKeySessionInternals();
  assert.equal(b64urlEncode(internals.recordSalt), other.record.salt, `${where}: the salt is the other record's`);
  assert.equal(
    b64urlEncode(internals.recordMkWrappedPass),
    other.record.mk_wrapped_pass,
    `${where}: the passphrase wrap is the other record's`,
  );
  assert.equal(
    b64urlEncode(internals.recordMkWrappedRecovery),
    other.record.mk_wrapped_recovery,
    `${where}: the recovery wrap is the other record's`,
  );
  assert.equal(internals.recordIterations, other.record.kdf.iterations, `${where}: the work factor is the other record's`);
  assert.equal(internals.recordUpdatedAt, other.record.updated_at, `${where}: updated_at is the other record's`);
  assert.equal(internals.masterKey, null, `${where}: no master key in memory`);
  assert.equal(internals.itemWrapKey, null, `${where}: no item wrap key in memory`);
  assert.equal(internals.passphraseDigest, null, `${where}: no digest in memory`);
}

test("a refresh during the PUT adopts another device's record: the flow ends locked on it", async () => {
  // setup (from none)
  lock();
  configureSessionWithPutRefresh([
    { status: 404, body: { detail: { code: "account_key_missing" } } },
    { status: 200, body: other.record },
    { status: 201, echoUpdatedAt: "2026-12-16T06:30:00.000Z" },
  ]);
  const code = await setup(PASSPHRASE, streamRng(RNG_HEX));
  assert.match(code, /^[0-9A-Z]{4}(-[0-9A-Z]{4}){5}$/, "setup returns its code once");
  assertHoldsOtherRecord("setup");

  // recover (from locked)
  lock();
  configureSessionWithPutRefresh([
    { status: 200, body: fixture.record },
    { status: 200, body: other.record },
    { status: 200, echoUpdatedAt: "2026-12-16T06:35:00.000Z" },
  ]);
  await refresh();
  await recover(fixture.material.recoveryCode, RECOVERY_PASS);
  assertHoldsOtherRecord("recover (from locked)");

  // recover (from unlocked)
  lock();
  configureSessionWithPutRefresh([
    { status: 200, body: fixture.record },
    { status: 200, body: other.record },
    { status: 200, echoUpdatedAt: "2026-12-16T06:36:00.000Z" },
  ]);
  await refresh();
  await unlock(PASSPHRASE);
  await recover(fixture.material.recoveryCode, RECOVERY_PASS);
  assertHoldsOtherRecord("recover (from unlocked)");

  // changePassphrase (from unlocked)
  lock();
  configureSessionWithPutRefresh([
    { status: 200, body: fixture.record },
    { status: 200, body: other.record },
    { status: 200, echoUpdatedAt: "2026-12-16T06:40:00.000Z" },
  ]);
  await refresh();
  await unlock(PASSPHRASE);
  await changePassphrase(PASSPHRASE, NEW_PASSPHRASE);
  assertHoldsOtherRecord("changePassphrase");
});

// --- PR 4a-3: a 2xx whose body is not a record ---

test("a 2xx whose body is not a record is a lost answer: the confirm GET decides", async () => {
  const badBody = (() => {
    const copy = { ...fixture.record };
    delete copy.mk_wrapped_recovery;
    return copy;
  })();

  // (a) the read-back shows what was sent: the flow finishes as a success.
  lock();
  const store = { value: null };
  const api = fakeFetch(
    [
      { status: 200, body: fixture.record },
      { applyToStore: true, storeUpdatedAt: "2026-12-16T06:45:00.000Z", status: 200, body: badBody },
      { fromStore: true },
    ],
    { store },
  );
  configureSession(api);
  await refresh();
  await unlock(PASSPHRASE);
  await changePassphrase(PASSPHRASE, NEW_PASSPHRASE);
  assert.equal(getAccountKeyStatus(), "unlocked", "the confirmed write resolves as a success");
  lock();
  await unlock(NEW_PASSPHRASE);
  assert.equal(getAccountKeyStatus(), "unlocked", "the new passphrase opens the tab");

  // (b) the read-back is lost: SERVER_REJECTED with mayHaveLanded, the 2xx status.
  lock();
  const api2 = fakeFetch([
    { status: 200, body: fixture.record },
    { status: 200, body: badBody },
    { transportError: true },
  ]);
  configureSession(api2);
  await refresh();
  await unlock(PASSPHRASE);
  let caught;
  try {
    await changePassphrase(PASSPHRASE, NEW_PASSPHRASE);
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof AccountKeyError && caught.code === "SERVER_REJECTED", "the call rejected");
  assert.equal(caught.status, 200, "the answer's status");
  assert.equal(caught.mayHaveLanded, true, "the words are the may-or-may-not sentence");
  assert.equal(api2.calls.length, 4, "one confirm GET, then the refresh the unconfirmed 2xx runs");
  assert.equal(getAccountKeyStatus(), "unlocked", "the failed refresh leaves the tab on its own record");

  // (c) a body that is not JSON at all: the same.
  lock();
  const api3 = fakeFetch([
    { status: 200, body: fixture.record },
    { status: 200, rawBody: "<html>bad gateway</html>" },
    { transportError: true },
  ]);
  configureSession(api3);
  await refresh();
  await unlock(PASSPHRASE);
  let caught3;
  try {
    await changePassphrase(PASSPHRASE, NEW_PASSPHRASE);
  } catch (error) {
    caught3 = error;
  }
  assert.ok(caught3 instanceof AccountKeyError && caught3.code === "SERVER_REJECTED");
  assert.equal(caught3.status, 200);
  assert.equal(caught3.mayHaveLanded, true);
  assert.equal(api3.calls.length, 4);

  // (d) the same lost read-back on setup: the code is not returned, nothing adopted.
  lock();
  const api4 = fakeFetch([
    { status: 404, body: { detail: { code: "account_key_missing" } } },
    { status: 200, body: badBody },
    { transportError: true },
  ]);
  configureSession(api4);
  let caught4;
  try {
    await setup(PASSPHRASE, streamRng(RNG_HEX));
  } catch (error) {
    caught4 = error;
  }
  assert.ok(caught4 instanceof AccountKeyError && caught4.code === "SERVER_REJECTED");
  assert.equal(caught4.status, 200);
  assert.equal(caught4.mayHaveLanded, true);
  assert.equal(getAccountKeyStatus(), "none", "nothing was adopted");
});

// --- PR 4a-3: the tab's record is brought up to date before the error shows ---

test("answer and confirm GET both lost: the refresh shows the landed record and the tab locks on it", async () => {
  lock();
  const store = { value: null };
  const api = fakeFetch(
    [
      { status: 200, body: fixture.record },
      { applyToStore: true, storeUpdatedAt: "2026-12-16T06:50:00.000Z", transportError: true },
      { transportError: true },
      { fromStore: true },
    ],
    { store },
  );
  configureSession(api);
  await refresh();
  await unlock(PASSPHRASE);
  await assert.rejects(
    changePassphrase(PASSPHRASE, NEW_PASSPHRASE),
    (error) => error instanceof AccountKeyError && error.code === "NETWORK",
    "the original error is what surfaces",
  );
  assert.equal(getAccountKeyStatus(), "locked", "the tab locks on its own landed record");
  const internals = __accountKeySessionInternals();
  assert.equal(internals.recordUpdatedAt, "2026-12-16T06:50:00.000Z", "the tab holds the new fields");
  lock();
  await unlock(NEW_PASSPHRASE);
  assert.equal(getAccountKeyStatus(), "unlocked", "the new passphrase unlocks it");
});

test("a 502 after a landed write with another device's record stored locks the tab on that record", async () => {
  lock();
  const api = fakeFetch([
    { status: 200, body: fixture.record },
    { status: 502, body: { detail: { code: "readback_failed" } } },
    { status: 200, body: other.record },
    { status: 200, body: other.record },
  ]);
  configureSession(api);
  await refresh();
  await unlock(PASSPHRASE);
  await assert.rejects(
    changePassphrase(PASSPHRASE, NEW_PASSPHRASE),
    (error) =>
      error instanceof AccountKeyError && error.code === "SERVER_REJECTED" && error.mayHaveLanded === true,
  );
  assert.equal(getAccountKeyStatus(), "locked", "the tab locks on that record now");
  const internals = __accountKeySessionInternals();
  assert.equal(internals.recordUpdatedAt, other.record.updated_at, "the tab holds the server's record");
});

// --- PR 4a-3: the four guards that had no test ---

test("the four guards hold: the refused setup wipes, the lock-during-PUT branches wipe, recover keeps its policy floor", async () => {
  // (a) setup's catch wipes the master key draw, the item wrap key and the digest
  // when the PUT is refused.
  lock();
  const draws = [];
  const baseRng = streamRng(RNG_HEX);
  const recordingRng = (n) => {
    const out = baseRng(n);
    draws.push(out);
    return out;
  };
  const api = fakeFetch([
    { status: 404, body: { detail: { code: "account_key_missing" } } },
    { status: 401, body: { detail: { code: "unauthorized" } } },
  ]);
  configureSession(api);
  const captureA = captureFlowBuffers();
  let caught;
  try {
    await setup(PASSPHRASE, recordingRng);
  } catch (error) {
    caught = error;
  } finally {
    captureA.restore();
  }
  assert.ok(caught instanceof AccountKeyError && caught.code === "SERVER_REJECTED", "(a) the PUT was refused");
  // The draws are salt (16), recovery secret (15), master key (32), then the two
  // wrap IVs (12 each).
  assert.equal(draws.length, 5, "(a) salt, recovery secret, master key and two IVs were drawn");
  const masterKeyDraw = draws.find((bytes) => bytes.length === 32);
  assert.ok(masterKeyDraw, "(a) the 32-byte master key draw is among the draws");
  assert.ok(masterKeyDraw.every((byte) => byte === 0), "(a) the master key draw reads all zero");
  for (const entry of captureA.captured.filter((e) => e.tag === "deriveBits")) {
    assert.ok(
      new Uint8Array(entry.buffer).every((byte) => byte === 0),
      "(a) a derived key (the item wrap key) reads all zero after the refusal",
    );
  }
  const digestAnswersA = captureA.captured.filter((e) => e.tag === "digest");
  assert.ok(digestAnswersA.length >= 1, "(a) the digest answers were captured");
  assert.ok(
    new Uint8Array(digestAnswersA.at(-1).buffer).every((byte) => byte === 0),
    "(a) the digest reads all zero after the refusal",
  );

  // (b) the after-PUT branch of recover wipes what it drew when the tab locked
  // during the PUT.
  lock();
  const captureB = captureFlowBuffers();
  try {
    configureSessionWithPutLock([
      { status: 200, body: fixture.record },
      { status: 200, echoUpdatedAt: "2026-12-16T06:55:00.000Z" },
    ]);
    await refresh();
    await unlock(PASSPHRASE);
    await recover(fixture.material.recoveryCode, RECOVERY_PASS);
    assert.equal(getAccountKeyStatus(), "locked", "(b) the tab ends locked");
    const internalsB = __accountKeySessionInternals();
    assert.equal(internalsB.masterKey, null, "(b) no master key stored");
    for (const entry of captureB.captured.filter((e) => e.tag === "decrypt")) {
      assert.ok(entry.atCapture.some((byte) => byte !== 0), "(b) the unwrap answer held real bytes");
      assert.ok(
        new Uint8Array(entry.buffer).every((byte) => byte === 0),
        "(b) the recovered master key (the unwrap's answer) reads all zero",
      );
    }
    const digestAnswersB = captureB.captured.filter((e) => e.tag === "digest");
    assert.ok(digestAnswersB.length >= 1, "(b) the digest answers were captured");
    assert.ok(
      new Uint8Array(digestAnswersB.at(-1).buffer).every((byte) => byte === 0),
      "(b) the new digest reads all zero",
    );
  } finally {
    captureB.restore();
  }

  // (c) the after-PUT branch of changePassphrase wipes the digest when the tab
  // locked during the PUT.
  lock();
  const captureC = captureFlowBuffers();
  try {
    configureSessionWithPutLock([
      { status: 200, body: fixture.record },
      { status: 200, echoUpdatedAt: "2026-12-16T06:56:00.000Z" },
    ]);
    await refresh();
    await unlock(PASSPHRASE);
    await changePassphrase(PASSPHRASE, NEW_PASSPHRASE);
    assert.equal(getAccountKeyStatus(), "locked", "(c) the tab ends locked");
    const internalsC = __accountKeySessionInternals();
    assert.equal(internalsC.passphraseDigest, null, "(c) no digest stored");
    // The digest the flow would store is the 16-byte prefix slice of the full
    // digest answer — the copy the after-PUT branch wipes. The unlock's own
    // prefix (wiped by the lock during the PUT) is captured too.
    const prefixSlicesC = captureC.prefixSlices;
    assert.ok(prefixSlicesC.length >= 2, "(c) the 16-byte digest copies were captured");
    for (const prefix of prefixSlicesC) {
      assert.ok(prefix.every((byte) => byte === 0), "(c) a digest copy reads all zero");
    }
  } finally {
    captureC.restore();
  }

  // (d) recover with a new passphrase below the minimum answers POLICY
  // (too_short) and sends nothing.
  lock();
  const apiD = fakeFetch([
    { status: 200, body: fixture.record },
    { status: 200, echoUpdatedAt: "2026-12-16T06:57:00.000Z" },
  ]);
  configureSession(apiD);
  await refresh();
  await assert.rejects(
    recover(fixture.material.recoveryCode, "short"),
    (error) =>
      error instanceof AccountKeyError && error.code === "POLICY" && error.policy?.reason === "too_short",
    "(d) recover answers POLICY with too_short",
  );
  assert.equal(apiD.calls.filter((call) => call.method === "PUT").length, 0, "(d) nothing was sent");
});

// (S5) The class the security gate failed PR 4d on: a retried request keeps the
// account that signed it. The session's fetch here is exactly what authFetch is
// on the site: one fetchAsSignedInAccount reading the signed-in account of the
// tab. The account switches from u1 to u2 while the flow's first PUT is on the
// wire; the fake network stores a create only for the account whose valid token
// the request carries, and u1's first token is stale (401, nothing stored).
test("(S5) a 401 on setup's PUT is not retried as a second account: one PUT, as the first; nothing adopted, no key, no code, no row", async () => {
  for (const deliverCallback of [false, true]) {
    const label = deliverCallback
      ? "(b) with the user-change callback delivered inside the call"
      : "(a) with no callback";
    const holder = { current: { uid: "u1", getIdToken: async () => "t1" } };
    const store = { rows: {} };
    const calls = [];
    const staleServer = async (path, init) => {
      const headers = new Headers(init?.headers);
      calls.push({ path, method: init?.method ?? "GET", authz: headers.get("Authorization") });
      if ((init?.method ?? "GET") !== "PUT") {
        return new Response(JSON.stringify({ detail: { code: "account_key_missing" } }), {
          status: 404,
          headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
        });
      }
      // The account switches while the first PUT is on the wire.
      holder.current = { uid: "u2", getIdToken: async () => "t2" };
      if (deliverCallback) notifyAccountKeyUserChanged({ uid: "u2" });
      if (headers.get("Authorization") === "Bearer t1") {
        // u1's token is stale: the auth layer refuses, nothing is stored.
        return new Response(JSON.stringify({ detail: { code: "unauthorized" } }), {
          status: 401,
          headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
        });
      }
      // Another account's valid token: the create lands for that account.
      const stored = JSON.parse(init.body);
      delete stored.prev_updated_at;
      store.rows[headers.get("Authorization")] = stored;
      return new Response(JSON.stringify({ ...stored, updated_at: "2026-12-16T07:00:00.000Z" }), {
        status: 201,
        headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
      });
    };
    notifyAccountKeyUserChanged({ uid: "u1" });
    lock();
    configureAccountKeySession({
      fetch: (path, init) =>
        fetchAsSignedInAccount({ path, options: init ?? {}, url: (p) => `http://api.local${p}`, currentUser: () => holder.current, doFetch: staleServer }),
      scheduleTimeout: testTimers.scheduleTimeout,
      cancelTimeout: testTimers.cancelTimeout,
    });

    let caught;
    let code;
    try {
      code = await setup(PASSPHRASE, streamRng(RNG_HEX));
    } catch (error) {
      caught = error;
    }

    const puts = calls.filter((call) => call.method === "PUT");
    assert.equal(puts.length, 1, `${label}: exactly one PUT`);
    assert.equal(puts[0].path, "http://api.local/api/account/key", `${label}: the PUT is the account-key write`);
    assert.equal(puts[0].authz, "Bearer t1", `${label}: the PUT carries u1's token`);
    if (deliverCallback) {
      // Round 4: a hit inside the catch ends with the account's own sentence,
      // whatever the PUT answered — here the 401 that left as u1. The callback
      // has already spoken, so no reset runs.
      assert.ok(
        caught instanceof AccountKeyError && caught.code === "INVALID_STATE",
        `${label}: setup answers the account's own sentence`,
      );
      assert.equal(caught.userChanged, true, `${label}: it names the changed account`);
    } else {
      assert.ok(
        caught instanceof AccountKeyError && caught.code === "SERVER_REJECTED",
        `${label}: setup answers SERVER_REJECTED`,
      );
      assert.equal(caught.status, 401, `${label}: with status 401`);
    }
    assert.equal(code, undefined, `${label}: no code comes back`);
    const internals = __accountKeySessionInternals();
    assert.equal(internals.masterKey, null, `${label}: no master key`);
    assert.equal(internals.itemWrapKey, null, `${label}: no item wrap key`);
    assert.equal(internals.passphraseDigest, null, `${label}: no digest`);
    assert.equal(internals.recordSalt, null, `${label}: no record salt`);
    assert.equal(internals.recordMkWrappedPass, null, `${label}: no passphrase wrap`);
    assert.equal(internals.recordMkWrappedRecovery, null, `${label}: no recovery wrap`);
    assert.equal(internals.recordUpdatedAt, null, `${label}: no record at all`);
    assert.deepEqual(Object.keys(store.rows), [], `${label}: the store holds no row for any account`);
  }
});

// (S6) The replace-flow counterpart of (S5), the second test the security gate
// asked for: a retried request keeps the account that signed it. The flow here
// is newRecoveryCode, which — like setup — returns a code. The session's fetch
// is exactly (S5)'s: one fetchAsSignedInAccount over a store that applies the
// API's rules — a create stores the row of the account whose valid token the
// request carries; a replace needs that account's own row and its exact
// updated_at. u1 starts unlocked on its own row; the account switches from u1
// to u2 inside the flow's first PUT, and that PUT answers 401 to Bearer t1.
test("(S6) a 401 on a replace flow's PUT is not retried as a second account: one PUT, as the first; the first account's row unchanged, no row for the second, no code", async () => {
  for (const deliverCallback of [false, true]) {
    const label = deliverCallback
      ? "(b) with the user-change callback delivered inside the call"
      : "(a) with no callback";
    const holder = { current: { uid: "u1", getIdToken: async () => "t1" } };
    const store = { rows: { "Bearer t1": { ...fixture.record } } };
    const calls = [];
    const staleServer = async (path, init) => {
      const method = init?.method ?? "GET";
      const headers = new Headers(init?.headers);
      const authz = headers.get("Authorization");
      calls.push({ path, method, authz });
      if (method !== "PUT") {
        const row = store.rows[authz];
        if (!row) {
          return new Response(JSON.stringify({ detail: { code: "account_key_missing" } }), {
            status: 404,
            headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
          });
        }
        return new Response(JSON.stringify(row), {
          status: 200,
          headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
        });
      }
      // The account switches while the first PUT is on the wire.
      holder.current = { uid: "u2", getIdToken: async () => "t2" };
      if (deliverCallback) notifyAccountKeyUserChanged({ uid: "u2" });
      if (authz === "Bearer t1") {
        // u1's token is stale: the auth layer refuses, nothing is stored.
        return new Response(JSON.stringify({ detail: { code: "unauthorized" } }), {
          status: 401,
          headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
        });
      }
      // Another account's valid token: the API's rules decide.
      const body = JSON.parse(init.body);
      if (body.prev_updated_at === undefined) {
        // A create stores the row of the account whose valid token the request carries.
        const created = { ...body };
        delete created.prev_updated_at;
        store.rows[authz] = { ...created, updated_at: "2026-12-16T08:00:00.000Z" };
        return new Response(JSON.stringify(store.rows[authz]), {
          status: 201,
          headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
        });
      }
      // A replace needs that account's own row and its exact updated_at.
      const own = store.rows[authz];
      if (!own || own.updated_at !== body.prev_updated_at) {
        return new Response(JSON.stringify({ detail: { code: "account_key_conflict" } }), {
          status: 409,
          headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
        });
      }
      const replaced = { ...body };
      delete replaced.prev_updated_at;
      store.rows[authz] = { ...replaced, updated_at: "2026-12-16T08:00:00.000Z" };
      return new Response(JSON.stringify(store.rows[authz]), {
        status: 200,
        headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
      });
    };
    notifyAccountKeyUserChanged({ uid: "u1" });
    lock();
    configureAccountKeySession({
      fetch: (path, init) =>
        fetchAsSignedInAccount({ path, options: init ?? {}, url: (p) => `http://api.local${p}`, currentUser: () => holder.current, doFetch: staleServer }),
      scheduleTimeout: testTimers.scheduleTimeout,
      cancelTimeout: testTimers.cancelTimeout,
    });
    await refresh();
    await unlock(PASSPHRASE);
    assert.equal(getAccountKeyStatus(), "unlocked", `${label}: u1 is unlocked on its own row to start`);

    let caught;
    let code;
    try {
      code = await newRecoveryCode();
    } catch (error) {
      caught = error;
    }

    const puts = calls.filter((call) => call.method === "PUT");
    assert.equal(puts.length, 1, `${label}: exactly one PUT`);
    assert.equal(puts[0].path, "http://api.local/api/account/key", `${label}: the PUT is the account-key write`);
    assert.equal(puts[0].authz, "Bearer t1", `${label}: the PUT carries u1's token`);
    if (deliverCallback) {
      // Round 4: a hit inside the catch ends with the account's own sentence,
      // whatever the PUT answered — here the 401 that left as u1. The callback
      // has already spoken, so no reset runs.
      assert.ok(
        caught instanceof AccountKeyError && caught.code === "INVALID_STATE",
        `${label}: the flow answers the account's own sentence`,
      );
      assert.equal(caught.userChanged, true, `${label}: it names the changed account`);
    } else {
      assert.ok(
        caught instanceof AccountKeyError && caught.code === "SERVER_REJECTED",
        `${label}: the flow answers SERVER_REJECTED`,
      );
      assert.equal(caught.status, 401, `${label}: with status 401`);
    }
    assert.equal(code, undefined, `${label}: no code comes back`);
    assert.deepEqual(store.rows["Bearer t1"], fixture.record, `${label}: u1's row is byte-identical to before the flow`);
    assert.deepEqual(Object.keys(store.rows), ["Bearer t1"], `${label}: the store holds exactly u1's row, no row for u2`);
  }
});

// --- Review round 1 on PR 5: the second user, the 2xx refresh, and newRecoveryCode's adopt ---

const USER_B_PASS = "meadow rivet sonnet harbor linden";
const userB = await makeFixture(USER_B_PASS, "2026-12-16T09:00:00.000Z");

/** A fetch that answers every GET with the holder's record and PUTs with `putBody` (echo by default). */
function recordHolderFetch({ holder, putBody = null, hangGets = false, onPut = null } = {}) {
  const calls = [];
  const fn = async (path, init) => {
    calls.push({ path, method: init?.method ?? "GET" });
    if (init?.method === "PUT" && onPut) await onPut();
    if (init?.method === "PUT") {
      if (putBody !== null) return new Response(JSON.stringify(putBody), { status: 200, headers: { "Content-Type": "application/json" } });
      const body = JSON.parse(init.body);
      delete body.prev_updated_at;
      const echoed = { ...body, updated_at: "2026-12-16T09:30:00.000Z" };
      return new Response(JSON.stringify(echoed), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (hangGets) return new Promise(() => {});
    return new Response(JSON.stringify(holder.value), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  return { fetch: fn, calls };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/** Makes `uid` the remembered account whatever a previous test left behind. */
async function arriveAs(uid, holder) {
  lock();
  holder.value = holder.first ?? holder.value;
  notifyAccountKeyUserChanged({ uid });
  await settle(); // a reset against a differently-remembered uid fires one GET here
}

test("(a) a second user with no sign-out clears the record, reads unknown, and refreshes into their own record", async () => {
  const holder = { value: fixture.record, first: fixture.record };
  const api = recordHolderFetch({ holder });
  configureSession(api);
  await arriveAs("user-a", holder);
  await refresh(); // locked on the first user's record
  await unlock(PASSPHRASE); // the first user's key is live
  api.calls.length = 0; // the scenario starts here

  holder.value = userB.record;
  notifyAccountKeyUserChanged({ uid: "user-b" });
  const after = __accountKeySessionInternals();
  assert.equal(after.recordSalt, null, "the record salt is gone");
  assert.equal(after.recordMkWrappedPass, null, "the pass wrap is gone");
  assert.equal(after.recordMkWrappedRecovery, null, "the recovery wrap is gone");
  assert.equal(after.recordUpdatedAt, null, "the record's updated_at is gone");
  assert.equal(after.masterKey, null, "no master key");
  assert.equal(after.itemWrapKey, null, "no item wrap key");
  assert.equal(after.passphraseDigest, null, "no passphrase digest");
  assert.equal(getAccountKeyStatus(), "unknown", "the status is unknown until the refresh answers");
  await settle();
  assert.equal(api.calls.length, 1, "exactly one request was sent");
  assert.equal(api.calls[0].method, "GET");
  assert.equal(getAccountKeyStatus(), "locked", "the tab is locked on the second user's record");

  await unlock(USER_B_PASS); // the second user's own passphrase opens their record
  assert.equal(getAccountKeyStatus(), "unlocked");
  assert.equal(api.calls.length, 1, "the unlock sent nothing");
});

test("(b) the same second-user reset with a sign-out in between", async () => {
  const holder = { value: fixture.record, first: fixture.record };
  const api = recordHolderFetch({ holder });
  configureSession(api);
  await arriveAs("user-a", holder);
  await refresh();
  await unlock(PASSPHRASE);
  api.calls.length = 0;

  notifyAccountKeyUserChanged(null); // sign-out: today's behaviour, nothing sent
  assert.equal(getAccountKeyStatus(), "locked");
  assert.ok(__accountKeySessionInternals().recordSalt, "a sign-out alone keeps the record fields");
  assert.equal(api.calls.length, 0);

  holder.value = userB.record;
  notifyAccountKeyUserChanged({ uid: "user-b" });
  assert.equal(__accountKeySessionInternals().recordSalt, null, "the first user's record is gone even after a sign-out");
  assert.equal(getAccountKeyStatus(), "unknown");
  await settle();
  assert.equal(api.calls.length, 1);
  assert.equal(api.calls[0].method, "GET");
  assert.equal(getAccountKeyStatus(), "locked");
  await unlock(USER_B_PASS);
  assert.equal(getAccountKeyStatus(), "unlocked", "the second user's passphrase opens their own record");
});

test("(c)+(d) first user, sign out, first user again, then the same uid once more: the record stays, nothing is sent", async () => {
  const holder = { value: fixture.record, first: fixture.record };
  const api = recordHolderFetch({ holder });
  configureSession(api);
  await arriveAs("user-a", holder);
  await refresh();
  await unlock(PASSPHRASE);
  api.calls.length = 0;

  notifyAccountKeyUserChanged(null);
  assert.equal(getAccountKeyStatus(), "locked");
  notifyAccountKeyUserChanged({ uid: "user-a" }); // the same user signs back in
  assert.equal(getAccountKeyStatus(), "locked", "the record stays");
  assert.ok(__accountKeySessionInternals().recordSalt, "the record fields stay");
  assert.equal(api.calls.length, 0, "nothing was sent");
  notifyAccountKeyUserChanged({ uid: "user-a" }); // the same uid again
  assert.equal(api.calls.length, 0, "still nothing sent");
  await unlock(PASSPHRASE);
  assert.equal(getAccountKeyStatus(), "unlocked", "the same user's passphrase still opens the record");
});

test("(e) a recover started right after the second user arrived sends no PUT: there is no record to replace", async () => {
  const holder = { value: fixture.record, first: fixture.record };
  const api = recordHolderFetch({ holder });
  configureSession(api);
  await arriveAs("user-a", holder);
  await refresh(); // locked on the first user's record
  api.calls.length = 0;

  holder.value = userB.record;
  const hanging = recordHolderFetch({ holder, hangGets: true });
  configureAccountKeySession({ fetch: hanging.fetch, scheduleTimeout: testTimers.scheduleTimeout, cancelTimeout: testTimers.cancelTimeout });
  notifyAccountKeyUserChanged({ uid: "user-b" }); // its refresh hangs, so the status stands as the call left it
  assert.equal(getAccountKeyStatus(), "unknown");

  await assert.rejects(
    recover(fixture.material.recoveryCode, RECOVERY_PASS),
    (error) => error instanceof AccountKeyError && error.code === "INVALID_STATE",
    "with no record, recover stops before anything",
  );
  assert.equal(hanging.calls.filter((call) => call.method === "PUT").length, 0, "no PUT was sent");
});

test("(3) a landed PUT that answers 200 with a non-record body refreshes the tab off the other device's record", async () => {
  const holder = { value: fixture.record, first: fixture.record };
  const api = recordHolderFetch({ holder, putBody: { unexpected: true } });
  configureSession(api);
  await arriveAs("user-a", holder);
  await refresh();
  await unlock(PASSPHRASE);
  api.calls.length = 0;

  holder.value = userB.record; // the read-back, and the refresh it triggers, see another device's record
  await assert.rejects(
    changePassphrase(PASSPHRASE, NEW_PASSPHRASE),
    (error) =>
      error instanceof AccountKeyError &&
      error.code === "SERVER_REJECTED" &&
      error.status === 200 &&
      error.mayHaveLanded === true,
  );
  assert.equal(getAccountKeyStatus(), "locked", "the tab ends locked");
  const internals = __accountKeySessionInternals();
  assert.ok(internals.recordSalt && equalBytes(internals.recordSalt, userB.material.salt), "the tab holds the other device's record");
  assert.equal(api.calls.filter((call) => call.method === "PUT").length, 1);
  assert.equal(api.calls.filter((call) => call.method === "GET").length, 2, "the read-back and the refresh it triggered");
});

/** Holds the live arrays wipe() zeroes, so a test can read the same memory afterwards (the V6 way). */
function captureWipedArraysOfLength(length) {
  const proto = Uint8Array.prototype;
  const realFill = proto.fill;
  const captured = [];
  proto.fill = function (...args) {
    if (this.length === length) captured.push(this);
    return realFill.apply(this, args);
  };
  return {
    restore: () => {
      proto.fill = realFill;
    },
    captured,
  };
}

test("(4) a refresh during newRecoveryCode's landed PUT throws CONFLICT, wipes the wrap, and returns no code", async () => {
  const holder = { value: fixture.record, first: fixture.record };
  const api = recordHolderFetch({
    holder,
    onPut: async () => {
      holder.value = userB.record;
      await refresh(); // another device's refresh lands during the PUT and locks the tab
    },
  });
  configureSession(api);
  await arriveAs("user-a", holder);
  await refresh();
  await unlock(PASSPHRASE);
  api.calls.length = 0;

  const capture = captureWipedArraysOfLength(60); // a recovery wrap is iv(12)+key(32)+tag(16)
  let error;
  try {
    await newRecoveryCode();
  } catch (caught) {
    error = caught;
  } finally {
    capture.restore();
  }
  assert.ok(error, "the flow did not resolve, so no code came back");
  assert.equal(error.code, "CONFLICT");
  assert.equal(getAccountKeyStatus(), "locked", "the tab stays locked on the other device's record");
  const internals = __accountKeySessionInternals();
  assert.ok(internals.recordSalt && equalBytes(internals.recordSalt, userB.material.salt), "the other device's record is what the tab holds");
  assert.ok(capture.captured.length >= 1, "the drawn wrap was captured");
  for (const wrap of capture.captured) {
    assert.ok(wrap.every((byte) => byte === 0), "the drawn wrap reads all zero");
  }
});

// --- PR 4b: the session helpers the editor uses ---

test("isAccountPassphrase is true only for the account passphrase and only while unlocked", async () => {
  lock();
  assert.equal(await isAccountPassphrase(PASSPHRASE), false, "locked: no digest to compare against");
  assert.equal(await isAccountPassphrase(""), false);

  const api = fakeFetch([{ status: 200, body: fixture.record }]);
  configureSession(api);
  await refresh();
  await unlock(PASSPHRASE);
  assert.equal(await isAccountPassphrase(PASSPHRASE), true, "unlocked: the passphrase matches");
  assert.equal(await isAccountPassphrase("granite harbor vinyl kettl"), false, "a near miss is not the passphrase");
  assert.equal(await isAccountPassphrase(""), false);
  assert.equal(await isAccountPassphrase(PASSPHRASE + " x"), false);

  lock();
  assert.equal(await isAccountPassphrase(PASSPHRASE), false, "locked again: false");
});

test("a seal that locks mid-way sends nothing", async () => {
  lock();
  const api = fakeFetch([]);
  configureSession(api);
  await unlock(PASSPHRASE);
  api.calls.length = 0;
  const restore = lockOnNextDigest(); // fires inside encryptItem's draws, before any wrap
  let sealed;
  try {
    sealed = await sealItem(new TextEncoder().encode("mid-way"), { v: 1, name: "c.md", mime: "text/markdown", kind: "text" });
  } catch (error) {
    assert.ok(error instanceof AccountKeyError && error.code === "INVALID_STATE", "the seal rejects INVALID_STATE");
  } finally {
    restore();
  }
  assert.equal(sealed, undefined, "no container comes back");
  assert.equal(api.calls.length, 0, "a seal never sends, and the failed one sent nothing either");
  assert.equal(getAccountKeyStatus(), "locked");
  // A later unlock seals as usual: the failed seal left nothing behind.
  await unlock(PASSPHRASE);
  const round = await sealItem(new TextEncoder().encode("after"), { v: 1, name: "d.md", mime: "text/markdown", kind: "text" });
  const opened = await openItem(round.container, round.dekWrapped);
  assert.equal(new TextDecoder().decode(opened.plaintext), "after");
});
// --- Review round 2: the second user, seen by generation and by the SDK ---

test("(S1) a second user at a crypto await stops setup before the PUT, with userChanged and nothing drawn left", async () => {
  for (let k = 1; k <= 30; k += 1) {
    lock();
    // Make user-a the remembered account, whatever a previous iteration left.
    notifyAccountKeyUserChanged({ uid: "user-a" });
    await settle();
    const api = fakeFetch([
      { status: 404, body: { detail: { code: "account_key_missing" } } },
      { status: 404, body: { detail: { code: "account_key_missing" } } },
    ]);
    configureSession(api);
    const capture = captureWipedArraysOfLength(32); // the master key, the item wrap key
    const hook = userChangeOnCryptoCall(k, { uid: "user-b" });
    let error;
    try {
      await setup(PASSPHRASE, streamRng(RNG_HEX));
    } catch (caught) {
      error = caught;
    } finally {
      hook.restore();
      capture.restore();
    }
    if (!hook.state.fired) break; // past setup's crypto calls
    const where = `setup, second user at crypto call ${k} (${hook.state.method})`;
    assert.ok(error, `${where}: setup did not resolve`);
    assert.equal(error.code, "INVALID_STATE", `${where}: INVALID_STATE`);
    assert.equal(error.userChanged, true, `${where}: the error names the changed account`);
    assert.equal(api.calls.filter((call) => call.method === "PUT").length, 0, `${where}: no PUT was sent`);
    await settle(); // the reset's refresh answers 404
    assert.equal(getAccountKeyStatus(), "none", `${where}: the status is what the reset's refresh set`);
    for (const bytes of capture.captured) {
      assert.ok(bytes.every((byte) => byte === 0), `${where}: a drawn array reads all zero`);
    }
  }

  // The same scenario, with the reset's refresh answering the second user's record.
  lock();
  notifyAccountKeyUserChanged({ uid: "user-a" });
  await settle();
  const api2 = fakeFetch([
    { status: 404, body: { detail: { code: "account_key_missing" } } },
    { status: 200, body: userB.record },
  ]);
  configureSession(api2);
  const hook2 = userChangeOnCryptoCall(1, { uid: "user-b" });
  let error2;
  try {
    await setup(PASSPHRASE, streamRng(RNG_HEX));
  } catch (caught) {
    error2 = caught;
  } finally {
    hook2.restore();
  }
  assert.ok(error2, "setup with the second user's record stored did not resolve");
  assert.equal(error2.code, "INVALID_STATE");
  assert.equal(error2.userChanged, true);
  await settle();
  assert.equal(getAccountKeyStatus(), "locked", "the status is locked on the second user's record");
  const internals2 = __accountKeySessionInternals();
  assert.ok(internals2.recordSalt && equalBytes(internals2.recordSalt, userB.material.salt), "the record is the second user's own");
});

test("(S2) a second user landing during setup's PUT: userChanged, nothing adopted, no code, no key", async () => {
  lock();
  notifyAccountKeyUserChanged({ uid: "user-a" });
  await settle();
  const api = configureSessionWithUserChange(
    [
      { status: 404, body: { detail: { code: "account_key_missing" } } },
      { status: 201, echoUpdatedAt: "2026-12-16T09:20:00.000Z" },
      { status: 200, body: userB.record },
    ],
    "landed",
    { uid: "user-b" },
  );
  const capture = captureWipedArraysOfLength(32);
  let error;
  try {
    await setup(PASSPHRASE, streamRng(RNG_HEX));
  } catch (caught) {
    error = caught;
  } finally {
    capture.restore();
  }
  const where = "setup, second user landing during the PUT";
  assert.ok(error, `${where}: setup did not resolve, so no code came back`);
  assert.equal(error.code, "INVALID_STATE", `${where}: INVALID_STATE`);
  assert.equal(error.userChanged, true, `${where}: the error names the changed account`);
  await settle(); // the reset's refresh adopts the second user's record
  assert.equal(api.calls.filter((call) => call.method === "PUT").length, 1, `${where}: exactly the flow's PUT was sent`);
  assert.equal(getAccountKeyStatus(), "locked", `${where}: the status is what the reset's refresh set`);
  const internals = __accountKeySessionInternals();
  assert.equal(internals.masterKey, null, `${where}: no master key in memory`);
  assert.equal(internals.itemWrapKey, null, `${where}: no item wrap key in memory`);
  assert.equal(internals.passphraseDigest, null, `${where}: no digest in memory`);
  assert.equal(internals.recordUpdatedAt, userB.record.updated_at, `${where}: the record is the second user's, not the flow's`);
  for (const bytes of capture.captured) {
    assert.ok(bytes.every((byte) => byte === 0), `${where}: a drawn array reads all zero`);
  }
  // The first user's passphrase never unlocks here.
  await assert.rejects(
    unlock(PASSPHRASE),
    (caught) =>
      (caught instanceof AccountKeyError && caught.code === "INVALID_STATE") ||
      (caught instanceof CryptoError && caught.code === "WRONG_PASSPHRASE"),
    `${where}: the first user's passphrase does not unlock`,
  );
  assert.equal(getAccountKeyStatus(), "locked", `${where}: still locked`);
});

test("(S3) the uid reader answering another account at a crypto await stops setup: no PUT, no callback", async () => {
  lock();
  const uidState = { uid: "user-a" };
  const api = fakeFetch([
    { status: 404, body: { detail: { code: "account_key_missing" } } },
    { status: 201, echoUpdatedAt: "2026-12-16T09:25:00.000Z" },
  ]);
  configureAccountKeySession({
    fetch: api.fetch,
    scheduleTimeout: testTimers.scheduleTimeout,
    cancelTimeout: testTimers.cancelTimeout,
    currentUserUid: () => uidState.uid,
  });
  // The SDK's answer flips at the first crypto call; the callback never fires.
  const subtle = globalThis.crypto.subtle;
  const names = ["digest", "importKey", "deriveBits", "encrypt", "decrypt"];
  const originals = new Map(names.map((name) => [name, subtle[name]]));
  let seen = 0;
  for (const name of names) {
    subtle[name] = function (...args) {
      seen += 1;
      if (seen === 1) uidState.uid = "user-b";
      return originals.get(name).apply(this, args);
    };
  }
  let error;
  try {
    await setup(PASSPHRASE, streamRng(RNG_HEX));
  } catch (caught) {
    error = caught;
  } finally {
    for (const [name, original] of originals) subtle[name] = original;
  }
  const where = "setup, the uid reader flipping at the first crypto call";
  assert.ok(error, `${where}: setup did not resolve`);
  assert.equal(error.code, "INVALID_STATE", `${where}: INVALID_STATE`);
  assert.equal(error.userChanged, true, `${where}: the error names the changed account`);
  assert.equal(api.calls.filter((call) => call.method === "PUT").length, 0, `${where}: no PUT was sent`);
  assert.equal(api.calls.length, 1, `${where}: only the refetch GET — no callback fired, no reset refresh ran`);
  // Round 4: the stop before the PUT lands in the catch, and the tab is left
  // holding nothing — the account-change reset, not the refetch's "none".
  assert.equal(getAccountKeyStatus(), "unknown", `${where}: the catch leaves the tab holding nothing`);
});

test("(S4) a second user landing during a replace flow's PUT: userChanged, nothing adopted, no code", async () => {
  const flows = [
    { name: "recover", run: () => recover(fixture.material.recoveryCode, RECOVERY_PASS), returnsCode: false },
    { name: "changePassphrase", run: () => changePassphrase(PASSPHRASE, NEW_PASSPHRASE), returnsCode: false },
    { name: "newRecoveryCode", run: () => newRecoveryCode(), returnsCode: true },
  ];
  for (const flow of flows) {
    lock();
    notifyAccountKeyUserChanged({ uid: "user-a" });
    await settle();
    const api = configureSessionWithUserChange(
      [
        { status: 200, body: fixture.record },
        { status: 200, echoUpdatedAt: "2026-12-16T09:30:00.000Z" },
        { status: 200, body: userB.record },
      ],
      "landed",
      { uid: "user-b" },
    );
    await refresh();
    await unlock(PASSPHRASE);
    const capture = captureWipedArraysOfLength(60); // the rewrapped passphrase wrap, the recovery wrap
    let error;
    let code = null;
    try {
      const result = await flow.run();
      if (flow.returnsCode) code = result;
    } catch (caught) {
      error = caught;
    } finally {
      capture.restore();
    }
    const where = `${flow.name}, second user landing during the PUT`;
    assert.ok(error, `${where}: the flow did not resolve`);
    assert.equal(error.code, "INVALID_STATE", `${where}: INVALID_STATE`);
    assert.equal(error.userChanged, true, `${where}: the error names the changed account`);
    assert.equal(code, null, `${where}: no code came back`);
    await settle();
    assert.equal(api.calls.filter((call) => call.method === "PUT").length, 1, `${where}: exactly the flow's PUT was sent`);
    assert.equal(getAccountKeyStatus(), "locked", `${where}: the status is what the reset's refresh set`);
    const internals = __accountKeySessionInternals();
    assert.equal(internals.masterKey, null, `${where}: no master key in memory`);
    assert.equal(internals.itemWrapKey, null, `${where}: no item wrap key in memory`);
    assert.equal(internals.passphraseDigest, null, `${where}: no digest in memory`);
    assert.equal(internals.recordUpdatedAt, userB.record.updated_at, `${where}: the record is the second user's, not the flow's`);
    for (const bytes of capture.captured) {
      assert.ok(bytes.every((byte) => byte === 0), `${where}: a drawn array reads all zero`);
    }
  }
});

test("a lost PUT answers NETWORK with mayHaveLanded; setup's first GET lost answers it without the flag", async () => {
  // A PUT whose answer was lost and whose read-back shows nothing of ours.
  lock();
  notifyAccountKeyUserChanged({ uid: "user-a" });
  await settle();
  const api = fakeFetch([
    { status: 404, body: { detail: { code: "account_key_missing" } } },
    { transportError: true },
    { status: 404, body: { detail: { code: "account_key_missing" } } },
    { status: 404, body: { detail: { code: "account_key_missing" } } },
  ]);
  configureSession(api);
  let error;
  try {
    await setup(PASSPHRASE, streamRng(RNG_HEX));
  } catch (caught) {
    error = caught;
  }
  const where = "a lost setup PUT";
  assert.ok(error instanceof AccountKeyError && error.code === "NETWORK", `${where}: NETWORK`);
  assert.equal(error.mayHaveLanded, true, `${where}: the flag is carried, so the words say the write may have landed`);

  // setup's first GET lost in transport: nothing was ever sent, so no flag.
  lock();
  const api2 = fakeFetch([{ transportError: true }]);
  configureSession(api2);
  let error2;
  try {
    await setup(PASSPHRASE, streamRng(RNG_HEX));
  } catch (caught) {
    error2 = caught;
  }
  assert.ok(error2 instanceof AccountKeyError && error2.code === "NETWORK", "a lost GET answers NETWORK");
  assert.equal(error2.mayHaveLanded, undefined, "a lost GET carries no mayHaveLanded");
});

// --- The window draft: the uid reader alone, at every await point ---

// The reader's answer lives here so the sweep's arm and its hook share one state.
const uidReaderSweep = { uid: "user-a" };

function configureWithReader(api) {
  configureAccountKeySession({
    fetch: api.fetch,
    scheduleTimeout: testTimers.scheduleTimeout,
    cancelTimeout: testTimers.cancelTimeout,
    currentUserUid: () => uidReaderSweep.uid,
  });
}

/**
 * Counts await points the way the review's sweep does — every SubtleCrypto call
 * on entry and exit, and every request on the wire, at its answer, and at the
 * body read's start and end — and flips the uid reader's answer at point k.
 * The callback is never delivered: the reader alone must stop the flow.
 */
function uidFlipAtAwaitPoint(flipAt, target = "user-b") {
  const subtle = globalThis.crypto.subtle;
  const names = ["digest", "importKey", "deriveBits", "encrypt", "decrypt"];
  const originals = new Map(names.map((name) => [name, subtle[name]]));
  const state = { fired: false, where: null };
  let seen = 0;
  const flip = (where) => {
    seen += 1;
    if (seen === flipAt && !state.fired) {
      state.fired = true;
      state.where = where;
      uidReaderSweep.uid = target;
    }
  };
  for (const name of names) {
    subtle[name] = function (...args) {
      flip(`subtle.${name} entry`);
      const result = originals.get(name).apply(this, args);
      if (result && typeof result.then === "function") {
        return result.then((value) => {
          flip(`subtle.${name} exit`);
          return value;
        });
      }
      return result;
    };
  }
  const wrapFetch = (api) => {
    const base = api.fetch;
    api.fetch = async (path, init) => {
      const method = init?.method ?? "GET";
      flip(`${method} ${path} wire`);
      const res = await base(path, init);
      flip(`${method} ${path} answer`);
      const realJson = res.json.bind(res);
      res.json = async () => {
        flip(`${method} ${path} json start`);
        const body = await realJson();
        flip(`${method} ${path} json done`);
        return body;
      };
      return res;
    };
    return api;
  };
  return {
    state,
    restore: () => {
      for (const [name, original] of originals) subtle[name] = original;
    },
    wrapFetch,
  };
}

const READER_SWEEP_PUT_ECHO = "2026-12-16T11:10:00.000Z";

const READER_SWEEP_FLOWS = [
  {
    name: "setup",
    returnsCode: true,
    unlockFirst: false,
    responses: [
      { status: 404, body: { detail: { code: "account_key_missing" } } },
      { status: 404, body: { detail: { code: "account_key_missing" } } },
      { status: 201, echoUpdatedAt: READER_SWEEP_PUT_ECHO },
    ],
    run: () => setup(PASSPHRASE, streamRng(RNG_HEX)),
  },
  {
    name: "recover (from locked)",
    unlockFirst: false,
    responses: [
      { status: 200, body: fixture.record },
      { status: 200, echoUpdatedAt: READER_SWEEP_PUT_ECHO },
    ],
    run: () => recover(fixture.material.recoveryCode, RECOVERY_PASS),
  },
  {
    name: "recover (from unlocked)",
    unlockFirst: true,
    responses: [
      { status: 200, body: fixture.record },
      { status: 200, echoUpdatedAt: READER_SWEEP_PUT_ECHO },
    ],
    run: () => recover(fixture.material.recoveryCode, RECOVERY_PASS),
  },
  {
    name: "changePassphrase",
    unlockFirst: true,
    responses: [
      { status: 200, body: fixture.record },
      { status: 200, echoUpdatedAt: READER_SWEEP_PUT_ECHO },
    ],
    run: () => changePassphrase(PASSPHRASE, NEW_PASSPHRASE),
  },
  {
    name: "newRecoveryCode",
    returnsCode: true,
    unlockFirst: true,
    responses: [
      { status: 200, body: fixture.record },
      { status: 200, echoUpdatedAt: READER_SWEEP_PUT_ECHO },
    ],
    run: () => newRecoveryCode(),
  },
  {
    name: "unlock (from locked)",
    unlockFirst: false,
    responses: [{ status: 200, body: fixture.record }],
    run: () => unlock(PASSPHRASE),
  },
  {
    name: "sealItem",
    unlockFirst: true,
    needsSealed: true,
    responses: [{ status: 200, body: fixture.record }],
    run: () => sealItem(SWEEP_PLAIN, SWEEP_META),
  },
  {
    name: "openItem",
    unlockFirst: true,
    needsSealed: true,
    responses: [{ status: 200, body: fixture.record }],
    run: async () => {
      const sealed = await sweepFixture();
      return openItem(sealed.container, sealed.dekWrapped);
    },
  },
  {
    name: "unwrapItemDataKey",
    unlockFirst: true,
    needsSealed: true,
    responses: [{ status: 200, body: fixture.record }],
    run: async () => {
      const sealed = await sweepFixture();
      return unwrapItemDataKey(sealed.container, sealed.dekWrapped);
    },
  },
];

test("(W1) the uid reader alone answering another account at every await point stops every flow", async () => {
  const counts = {};
  for (const flow of READER_SWEEP_FLOWS) {
    if (flow.needsSealed) await sweepFixture(); // seal once, with no hook installed
    let counted = 0;
    for (let k = 1; k <= 80; k += 1) {
      lock();
      uidReaderSweep.uid = "user-a";
      const api = fakeFetch(flow.responses);
      configureWithReader(api);
      await refresh();
      if (flow.unlockFirst) await unlock(PASSPHRASE);
      const hook = uidFlipAtAwaitPoint(k);
      configureWithReader(hook.wrapFetch(api));
      const capture32 = captureWipedArraysOfLength(32);
      const capture60 = captureWipedArraysOfLength(60);
      let error = null;
      let code = null;
      try {
        const result = await flow.run();
        if (flow.returnsCode) code = result;
      } catch (caught) {
        error = caught;
      } finally {
        hook.restore();
        capture32.restore();
        capture60.restore();
      }
      if (!hook.state.fired) break; // past the flow's await points
      counted = k;
      const putCount = api.calls.filter((call) => call.method === "PUT").length;
      const where = `${flow.name}, the uid reader answering user-b at await point ${k} (${hook.state.where})`;
      assert.ok(error, `${where}: the flow did not resolve`);
      assert.equal(error.code, "INVALID_STATE", `${where}: INVALID_STATE`);
      assert.equal(error.userChanged, true, `${where}: the error names the changed account`);
      assert.equal(code, null, `${where}: no code came back`);
      const wipedArrays = [...capture32.captured, ...capture60.captured];
      if (putCount === 0) {
        // The flow stopped before its PUT: nothing was sent, nothing of the
        // flow's draws is left.
        assert.equal(putCount, 0, `${where}: no PUT was sent`);
        for (const bytes of wipedArrays) {
          assert.ok(bytes.every((byte) => byte === 0), `${where}: a drawn array reads all zero`);
        }
        if (!flow.responses.some((response) => response.echoUpdatedAt)) {
          // A flow without a PUT ends as the account-change reset leaves it —
          // no callback ever came, so the flow ran the reset itself.
          await settle();
          assert.equal(getAccountKeyStatus(), "unknown", `${where}: the status is unknown`);
          const internals = __accountKeySessionInternals();
          assert.equal(internals.recordSalt, null, `${where}: the record salt is null`);
          assert.equal(internals.recordMkWrappedPass, null, `${where}: the pass wrap is null`);
          assert.equal(internals.recordMkWrappedRecovery, null, `${where}: the recovery wrap is null`);
          assert.equal(internals.recordUpdatedAt, null, `${where}: updated_at is null`);
          assert.equal(internals.masterKey, null, `${where}: no master key in memory`);
          assert.equal(internals.itemWrapKey, null, `${where}: no item wrap key in memory`);
          assert.equal(internals.passphraseDigest, null, `${where}: no digest in memory`);
        }
      } else {
        // A PUT already landed: nothing adopted, no key, and the tab is left as
        // the account-change reset leaves it — no callback ever came. The only
        // move a PUT may survive is one whose flip landed at the PUT itself or
        // inside it: every check before the PUT stops the flow while nothing
        // is sent.
        assert.match(hook.state.where, /\bPUT\b/, `${where}: a PUT went out only from a flip at the PUT itself`);
        assert.equal(putCount, 1, `${where}: exactly the flow's PUT was sent`);
        await settle();
        assert.equal(getAccountKeyStatus(), "unknown", `${where}: the status is unknown`);
        const internals = __accountKeySessionInternals();
        assert.equal(internals.recordSalt, null, `${where}: the record salt is null`);
        assert.equal(internals.recordMkWrappedPass, null, `${where}: the pass wrap is null`);
        assert.equal(internals.recordMkWrappedRecovery, null, `${where}: the recovery wrap is null`);
        assert.equal(internals.recordUpdatedAt, null, `${where}: updated_at is null`);
        assert.equal(internals.masterKey, null, `${where}: no master key in memory`);
        assert.equal(internals.itemWrapKey, null, `${where}: no item wrap key in memory`);
        assert.equal(internals.passphraseDigest, null, `${where}: no digest in memory`);
        for (const bytes of wipedArrays) {
          assert.ok(bytes.every((byte) => byte === 0), `${where}: a drawn array reads all zero`);
        }
      }
      notifyAccountKeyUserChanged(null);
    }
    counts[flow.name] = counted;
  }
  // The sweep must have found await points in every flow, and the same number
  // the review counted at this commit: a flow that gains or loses an await
  // point moves these numbers and fails here.
  const EXPECTED_AWAIT_POINTS = {
    setup: 34,
    "recover (from locked)": 32,
    "recover (from unlocked)": 32,
    changePassphrase: 32,
    newRecoveryCode: 12,
    "unlock (from locked)": 18,
    sealItem: 10,
    openItem: 10,
    unwrapItemDataKey: 6,
  };
  for (const flow of READER_SWEEP_FLOWS) {
    assert.equal(
      counts[flow.name],
      EXPECTED_AWAIT_POINTS[flow.name],
      `${flow.name}: the sweep found ${counts[flow.name]} await points, expected ${EXPECTED_AWAIT_POINTS[flow.name]}`,
    );
  }
});

/**
 * Holds the 32-byte arrays wipe() zeroes in setup's own frame — the post-PUT
 * branch's drawn arrays — and not the ones a crypto helper wipes inside
 * itself, so the test observes setup's own wipe.
 */
function captureWiped32InSetupFrame() {
  const proto = Uint8Array.prototype;
  const realFill = proto.fill;
  const captured = [];
  proto.fill = function (...args) {
    if (this.length === 32) {
      const stack = new Error().stack;
      if (/at wipe \([^\n]*\n\s*at setup \(/.test(stack)) captured.push(this);
    }
    return realFill.apply(this, args);
  };
  return {
    restore: () => {
      proto.fill = realFill;
    },
    captured,
  };
}

test("(W5) setup's post-PUT account-change exit wipes the arrays it drew", async () => {
  lock();
  uidReaderSweep.uid = "user-a";
  const api = fakeFetch([
    { status: 404, body: { detail: { code: "account_key_missing" } } },
    { status: 404, body: { detail: { code: "account_key_missing" } } },
    { status: 201, echoUpdatedAt: "2026-12-16T11:12:00.000Z" },
  ]);
  configureWithReader(api);
  await refresh();
  const capture = captureWiped32InSetupFrame();
  const base = api.fetch;
  configureAccountKeySession({
    fetch: async (path, init) => {
      if (init?.method === "PUT") uidReaderSweep.uid = "user-b"; // the reader alone, mid-PUT
      return base(path, init);
    },
    scheduleTimeout: testTimers.scheduleTimeout,
    cancelTimeout: testTimers.cancelTimeout,
    currentUserUid: () => uidReaderSweep.uid,
  });
  let error = null;
  let code = null;
  try {
    code = await setup(PASSPHRASE, streamRng(RNG_HEX));
  } catch (caught) {
    error = caught;
  } finally {
    capture.restore();
  }
  assert.ok(error, "setup did not resolve, so no code came back");
  assert.equal(error.code, "INVALID_STATE", "INVALID_STATE");
  assert.equal(error.userChanged, true, "the error names the changed account");
  assert.equal(code, null, "no code came back");
  assert.ok(capture.captured.length >= 1, "the wipe of the drawn arrays was observed");
  for (const bytes of capture.captured) {
    assert.ok(bytes.every((byte) => byte === 0), "a drawn array reads all zero");
  }
  await settle();
  assert.equal(getAccountKeyStatus(), "unknown", "the status is unknown");
  const internals = __accountKeySessionInternals();
  assert.equal(internals.recordSalt, null, "the record salt is null");
  assert.equal(internals.recordMkWrappedPass, null, "the pass wrap is null");
  assert.equal(internals.recordMkWrappedRecovery, null, "the recovery wrap is null");
  assert.equal(internals.recordUpdatedAt, null, "updated_at is null");
  assert.equal(internals.masterKey, null, "no master key in memory");
  assert.equal(internals.itemWrapKey, null, "no item wrap key in memory");
  assert.equal(internals.passphraseDigest, null, "no digest in memory");
  notifyAccountKeyUserChanged(null);
});

test("(W7) a flow that started signed out is not stopped by an account signing in during it", async () => {
  const sealed = await sweepFixture(); // sealed once, before any hook is installed
  let points = 0;
  for (let k = 1; k <= 20; k += 1) {
    lock();
    uidReaderSweep.uid = null;
    const api = fakeFetch([{ status: 200, body: fixture.record }]);
    configureWithReader(api);
    await refresh();
    await unlock(PASSPHRASE);
    const hook = uidFlipAtAwaitPoint(k, "user-1");
    configureWithReader(hook.wrapFetch(api));
    let dataKey = null;
    let error = null;
    try {
      dataKey = await unwrapItemDataKey(sealed.container, sealed.dekWrapped);
    } catch (caught) {
      error = caught;
    } finally {
      hook.restore();
    }
    if (!hook.state.fired) break;
    points = k;
    const where = `unwrapItemDataKey from signed out, the reader reaching user-1 at await point ${k} (${hook.state.where})`;
    assert.ok(dataKey, `${where}: the data key came back`);
    assert.equal(error, null, `${where}: no error`);
    assert.equal(dataKey.length, 32, `${where}: the data key's length`);
    wipe(dataKey);
  }
  assert.ok(points > 0, `the sweep found ${points} await points`);
  notifyAccountKeyUserChanged(null);
});

// --- Round 4: the session knows whose record it holds ---

const R4_USER_A = "user-a";
const R4_USER_B = "user-b";

/** A JSON response with the API's no-store headers. */
const r4Json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });

/**
 * A clean slate with the account-change memory set to exactly `uid`, whatever
 * earlier tests left behind: two resets whose own refreshes answer 404, so the
 * tab ends with no record, no keys, and lastKnownAccountUid === uid.
 */
async function r4CleanSlate(uid) {
  lock();
  const api = fakeFetch([{ status: 404, body: { detail: { code: "account_key_missing" } } }]);
  configureSession(api);
  notifyAccountKeyUserChanged({ uid: "r4-sentinel-other" });
  await settle();
  notifyAccountKeyUserChanged({ uid });
  await settle();
  await settle();
}

/** Arms the tab unlocked on the fixture record, the reader answering user-a. */
async function r4ArmUnlocked(uidState) {
  return r4ArmUnlockedWith(uidState, fakeFetch([{ status: 200, body: fixture.record }]));
}

async function r4ArmUnlockedWith(uidState, api) {
  lock();
  uidState.uid = R4_USER_A;
  configureAccountKeySession({
    fetch: api.fetch,
    scheduleTimeout: testTimers.scheduleTimeout,
    cancelTimeout: testTimers.cancelTimeout,
    currentUserUid: () => uidState.uid,
  });
  await refresh();
  await unlock(PASSPHRASE);
  return api;
}

/** Counts every SubtleCrypto call a flow makes: the refusal is the first statement, so it makes none. */
function r4CountSubtle() {
  const subtle = globalThis.crypto.subtle;
  const names = ["digest", "importKey", "deriveBits", "encrypt", "decrypt"];
  const originals = new Map(names.map((name) => [name, subtle[name]]));
  const state = { calls: 0 };
  for (const name of names) {
    subtle[name] = function (...args) {
      state.calls += 1;
      return originals.get(name).apply(this, args);
    };
  }
  return {
    state,
    restore: () => {
      for (const [name, original] of originals) subtle[name] = original;
    },
  };
}

/** Flips the uid reader to user-b at the first SubtleCrypto call of the flow. */
function r4FlipAtFirstCrypto(uidState) {
  const subtle = globalThis.crypto.subtle;
  const names = ["digest", "importKey", "deriveBits", "encrypt", "decrypt"];
  const originals = new Map(names.map((name) => [name, subtle[name]]));
  let seen = 0;
  for (const name of names) {
    subtle[name] = function (...args) {
      seen += 1;
      if (seen === 1) uidState.uid = R4_USER_B;
      return originals.get(name).apply(this, args);
    };
  }
  return {
    restore: () => {
      for (const [name, original] of originals) subtle[name] = original;
    },
  };
}

test("(R4-1) a refresh in flight across the account change drops the first account's answer", async () => {
  const cases = [
    { name: "answers in order, the second account has a record", bRow: true, reverse: false, refusedFirst: false },
    { name: "answers in order, the second account has none", bRow: false, reverse: false, refusedFirst: false },
    { name: "answers reversed, the second account's row stands", bRow: true, reverse: true, refusedFirst: false },
    {
      name: "the first account's answer is a 401 and the second account has a record",
      bRow: true,
      reverse: false,
      refusedFirst: true,
    },
  ];
  for (const testCase of cases) {
    await r4CleanSlate(R4_USER_A);
    lock();
    const uidState = { uid: R4_USER_A };
    const pending = [];
    configureAccountKeySession({
      fetch: () => new Promise((resolve) => pending.push({ resolve })),
      scheduleTimeout: testTimers.scheduleTimeout,
      cancelTimeout: testTimers.cancelTimeout,
      currentUserUid: () => uidState.uid,
    });
    const first = refresh();
    await settle();
    // The second account's callback: the reset, then its own refresh in flight.
    notifyAccountKeyUserChanged({ uid: R4_USER_B });
    await settle();
    assert.equal(pending.length, 2, `${testCase.name}: two GETs in flight`);
    const answerA = () =>
      pending[0].resolve(
        testCase.refusedFirst
          ? r4Json({ detail: { code: "unauthorized" } }, 401)
          : r4Json(fixture.record),
      );
    const answerB = () =>
      pending[1].resolve(
        testCase.bRow ? r4Json(userB.record) : r4Json({ detail: { code: "account_key_missing" } }, 404),
      );
    if (testCase.reverse) {
      answerB();
      await settle();
      answerA();
    } else {
      answerA();
      await settle();
      answerB();
    }
    let firstError = null;
    try {
      await first;
    } catch (caught) {
      firstError = caught;
    }
    await settle();
    await settle();
    const where = testCase.name;
    if (testCase.refusedFirst) {
      // A dropped answer is dropped whole: its own refusal never surfaces.
      assert.equal(firstError, null, `${where}: the dropped answer's refusal does not surface`);
    }
    if (testCase.bRow) {
      assert.equal(getAccountKeyStatus(), "locked", `${where}: the tab ends locked`);
      const internals = __accountKeySessionInternals();
      assert.ok(
        internals.recordSalt !== null && b64urlEncode(internals.recordSalt) === userB.record.salt,
        `${where}: the second account's row is the one held`,
      );
    } else {
      assert.equal(getAccountKeyStatus(), "none", `${where}: the status is none`);
      const internals = __accountKeySessionInternals();
      assert.equal(internals.recordSalt, null, `${where}: no record is held`);
      assert.equal(internals.recordUpdatedAt, null, `${where}: no updated_at is held`);
    }
    // In every ordering the first user's record is never held.
    const internals = __accountKeySessionInternals();
    assert.ok(
      internals.recordSalt === null || b64urlEncode(internals.recordSalt) !== fixture.record.salt,
      `${where}: the first user's record is never held`,
    );
    notifyAccountKeyUserChanged(null);
  }
});

test("(R4-2) the account moving while the answer's body is read drops the answer", async () => {
  await r4CleanSlate(R4_USER_A);
  lock();
  const uidState = { uid: R4_USER_A };
  const gated = () => {
    const res = r4Json(fixture.record);
    const realJson = res.json.bind(res);
    res.json = async () => {
      uidState.uid = R4_USER_B; // the switch, between the two apply points
      return realJson();
    };
    return Promise.resolve(res);
  };
  configureAccountKeySession({
    fetch: gated,
    scheduleTimeout: testTimers.scheduleTimeout,
    cancelTimeout: testTimers.cancelTimeout,
    currentUserUid: () => uidState.uid,
  });
  await refresh();
  await settle();
  assert.equal(getAccountKeyStatus(), "none", "the answer was dropped: the tab stands as it stood");
  const internals = __accountKeySessionInternals();
  assert.equal(internals.recordSalt, null, "the first user's row is not held");
  assert.equal(internals.recordUpdatedAt, null, "no updated_at is held");
  notifyAccountKeyUserChanged(null);
});

test("(R4-3) a refresh that started signed out still applies when an account signs in during it", async () => {
  await r4CleanSlate(R4_USER_A);
  lock();
  const uidState = { uid: null }; // signed out at the send
  let go;
  configureAccountKeySession({
    fetch: () => new Promise((resolve) => {
      go = () => resolve(r4Json(fixture.record));
    }),
    scheduleTimeout: testTimers.scheduleTimeout,
    cancelTimeout: testTimers.cancelTimeout,
    currentUserUid: () => uidState.uid,
  });
  const flight = refresh();
  await settle();
  uidState.uid = "user-1"; // the reader alone reaches the signing-in account; no callback, no generation
  go();
  await flight;
  await settle();
  assert.equal(getAccountKeyStatus(), "locked", "the answer still applies");
  const internals = __accountKeySessionInternals();
  assert.ok(
    internals.recordSalt !== null && b64urlEncode(internals.recordSalt) === fixture.record.salt,
    "the row is adopted for the account that signed in",
  );
  notifyAccountKeyUserChanged(null);
});

test("(R4-4) setup's refetch leaving as the first account while the reader switches adopts nothing and names the account", async () => {
  await r4CleanSlate(R4_USER_A);
  lock();
  const uidState = { uid: R4_USER_A };
  let go;
  configureAccountKeySession({
    fetch: () => new Promise((resolve) => {
      go = () => resolve(r4Json(fixture.record)); // another device created the record
    }),
    scheduleTimeout: testTimers.scheduleTimeout,
    cancelTimeout: testTimers.cancelTimeout,
    currentUserUid: () => uidState.uid,
  });
  const flight = setup(PASSPHRASE, streamRng(RNG_HEX));
  uidState.uid = R4_USER_B; // the switch inside the refetch's flight
  go();
  let error = null;
  let code = null;
  try {
    code = await flight;
  } catch (caught) {
    error = caught;
  }
  const where = "setup's refetch with the reader switching inside it";
  assert.ok(error, `${where}: setup did not resolve`);
  assert.equal(error.code, "INVALID_STATE", `${where}: INVALID_STATE`);
  assert.equal(error.userChanged, true, `${where}: the error names the changed account`);
  assert.equal(code, null, `${where}: no code came back`);
  const internals = __accountKeySessionInternals();
  assert.equal(internals.recordSalt, null, `${where}: the first user's row is not adopted`);
  assert.equal(internals.recordUpdatedAt, null, `${where}: no updated_at is held`);
  assert.equal(getAccountKeyStatus(), "unknown", `${where}: the catch leaves the tab holding nothing`);
  notifyAccountKeyUserChanged(null);
});

const R4_WINDOW_FLOWS = [
  { name: "setup", run: () => setup(PASSPHRASE, streamRng(RNG_HEX)) },
  { name: "unlock", run: () => unlock(PASSPHRASE) },
  { name: "recover", run: () => recover(fixture.material.recoveryCode, RECOVERY_PASS) },
  { name: "changePassphrase", run: () => changePassphrase(PASSPHRASE, NEW_PASSPHRASE) },
  { name: "newRecoveryCode", run: () => newRecoveryCode() },
  { name: "sealItem", run: () => sealItem(SWEEP_PLAIN, SWEEP_META) },
  { name: "openItem", run: (sealed) => openItem(sealed.container, sealed.dekWrapped) },
  {
    name: "unwrapItemDataKey",
    run: (sealed) => unwrapItemDataKey(sealed.container, sealed.dekWrapped),
  },
];

test("(R4-5) every flow started inside the window refuses and leaves the tab holding nothing", async () => {
  const sealed = await sweepFixture(); // sealed once, outside any window
  for (const flow of R4_WINDOW_FLOWS) {
    const uidState = { uid: R4_USER_A };
    const api = await r4ArmUnlocked(uidState);
    const callsBeforeFlow = api.calls.length;
    uidState.uid = R4_USER_B; // the window opens; the callback has not come
    const hook = r4CountSubtle();
    let error = null;
    let result;
    try {
      result = await flow.run(sealed);
    } catch (caught) {
      error = caught;
    } finally {
      hook.restore();
    }
    const where = `${flow.name} started at the first instant of the window`;
    assert.ok(error, `${where}: the flow did not refuse`);
    assert.equal(error.code, "INVALID_STATE", `${where}: INVALID_STATE`);
    assert.equal(error.userChanged, true, `${where}: the error names the changed account`);
    assert.equal(result, undefined, `${where}: nothing was returned`);
    assert.equal(hook.state.calls, 0, `${where}: no crypto ran — the refusal is the first statement`);
    assert.equal(api.calls.length, callsBeforeFlow, `${where}: nothing was sent`);
    await settle();
    assert.equal(getAccountKeyStatus(), "unknown", `${where}: the tab holds nothing`);
    const internals = __accountKeySessionInternals();
    assert.equal(internals.masterKey, null, `${where}: no key is held`);
    assert.equal(internals.itemWrapKey, null, `${where}: no item wrap key is held`);
    assert.equal(internals.recordSalt, null, `${where}: no record is held`);
    assert.equal(internals.recordUpdatedAt, null, `${where}: no updated_at is held`);
    notifyAccountKeyUserChanged(null);
  }
});

test("(R4-6) no false refusal: the second account's row unlocks, the same user returns, and a fresh account sets up", async () => {
  // (i) The second user's callback ran and their refresh adopted their row.
  await r4CleanSlate(R4_USER_A);
  lock();
  const uidState = { uid: R4_USER_A };
  const api = fakeFetch([{ status: 200, body: fixture.record }, { status: 200, body: userB.record }]);
  configureAccountKeySession({
    fetch: api.fetch,
    scheduleTimeout: testTimers.scheduleTimeout,
    cancelTimeout: testTimers.cancelTimeout,
    currentUserUid: () => uidState.uid,
  });
  await refresh();
  notifyAccountKeyUserChanged({ uid: R4_USER_B }); // the reset, then their own refresh
  await settle();
  await settle();
  assert.equal(getAccountKeyStatus(), "locked", "(i): the tab is locked on the second account's row");
  await unlock(USER_B_PASS); // their own passphrase opens it — not refused
  assert.equal(getAccountKeyStatus(), "unlocked", "(i): the second account's passphrase unlocks");
  lock();

  // (ii) A sign-out is not another account: the same user signing back in finds the tab.
  await r4CleanSlate(R4_USER_A);
  lock();
  const uidState2 = { uid: R4_USER_A };
  const api2 = fakeFetch([{ status: 200, body: fixture.record }]);
  configureAccountKeySession({
    fetch: api2.fetch,
    scheduleTimeout: testTimers.scheduleTimeout,
    cancelTimeout: testTimers.cancelTimeout,
    currentUserUid: () => uidState2.uid,
  });
  await refresh();
  await unlock(PASSPHRASE);
  notifyAccountKeyUserChanged(null); // sign-out: the record stays
  assert.equal(getAccountKeyStatus(), "locked", "(ii): the tab keeps the record");
  notifyAccountKeyUserChanged({ uid: R4_USER_A }); // the same user back in: no reset
  assert.equal(getAccountKeyStatus(), "locked", "(ii): the tab is as before");
  await unlock(PASSPHRASE); // not refused
  assert.equal(getAccountKeyStatus(), "unlocked", "(ii): the first account unlocks again");
  lock();

  // (iii) After the second user's reset (their row: none), a fresh account's setup is not refused.
  const uidState3 = { uid: R4_USER_B };
  const api3 = fakeFetch([
    { status: 404, body: { detail: { code: "account_key_missing" } } },
    { status: 404, body: { detail: { code: "account_key_missing" } } },
    { status: 201, echoUpdatedAt: "2026-12-17T00:30:00.000Z" },
  ]);
  configureAccountKeySession({
    fetch: api3.fetch,
    scheduleTimeout: testTimers.scheduleTimeout,
    cancelTimeout: testTimers.cancelTimeout,
    currentUserUid: () => uidState3.uid,
  });
  notifyAccountKeyUserChanged({ uid: R4_USER_B }); // a different uid: the reset, then their refresh (404 → none)
  await settle();
  await settle();
  assert.equal(getAccountKeyStatus(), "none", "(iii): the second account has no record");
  let setupError = null;
  let setupCode = null;
  try {
    setupCode = await setup(USER_B_PASS, streamRng(RNG_HEX));
  } catch (caught) {
    setupError = caught;
  }
  assert.equal(setupError, null, "(iii): a fresh account's setup is not refused");
  assert.ok(typeof setupCode === "string" && setupCode.length > 0, "(iii): setup resolved with its code");
  notifyAccountKeyUserChanged(null);
});

test("(R4-7) a 409 answered while the account changed ends with the account's sentence, not CONFLICT", async () => {
  const cases = [
    {
      name: "setup",
      armed: async () => {
        await r4CleanSlate(R4_USER_A);
        lock();
        return fakeFetch([
          { status: 404, body: { detail: { code: "account_key_missing" } } },
          { status: 404, body: { detail: { code: "account_key_missing" } } },
          { status: 409, body: { detail: { code: "account_key_conflict" } } },
        ]);
      },
      run: () => setup(PASSPHRASE, streamRng(RNG_HEX)),
      returnsCode: true,
    },
    {
      name: "recover",
      armed: async (uidState) =>
        r4ArmUnlockedWith(
          uidState,
          fakeFetch([
            { status: 200, body: fixture.record },
            { status: 409, body: { detail: { code: "account_key_conflict" } } },
          ]),
        ),
      run: () => recover(fixture.material.recoveryCode, RECOVERY_PASS),
    },
    {
      name: "changePassphrase",
      armed: async (uidState) =>
        r4ArmUnlockedWith(
          uidState,
          fakeFetch([
            { status: 200, body: fixture.record },
            { status: 409, body: { detail: { code: "account_key_conflict" } } },
          ]),
        ),
      run: () => changePassphrase(PASSPHRASE, NEW_PASSPHRASE),
    },
    {
      name: "newRecoveryCode",
      armed: async (uidState) =>
        r4ArmUnlockedWith(
          uidState,
          fakeFetch([
            { status: 200, body: fixture.record },
            { status: 409, body: { detail: { code: "account_key_conflict" } } },
          ]),
        ),
      run: () => newRecoveryCode(),
      returnsCode: true,
    },
  ];
  for (const testCase of cases) {
    const uidState = { uid: R4_USER_A };
    const api = await testCase.armed(uidState);
    // The switch lands while the PUT is on the wire, and the PUT answers 409.
    const base = api.fetch;
    api.fetch = async (path, init) => {
      if ((init?.method ?? "GET") === "PUT") {
        uidState.uid = R4_USER_B;
        api.calls.push({ path, method: "PUT", body: init?.body ? JSON.parse(init.body) : null });
        return r4Json({ detail: { code: "account_key_conflict" } }, 409);
      }
      return base(path, init);
    };
    configureAccountKeySession({
      fetch: api.fetch,
      scheduleTimeout: testTimers.scheduleTimeout,
      cancelTimeout: testTimers.cancelTimeout,
      currentUserUid: () => uidState.uid,
    });
    let error = null;
    let code = null;
    try {
      code = await testCase.run();
    } catch (caught) {
      error = caught;
    }
    const where = `${testCase.name}: the PUT answered 409 while the account changed`;
    assert.ok(error, `${where}: the flow did not resolve`);
    assert.equal(error.code, "INVALID_STATE", `${where}: the account's own sentence`);
    assert.notEqual(error.code, "CONFLICT", `${where}: not CONFLICT`);
    assert.equal(error.userChanged, true, `${where}: the error names the changed account`);
    if (testCase.returnsCode) assert.equal(code, null, `${where}: no code came back`);
    await settle();
    assert.equal(getAccountKeyStatus(), "unknown", `${where}: the tab holds nothing`);
    const internals = __accountKeySessionInternals();
    assert.equal(internals.masterKey, null, `${where}: no key is held`);
    assert.equal(internals.recordSalt, null, `${where}: no record is held`);
    const putCount = api.calls.filter((call) => call.method === "PUT").length;
    assert.equal(putCount, 1, `${where}: exactly the flow's PUT, no refresh after it`);
    notifyAccountKeyUserChanged(null);
  }
});

test("(R4-8) a stop before the PUT and 401/429 exits leave the tab holding nothing", async () => {
  // (i) A replace flow stopped before its PUT.
  {
    const uidState = { uid: R4_USER_A };
    const api = await r4ArmUnlocked(uidState);
    const hook = r4FlipAtFirstCrypto(uidState);
    let error = null;
    try {
      await changePassphrase(PASSPHRASE, NEW_PASSPHRASE);
    } catch (caught) {
      error = caught;
    } finally {
      hook.restore();
    }
    const where = "(i) a replace flow stopped before its PUT";
    assert.ok(error, `${where}: the flow did not resolve`);
    assert.equal(error.code, "INVALID_STATE", `${where}: INVALID_STATE`);
    assert.equal(error.userChanged, true, `${where}: the error names the changed account`);
    assert.equal(api.calls.filter((call) => call.method === "PUT").length, 0, `${where}: nothing was sent`);
    await settle();
    assert.equal(getAccountKeyStatus(), "unknown", `${where}: the tab holds nothing`);
    const internals = __accountKeySessionInternals();
    assert.equal(internals.masterKey, null, `${where}: no key is held`);
    assert.equal(internals.recordSalt, null, `${where}: no record is held`);
    notifyAccountKeyUserChanged(null);
  }
  // (ii) A PUT answered 401 while the account changed.
  {
    const uidState = { uid: R4_USER_A };
    const api = fakeFetch([
      { status: 200, body: fixture.record },
      { status: 401, body: { detail: { code: "unauthorized" } } },
    ]);
    await r4ArmUnlockedWith(uidState, api);
    const base = api.fetch;
    api.fetch = async (path, init) => {
      if ((init?.method ?? "GET") === "PUT") {
        uidState.uid = R4_USER_B;
        return r4Json({ detail: { code: "unauthorized" } }, 401);
      }
      return base(path, init);
    };
    configureAccountKeySession({
      fetch: api.fetch,
      scheduleTimeout: testTimers.scheduleTimeout,
      cancelTimeout: testTimers.cancelTimeout,
      currentUserUid: () => uidState.uid,
    });
    let error = null;
    try {
      await changePassphrase(PASSPHRASE, NEW_PASSPHRASE);
    } catch (caught) {
      error = caught;
    }
    const where = "(ii) the PUT answered 401 while the account changed";
    assert.ok(error, `${where}: the flow did not resolve`);
    assert.equal(error.code, "INVALID_STATE", `${where}: the account's own sentence`);
    assert.equal(error.userChanged, true, `${where}: it names the changed account`);
    await settle();
    assert.equal(getAccountKeyStatus(), "unknown", `${where}: the tab holds nothing`);
    const internals = __accountKeySessionInternals();
    assert.equal(internals.masterKey, null, `${where}: no key is held`);
    assert.equal(internals.recordSalt, null, `${where}: no record is held`);
    notifyAccountKeyUserChanged(null);
  }
  // (iii) A PUT answered 429 while the account changed.
  {
    const uidState = { uid: R4_USER_A };
    const api = fakeFetch([
      { status: 200, body: fixture.record },
      { status: 429, body: { detail: { code: "rate_limited" } } },
    ]);
    await r4ArmUnlockedWith(uidState, api);
    const base = api.fetch;
    api.fetch = async (path, init) => {
      if ((init?.method ?? "GET") === "PUT") {
        uidState.uid = R4_USER_B;
        return r4Json({ detail: { code: "rate_limited" } }, 429);
      }
      return base(path, init);
    };
    configureAccountKeySession({
      fetch: api.fetch,
      scheduleTimeout: testTimers.scheduleTimeout,
      cancelTimeout: testTimers.cancelTimeout,
      currentUserUid: () => uidState.uid,
    });
    let error = null;
    try {
      await newRecoveryCode();
    } catch (caught) {
      error = caught;
    }
    const where = "(iii) the PUT answered 429 while the account changed";
    assert.ok(error, `${where}: the flow did not resolve`);
    assert.equal(error.code, "INVALID_STATE", `${where}: the account's own sentence`);
    assert.equal(error.userChanged, true, `${where}: it names the changed account`);
    await settle();
    assert.equal(getAccountKeyStatus(), "unknown", `${where}: the tab holds nothing`);
    const internals = __accountKeySessionInternals();
    assert.equal(internals.masterKey, null, `${where}: no key is held`);
    assert.equal(internals.recordSalt, null, `${where}: no record is held`);
    notifyAccountKeyUserChanged(null);
  }
});

test("(R4-9) the guard's assert leaves nothing held on a hit", async () => {
  const uidState = { uid: R4_USER_A };
  await r4ArmUnlocked(uidState);
  const guard = captureAccountKeyGuard(); // no window yet: binds to the reader's account
  uidState.uid = R4_USER_B; // the switch, before any callback
  let error = null;
  try {
    assertAccountKeyGuard(guard);
  } catch (caught) {
    error = caught;
  }
  const where = "the guard captured before the switch, asserted after it";
  assert.ok(error, `${where}: the assert did not throw`);
  assert.equal(error.code, "INVALID_STATE", `${where}: INVALID_STATE`);
  assert.equal(error.userChanged, true, `${where}: the error names the changed account`);
  assert.equal(getAccountKeyStatus(), "unknown", `${where}: the tab holds nothing`);
  const internals = __accountKeySessionInternals();
  assert.equal(internals.masterKey, null, `${where}: no key is held`);
  assert.equal(internals.recordSalt, null, `${where}: no record is held`);
  notifyAccountKeyUserChanged(null);
});

test("(R4-9b) after a reset, a guard of before the reset refuses, also when the first account is signed in again", async () => {
  const uidState = { uid: R4_USER_A };
  await r4ArmUnlocked(uidState);
  const first = captureAccountKeyGuard();
  const second = captureAccountKeyGuard();
  const named = (error) => error instanceof AccountKeyError && error.code === "INVALID_STATE" && error.userChanged === true;
  uidState.uid = R4_USER_B; // the switch, before any callback
  assert.throws(() => assertAccountKeyGuard(first), named, "the first assert resets the tab");
  uidState.uid = R4_USER_A; // back again, and still no callback: the reader alone shows no move
  assert.throws(() => assertAccountKeyGuard(second), named, "the reset is a change of the account for every guard of before it");
  assertAccountKeyGuard(captureAccountKeyGuard()); // a new guard is of the account signed in now
  notifyAccountKeyUserChanged(null);
});

test("(R4-9c) the shared reset raises both generations before it locks and clears", () => {
  // Read from the source: every flow that compares the page generation compares
  // the user generation too. With the app's reader, which only answers the uid,
  // no flow is known to show that only the first is missing. A reader that
  // resets the tab while a flow reads the uid can show it.
  const source = readFileSync(new URL("./account-key-session.ts", import.meta.url), "utf8");
  const start = source.indexOf("\nfunction resetForAccountChange(): void {");
  assert.ok(start >= 0, "the reset is found");
  const lines = source.slice(start, source.indexOf("\n}\n", start)).split("\n").map((line) => line.trim());
  const lockAt = lines.indexOf("lock();");
  assert.ok(lockAt > 0, "the reset locks");
  for (const raise of ["pageGeneration += 1;", "userGeneration += 1;"]) {
    const at = lines.indexOf(raise);
    assert.ok(at > 0 && at < lockAt, `the reset has the line "${raise}" before lock()`);
  }
});

test("(R4-11) every flow refuses at its first statement, and Copy link asserts before it builds the link", () => {
  const sessionSource = readFileSync(new URL("./account-key-session.ts", import.meta.url), "utf8");
  const flows = [
    "setup",
    "unlock",
    "recover",
    "changePassphrase",
    "newRecoveryCode",
    "sealItem",
    "openItem",
    "unwrapItemDataKey",
  ];
  for (const name of flows) {
    const start = sessionSource.indexOf(`export async function ${name}(`);
    assert.ok(start >= 0, `${name}: the flow is found`);
    const body = sessionSource.slice(start, sessionSource.indexOf("\n}\n", start));
    // The refusal stands immediately after the body's opening brace: the first
    // statement, before any status check.
    assert.ok(
      body.includes("{\n  refuseIfHoldingAnotherAccount();"),
      `${name}: the refusal is the first statement`,
    );
  }
  const refreshStart = sessionSource.indexOf("export async function refresh(");
  const refreshBody = sessionSource.slice(refreshStart, sessionSource.indexOf("\n}\n", refreshStart));
  assert.ok(
    !refreshBody.includes("refuseIfHoldingAnotherAccount"),
    "refresh has no refusal line: it is the flow that corrects the tab",
  );
  // Copy link: the assert stands right after the unwrap, with no await before withKeyFragment.
  const copySource = readFileSync(new URL("./copy-encrypted-link.ts", import.meta.url), "utf8");
  const unwrapLine = "dataKey = await deps.session.unwrapItemDataKey(container, dekWrapped);";
  const unwrapAt = copySource.indexOf(unwrapLine);
  assert.ok(unwrapAt >= 0, "the unwrap is found");
  const tail = copySource.slice(unwrapAt);
  const assertLine = "deps.session.assertAccountKeyGuard(guard);";
  const assertAt = tail.indexOf(assertLine);
  assert.ok(assertAt > unwrapLine.length, "the assert stands after the unwrap");
  assert.ok(!/\bawait\b/.test(tail.slice(unwrapLine.length, assertAt)), "no await between the unwrap and the assert");
  const withKeyAt = tail.indexOf("withKeyFragment");
  assert.ok(withKeyAt > assertAt, "the assert stands before the link is built");
  assert.ok(
    !/\bawait\b/.test(tail.slice(assertAt + assertLine.length, withKeyAt)),
    "no await between the assert and withKeyFragment",
  );
});

test("(R4-12) setup from a locked tab whose reader switches during the refetch: the account's sentence, nothing held, not EXISTS", async () => {
  const uidState = { uid: R4_USER_A };
  await r4ArmUnlocked(uidState);
  lock(); // the tab is locked on the first account's row
  assert.equal(getAccountKeyStatus(), "locked", "the tab starts locked on the fixture row");
  // The gated refetch: one pending request, released by hand.
  const requests = [];
  let go;
  configureAccountKeySession({
    fetch: (path, init) =>
      new Promise((resolve) => {
        requests.push({ path, method: init?.method ?? "GET" });
        go = () => resolve(r4Json(fixture.record));
      }),
    scheduleTimeout: testTimers.scheduleTimeout,
    cancelTimeout: testTimers.cancelTimeout,
    currentUserUid: () => uidState.uid,
  });
  const flight = setup(PASSPHRASE, streamRng(RNG_HEX)); // the first statement passes: the tab holds user-a's own row
  uidState.uid = R4_USER_B; // the switch, inside the refetch's flight
  go();
  let error = null;
  let code = null;
  try {
    code = await flight;
  } catch (caught) {
    error = caught;
  }
  const where = "setup from locked with the reader switching inside the refetch";
  assert.ok(error, `${where}: setup did not resolve`);
  assert.equal(error.code, "INVALID_STATE", `${where}: INVALID_STATE`);
  assert.notEqual(error.code, "EXISTS", `${where}: not EXISTS`);
  assert.equal(error.userChanged, true, `${where}: the error names the changed account`);
  assert.equal(code, null, `${where}: no code came back`);
  assert.deepEqual(requests, [{ path: "/api/account/key", method: "GET" }], `${where}: exactly the refetch GET, no PUT`);
  assert.equal(getAccountKeyStatus(), "unknown", `${where}: the tab is left holding nothing`);
  const internals = __accountKeySessionInternals();
  assert.equal(internals.masterKey, null, `${where}: no master key is held`);
  assert.equal(internals.itemWrapKey, null, `${where}: no item wrap key is held`);
  assert.equal(internals.recordSalt, null, `${where}: no record is held`);
  assert.equal(internals.recordUpdatedAt, null, `${where}: no updated_at is held`);
  notifyAccountKeyUserChanged(null);
});

test("(R4-13) every reset on a late exit runs only while the callback has not come", () => {
  const source = readFileSync(new URL("./account-key-session.ts", import.meta.url), "utf8");
  const callLines = source.split("\n").filter((line) => line.includes("resetForAccountChange();"));
  // The counts, pinned: at this head 20 calls in all — 19 guarded by the
  // callback's generation (every flow's late exit, and the CONFLICT branch's
  // own helper), and the one bare call inside the flow-start refusal, which
  // never runs on a late exit.
  assert.equal(callLines.length, 20, "20 reset calls in all");
  const bare = callLines.filter((line) => line === "  resetForAccountChange();");
  assert.equal(bare.length, 1, "exactly one bare call");
  const guarded = callLines.filter((line) =>
    /^\s*if \(!userMovedDuring\((user|guard\.user)\)\) resetForAccountChange\(\);$/.test(line),
  );
  assert.equal(guarded.length, 19, "19 guarded calls");
  assert.equal(
    callLines.length,
    bare.length + guarded.length,
    "every reset call is the refusal's own bare call or a guarded late exit",
  );
  // The bare call is the refusal's own: the line right after its early return.
  const lines = source.split("\n");
  const earlyReturn = lines.indexOf("  if (!holdsAnotherAccount()) return;");
  assert.ok(earlyReturn >= 0, "the refusal's early return is found");
  assert.equal(lines[earlyReturn + 1], "  resetForAccountChange();", "the bare reset is the refusal's own");
});

// --- review round 5 (security, Low): the CONFLICT branch's own refresh is held to the account ---

/**
 * The gated API for this round: the PUT answers 409 with no move, setup's own
 * refetch GET answers 404, and every further GET is held for the test to
 * release — answered, or lost in transport. Every request is recorded with the
 * account the reader answered as it left. `held(n)` resolves when the n-th GET
 * is held, however long the flow's key derivation takes to get there.
 */
function r5GatedApi(uidState, { setupRefetch = false } = {}) {
  const calls = [];
  const pending = [];
  const waiters = [];
  let gets = 0;
  const fetch = async (path, init) => {
    const method = init?.method ?? "GET";
    calls.push({ path, method, uid: uidState.uid, body: init?.body ? JSON.parse(init.body) : null });
    if (method === "PUT") return r4Json({ detail: { code: "account_key_conflict" } }, 409);
    gets += 1;
    if (setupRefetch && gets === 1) return r4Json({ detail: { code: "account_key_missing" } }, 404);
    return new Promise((resolve, reject) => {
      pending.push({ resolve, reject });
      for (const waiter of waiters) if (pending.length >= waiter.n) waiter.resolve();
    });
  };
  return {
    fetch,
    calls,
    pending,
    held: (n) =>
      new Promise((resolve) => {
        if (pending.length >= n) resolve();
        else waiters.push({ n, resolve });
      }),
    answer: (index, body, status = 200) => pending[index].resolve(r4Json(body, status)),
    lose: (index) => pending[index].reject(new TypeError("Failed to fetch")),
  };
}

/**
 * Waits for the n-th held GET itself, never for an amount of time: the flow
 * derives its keys off-thread first, and how long that takes is the machine's
 * business. A flow that ends without reaching the GET fails here at once.
 */
async function r5WaitHeld(api, n, flight) {
  await Promise.race([api.held(n), flight]);
  assert.ok(api.pending.length >= n, `the flow reached ${n} held GET(s)`);
}

/**
 * The five flows with a CONFLICT branch. Each arms the world of its start (the
 * callback's memory is left on user-a by the clean slate), runs to the 409, and
 * holds the branch's own refresh GET. `still` pins what the branch did with no
 * move, measured at 93c38f6 — this round changes nothing without one.
 */
const R5_CONFLICT_FLOWS = [
  {
    name: "setup (from none)",
    armed: async () => {
      await r4CleanSlate(R4_USER_A);
      lock();
      return { setupRefetch: true };
    },
    run: () => setup(PASSPHRASE, streamRng(RNG_HEX)),
    returnsCode: true,
    heldAnswer: null, // 404: the first account has no row in this world
    still: {
      answered: { code: "CONFLICT", status: "none", keys: "null", salt: null, updatedAt: null },
      lost: { code: "NETWORK", status: "none", keys: "null", salt: null, updatedAt: null },
    },
  },
  {
    name: "recover (from locked)",
    armed: async (uidState) => {
      await r4CleanSlate(R4_USER_A); // the callback's memory back on user-a: the later callback is a real one
      await r4ArmUnlocked(uidState);
      lock();
      return {};
    },
    run: () => recover(fixture.material.recoveryCode, RECOVERY_PASS),
    heldAnswer: fixture.record,
    still: {
      answered: { code: "CONFLICT", status: "locked", keys: "null", salt: "own", updatedAt: "2026-12-15T12:00:00.000Z" },
      lost: { code: "NETWORK", status: "locked", keys: "null", salt: "own", updatedAt: "2026-12-15T12:00:00.000Z" },
    },
  },
  {
    name: "recover (from unlocked)",
    armed: async (uidState) => {
      await r4CleanSlate(R4_USER_A);
      return r4ArmUnlocked(uidState);
    },
    run: () => recover(fixture.material.recoveryCode, RECOVERY_PASS),
    heldAnswer: fixture.record,
    still: {
      answered: { code: "CONFLICT", status: "unlocked", keys: "HELD", salt: "own", updatedAt: "2026-12-15T12:00:00.000Z" },
      lost: { code: "NETWORK", status: "unlocked", keys: "HELD", salt: "own", updatedAt: "2026-12-15T12:00:00.000Z" },
    },
  },
  {
    name: "changePassphrase",
    armed: async (uidState) => {
      await r4CleanSlate(R4_USER_A);
      return r4ArmUnlocked(uidState);
    },
    run: () => changePassphrase(PASSPHRASE, NEW_PASSPHRASE),
    heldAnswer: fixture.record,
    still: {
      answered: { code: "CONFLICT", status: "unlocked", keys: "HELD", salt: "own", updatedAt: "2026-12-15T12:00:00.000Z" },
      lost: { code: "NETWORK", status: "unlocked", keys: "HELD", salt: "own", updatedAt: "2026-12-15T12:00:00.000Z" },
    },
  },
  {
    name: "newRecoveryCode",
    armed: async (uidState) => {
      await r4CleanSlate(R4_USER_A);
      return r4ArmUnlocked(uidState);
    },
    run: () => newRecoveryCode(),
    returnsCode: true,
    heldAnswer: fixture.record,
    still: {
      answered: { code: "CONFLICT", status: "unlocked", keys: "HELD", salt: "own", updatedAt: "2026-12-15T12:00:00.000Z" },
      lost: { code: "NETWORK", status: "unlocked", keys: "HELD", salt: "own", updatedAt: "2026-12-15T12:00:00.000Z" },
    },
  },
];

/**
 * Runs one flow to its 409, then holds the CONFLICT branch's own refresh GET
 * and delivers the account move while it is in flight: `move` "reader" flips
 * the uid reader alone (the callback has not come), "callback" raises the
 * callback (its reset and its own refresh), "none" moves nothing. The held GET
 * is then released — answered with the first account's row, or lost — and the
 * outcome and the calls come back.
 */
async function r5RunConflictRound(testCase, { move, lost }) {
  const uidState = { uid: R4_USER_A };
  const opts = await testCase.armed(uidState);
  const api = r5GatedApi(uidState, opts);
  configureAccountKeySession({
    fetch: api.fetch,
    scheduleTimeout: testTimers.scheduleTimeout,
    cancelTimeout: testTimers.cancelTimeout,
    currentUserUid: () => uidState.uid,
  });
  const flight = testCase
    .run()
    .then((value) => ({ resolved: value }))
    .catch((caught) => ({ rejected: caught }));
  await r5WaitHeld(api, 1, flight);
  const puts = api.calls.filter((entry) => entry.method === "PUT");
  assert.equal(puts.length, 1, `${testCase.name}: the flow's PUT went out`);
  assert.equal(puts[0].uid, R4_USER_A, `${testCase.name}: the PUT left as the first account`);
  if (move === "reader") {
    uidState.uid = R4_USER_B; // the SDK switched; the callback has not come
  } else if (move === "callback") {
    notifyAccountKeyUserChanged({ uid: R4_USER_B }); // the callback: its reset, then its own refresh
    await settle();
    assert.equal(api.pending.length, 2, `${testCase.name}: the callback's own refresh is in flight`);
  }
  if (lost) api.lose(0);
  else if (testCase.heldAnswer === null) api.answer(0, { detail: { code: "account_key_missing" } }, 404);
  else api.answer(0, testCase.heldAnswer);
  const outcome = await flight;
  await settle();
  await settle();
  return { api, uidState, outcome };
}

/** The round's assertions shared by the move rows: the account's sentence, nothing held, one PUT. */
async function r5AssertAccountSentence(testCase, move, lost, { api, outcome }) {
  const where = `${testCase.name} (${move === "reader" ? "the reader alone" : "the callback"}, ${
    lost ? "the refresh lost" : "the refresh answered"
  })`;
  const error = outcome.rejected ?? null;
  assert.ok(error, `${where}: the flow did not resolve`);
  assert.equal(error.code, "INVALID_STATE", `${where}: INVALID_STATE`);
  assert.notEqual(error.code, "CONFLICT", `${where}: not CONFLICT`);
  assert.equal(error.userChanged, true, `${where}: the error names the changed account`);
  if (testCase.returnsCode) assert.equal(outcome.resolved, undefined, `${where}: no code came back`);
  assert.equal(getAccountKeyStatus(), "unknown", `${where}: the tab holds nothing`);
  const internals = __accountKeySessionInternals();
  assert.equal(internals.masterKey, null, `${where}: no key is held`);
  assert.equal(internals.itemWrapKey, null, `${where}: no item wrap key is held`);
  assert.equal(internals.recordSalt, null, `${where}: no record is held`);
  assert.equal(internals.recordUpdatedAt, null, `${where}: no updated_at is held`);
  const puts = api.calls.filter((entry) => entry.method === "PUT");
  assert.equal(puts.length, 1, `${where}: exactly one PUT, none after the move`);
  assert.equal(puts[0].uid, R4_USER_A, `${where}: the PUT left as the first account`);
  // The callback, when it comes (it already has in the callback rows), leaves
  // the tab holding the second account's own record — never the first's.
  if (move === "reader") {
    notifyAccountKeyUserChanged({ uid: R4_USER_B });
    await settle();
  }
  assert.equal(api.pending.length, 2, `${where}: the callback's own refresh is the second held GET`);
  api.answer(1, userB.record);
  await settle();
  await settle();
  assert.equal(getAccountKeyStatus(), "locked", `${where}: the callback's own tab`);
  const after = __accountKeySessionInternals();
  assert.ok(
    after.recordSalt !== null && b64urlEncode(after.recordSalt) === userB.record.salt,
    `${where}: the second account's own record is the one held`,
  );
  notifyAccountKeyUserChanged(null);
}

test("(R4-14) the CONFLICT branch's refresh runs through the account-checked helper, at four call sites", () => {
  const source = readFileSync(new URL("./account-key-session.ts", import.meta.url), "utf8");
  const lines = source.split("\n");

  // The helper, defined once.
  const def = "async function refreshAfterConflict(user: number, startedUid: string | null): Promise<void> {";
  const defAt = lines.indexOf(def);
  assert.ok(defAt >= 0, "the helper is defined");
  assert.equal(lines.indexOf(def, defAt + 1), -1, "the helper is defined once");
  const bodyEnd = lines.indexOf("}", defAt);
  const body = lines.slice(defAt + 1, bodyEnd);
  const at = (needle) => {
    const found = body.findIndex((line) => line.includes(needle));
    assert.ok(found >= 0, `the helper holds ${JSON.stringify(needle)}`);
    return found;
  };
  const tryAt = at("try {");
  const refreshAt = at("await refresh();");
  const catchAt = at("} catch (");
  const checkAt = at("if (accountMovedDuring(user, startedUid)) {");
  const resetAt = at("if (!userMovedDuring(user)) resetForAccountChange();");
  const throwAt = at('throw new AccountKeyError("INVALID_STATE", { userChanged: true });');
  const rethrowAt = at("if (failure !== null) throw failure.reason;");
  assert.equal(
    body.filter((line) => line.includes("await refresh();")).length,
    1,
    "the helper refreshes exactly once",
  );
  assert.ok(
    tryAt < refreshAt &&
      refreshAt < catchAt &&
      catchAt < checkAt &&
      checkAt < resetAt &&
      resetAt < throwAt &&
      throwAt < rethrowAt,
    "the body's order: the refresh inside the try, the catch, then the check, its guarded reset and the throw, the rethrow last",
  );
  assert.ok(
    !body.slice(checkAt, throwAt).some((line) => line.includes("await")),
    "no await sits between the check and the throw",
  );
  assert.ok(
    body.slice(rethrowAt + 1).every((line) => line.trim() === "" || line.trim() === "}"),
    "the rethrow is the helper's last statement",
  );

  // The four call sites, each between the branch's condition and its throw.
  const call = "await refreshAfterConflict(user, startedUid);";
  const callAts = lines.reduce((all, line, index) => (line.includes(call) ? [...all, index] : all), []);
  assert.equal(callAts.length, 4, "four call sites");
  for (const callAt of callAts) {
    const branchAt = [callAt - 1, callAt - 2].find((index) =>
      (lines[index] ?? "").includes('error.code === "CONFLICT") {'),
    );
    assert.ok(branchAt !== undefined, `the call at line ${callAt + 1}: stands after the CONFLICT condition`);
    assert.ok((lines[callAt + 1] ?? "").includes("throw"), `the call at line ${callAt + 1}: the branch's throw follows`);
  }

  // The plain refresh keeps exactly its other four calls.
  assert.equal(
    lines.filter((line) => line.includes("await refresh();")).length,
    4,
    "four plain refresh calls: the callback's two, setup's refetch, the helper's",
  );
});

test("(R4-15) a 409 with no move, the account moving during the branch's refresh: the account's sentence, nothing held", async () => {
  for (const testCase of R5_CONFLICT_FLOWS) {
    for (const move of ["reader", "callback"]) {
      const round = await r5RunConflictRound(testCase, { move, lost: false });
      await r5AssertAccountSentence(testCase, move, false, round);
    }
  }
});

test("(R4-16) the same, the branch's refresh lost in transport: the account's sentence, nothing held", async () => {
  for (const testCase of R5_CONFLICT_FLOWS) {
    for (const move of ["reader", "callback"]) {
      const round = await r5RunConflictRound(testCase, { move, lost: true });
      await r5AssertAccountSentence(testCase, move, true, round);
    }
  }
});

test("(R4-17) the controls: a 409 with no move ends as 93c38f6 ended it", async () => {
  for (const testCase of R5_CONFLICT_FLOWS) {
    for (const lost of [false, true]) {
      const still = lost ? testCase.still.lost : testCase.still.answered;
      const { outcome } = await r5RunConflictRound(testCase, { move: "none", lost });
      const where = `${testCase.name} (${lost ? "the refresh lost" : "the refresh answered"}), no move`;
      const error = outcome.rejected ?? null;
      assert.ok(error, `${where}: the flow did not resolve`);
      assert.equal(error.code, still.code, `${where}: ${still.code}`);
      assert.equal(getAccountKeyStatus(), still.status, `${where}: the status is the head's`);
      const internals = __accountKeySessionInternals();
      if (still.keys === "null") assert.equal(internals.masterKey, null, `${where}: no key is held`);
      else assert.notEqual(internals.masterKey, null, `${where}: the keys are held as at the head`);
      if (still.salt === null) {
        assert.equal(internals.recordSalt, null, `${where}: no record is held`);
        assert.equal(internals.recordUpdatedAt, null, `${where}: no updated_at is held`);
      } else {
        assert.ok(
          internals.recordSalt !== null && b64urlEncode(internals.recordSalt) === fixture.record.salt,
          `${where}: the tab's own record is the one held`,
        );
        assert.equal(internals.recordUpdatedAt, still.updatedAt, `${where}: the updated_at is the head's`);
      }
      notifyAccountKeyUserChanged(null);
    }
  }
});
