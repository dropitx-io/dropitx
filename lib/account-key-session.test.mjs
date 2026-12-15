// The account key session, under Node: a fake fetch (capturing every request body)
// and injectable timers. The assertions named "the setup body …" and "the replace
// bodies …" are the no-secret-on-the-wire guards the brief asks to be able to name.
import { test, after } from "node:test";
import assert from "node:assert/strict";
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
  notifyAccountKeyActivity,
  notifyAccountKeyPageHidden,
  getAccountKeyStatus,
  getAccountKeySnapshot,
  subscribe,
  __accountKeySessionInternals,
  AccountKeyError,
} from "./account-key-session.ts";
import {
  createAccount,
  PBKDF2_ITERATIONS,
  b64urlEncode,
  rewrapAccountPassphrase,
  CryptoError,
} from "./crypto/index.ts";
import { streamRng } from "./crypto/test-support.mjs";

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
    return new Response(JSON.stringify(responseBody), {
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
