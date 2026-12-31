// The app adapters over the real account key session, under Node: one setup
// for the whole file (each setup runs PBKDF2 at 600,000 rounds), a fake
// fetch, and injectable auto-lock timers.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import {
  AccountKeyError,
  configureAccountKeySession,
  getAccountKeyStatus,
  lock,
  setup,
} from "../account-key-session.ts";
import { createAppVaultCrypto, createAppSyncSession } from "./app-adapters.ts";
import { streamRng } from "../crypto/test-support.mjs";

const PASSPHRASE = "granite harbor vinyl kettle";
const RNG_HEX = Array.from(crypto.getRandomValues(new Uint8Array(256)))
  .map((byte) => byte.toString(16).padStart(2, "0"))
  .join("");
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function fakeTimers() {
  let now = 0;
  let nextId = 1;
  const pending = new Map();
  return {
    scheduleTimeout(fn, ms) {
      const id = nextId++;
      pending.set(id, { fn, at: now + ms });
      return id;
    },
    cancelTimeout(id) {
      pending.delete(id);
    },
  };
}

const account = { record: null };
function sessionFetch() {
  return async (path, init) => {
    if (path.includes("/api/account/key")) {
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "PUT") {
        const stored = JSON.parse(init.body);
        delete stored.prev_updated_at;
        account.record = { ...stored, updated_at: "2026-12-18T06:00:00.000Z" };
        return new Response(JSON.stringify(account.record), { status: 201, headers: { "Content-Type": "application/json" } });
      }
      if (account.record === null) {
        return new Response(JSON.stringify({ detail: { code: "account_key_missing" } }), { status: 404, headers: { "Content-Type": "application/json" } });
      }
      return new Response(JSON.stringify(account.record), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response("{}", { status: 404, headers: { "Content-Type": "application/json" } });
  };
}

const timers = fakeTimers();
configureAccountKeySession({ fetch: sessionFetch(), scheduleTimeout: timers.scheduleTimeout, cancelTimeout: timers.cancelTimeout });
await setup(PASSPHRASE, streamRng(RNG_HEX));
assert.equal(getAccountKeyStatus(), "unlocked", "the one setup unlocked the session");

after(() => {
  lock();
});

test("A1: seal then open through the adapter gives back the plaintext; dekWrapped is 80 base64url characters", async () => {
  const crypto = createAppVaultCrypto();
  const plaintext = encoder.encode("---\npath: a.md\ndx-save-count: 1\n---\nhello note\n");
  const sealed = await crypto.seal(plaintext, { v: 1, name: "a.md", mime: "text/markdown", kind: "text" });
  assert.equal(typeof sealed.dekWrapped, "string");
  assert.match(sealed.dekWrapped, /^[A-Za-z0-9_-]{80}$/, "the transport accepts this dekWrapped form");
  const opened = await crypto.open(sealed.blob, sealed.dekWrapped);
  assert.equal(decoder.decode(opened.plaintext), decoder.decode(plaintext));
  assert.equal(opened.meta.v, 1);
  assert.equal(opened.meta.name, "a.md");
  assert.equal(opened.meta.kind, "text");
});

test("A2: after lock() open throws INVALID_STATE and isUnlocked() is false", async () => {
  lock();
  const crypto = createAppVaultCrypto();
  const session = createAppSyncSession("uid-a");
  await assert.rejects(
    crypto.open(new Uint8Array(64), "A".repeat(80)),
    (error) => error instanceof AccountKeyError && error.code === "INVALID_STATE",
  );
  assert.equal(session.isUnlocked(), false);
  assert.equal(getAccountKeyStatus(), "locked");
});
