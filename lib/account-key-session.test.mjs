// The account key session, under Node: a fake fetch (capturing every request body)
// and injectable timers. The assertions named "the setup body …" and "the replace
// bodies …" are the no-secret-on-the-wire guards the brief asks to be able to name.
import { test } from "node:test";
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
  CryptoError,
} from "./crypto/index.ts";
import { streamRng } from "./crypto/test-support.mjs";

const PASSPHRASE = "granite harbor vinyl kettle";
const NEW_PASSPHRASE = "quartz elm drift moose";
const RECOVERY_PASS = "orchid lantern cedar drake";
const RNG_HEX = Array.from(crypto.getRandomValues(new Uint8Array(256)))
  .map((b) => b.toString(16).padStart(2, "0"))
  .join("");

/** A queue-driven fetch: each entry answers one call; `echoUpdatedAt` makes a PUT answer the stored row. */
function fakeFetch(responses) {
  const calls = [];
  let index = 0;
  const fn = async (path, init) => {
    const entry = responses[Math.min(index, responses.length - 1)];
    index += 1;
    const body = init?.body ? JSON.parse(init.body) : null;
    calls.push({ path, method: init?.method ?? "GET", body });
    let responseBody = entry.body ?? {};
    if (entry.echoUpdatedAt) {
      const stored = { ...body };
      delete stored.prev_updated_at;
      responseBody = { ...stored, updated_at: entry.echoUpdatedAt };
    }
    return new Response(JSON.stringify(responseBody), {
      status: entry.status,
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

test("refresh maps a 404 to none and a record to locked", async () => {
  const api = fakeFetch([{ status: 404, body: { detail: { code: "account_key_missing" } } }, { status: 200, body: fixture.record }]);
  configureAccountKeySession({ fetch: api.fetch });
  await refresh();
  assert.equal(getAccountKeyStatus(), "none");
  await refresh();
  assert.equal(getAccountKeyStatus(), "locked");
  assert.equal(getAccountKeySnapshot().status, "locked");
});

test("setup sends exactly the five public fields, no prev_updated_at, and no secret", async () => {
  lock(); // a prior test may have left keys in memory
  const api = fakeFetch([{ status: 404, body: { detail: { code: "account_key_missing" } } }, { status: 201, echoUpdatedAt: "2026-12-15T12:01:00.000Z" }]);
  configureAccountKeySession({ fetch: api.fetch });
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
  configureAccountKeySession({ fetch: api.fetch });
  await assert.rejects(setup(PASSPHRASE), (error) => error instanceof AccountKeyError && error.code === "EXISTS");
  assert.equal(api.calls.filter((call) => call.method === "PUT").length, 0, "no PUT when a record already exists");
  assert.equal(api.calls.length, 1, "only the refetch GET was sent");
});

test("setup refuses a passphrase below the product minimum with a policy error", async () => {
  lock();
  const api = fakeFetch([{ status: 404, body: { detail: { code: "account_key_missing" } } }]);
  configureAccountKeySession({ fetch: api.fetch });
  await assert.rejects(
    setup("qz7xk92vbwe"), // 11 code points
    (error) => error instanceof AccountKeyError && error.code === "POLICY" && error.policy?.reason === "too_short",
  );
  assert.equal(api.calls.filter((call) => call.method === "PUT").length, 0);
});

test("unlock with a wrong passphrase keeps locked and throws WRONG_PASSPHRASE", async () => {
  lock();
  const api = fakeFetch([{ status: 200, body: fixture.record }]);
  configureAccountKeySession({ fetch: api.fetch });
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
  configureAccountKeySession({ fetch: api.fetch });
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
  configureAccountKeySession({ fetch: api.fetch });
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
  configureAccountKeySession({ fetch: api.fetch });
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
  configureAccountKeySession({ fetch: api.fetch });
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
  configureAccountKeySession({ fetch: api.fetch });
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
  configureAccountKeySession({ fetch: api.fetch });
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
  configureAccountKeySession({ fetch: api.fetch });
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
