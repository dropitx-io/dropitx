// The vault client (brief section 7): the real account key session under
// Node (one setup, one unlock for the whole file), the fake vault server
// through its fetch, the memory store (K1 to K5), then the IndexedDB store
// over fake-indexeddb (K6, K7). The run order is K1, K2, K3, K6 to K10, K4,
// K11 to K13, K5: K5's account move leaves the tab locked, so it runs last,
// and the numbers are not the run order.
import "fake-indexeddb/auto";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import {
  configureAccountKeySession,
  lock,
  setup,
  unlock,
  getAccountKeyStatus,
  notifyAccountKeyPageHidden,
  refresh,
} from "../account-key-session.ts";
import { createFakeVaultServer } from "./testing/fake-vault-server.ts";
import { createMemoryVaultStore } from "./memory-store.ts";
import { openVaultStore } from "./indexeddb-store.ts";
import { openVaultClient } from "./client.ts";
import { createAppVaultCrypto } from "./app-adapters.ts";
import { utf8Encode } from "../crypto/bytes.ts";
import { streamRng } from "../crypto/test-support.mjs";

const UID = "client-test-uid";
const PASSPHRASE = "granite harbor vinyl kettle";
const RNG_HEX = Array.from(crypto.getRandomValues(new Uint8Array(256)))
  .map((byte) => byte.toString(16).padStart(2, "0"))
  .join("");

// --- the account key session -------------------------------------------------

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
// The uid reader is a mutable binding, so a test can move the account the way
// the auth SDK does.
let readerUid = UID;
configureAccountKeySession({
  fetch: sessionFetch(),
  scheduleTimeout: timers.scheduleTimeout,
  cancelTimeout: timers.cancelTimeout,
  currentUserUid: () => readerUid,
});
await setup(PASSPHRASE, streamRng(RNG_HEX));
assert.equal(getAccountKeyStatus(), "unlocked", "the one setup unlocked the session");

after(() => {
  lock();
});

// --- helpers -----------------------------------------------------------------

function note(path, bodyLines, { title, tags, count = 1 } = {}) {
  const lines = ["---", `path: ${path}`];
  if (title !== undefined) lines.push(`title: ${title}`);
  if (tags !== undefined) lines.push(`tags: [${tags.join(", ")}]`);
  lines.push(`dx-save-count: ${count}`, "---", ...bodyLines);
  return lines.join("\n") + "\n";
}

/** A client over the given store and a fresh fake server, with a hand-turned clock. */
async function makeClient(store, server, clock) {
  return openVaultClient({ uid: UID, currentUid: () => UID, store, fetchFn: (path, init) => server.fetch(path, init), now: () => clock.value });
}

// The state the numbered tests share; node:test runs them in order.
const shared = {};

test("K1: createVault(\"Work\"); vaults() answers the name Work", async () => {
  const clock = { value: 1_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const client = await makeClient(createMemoryVaultStore(), server, clock);
  const made = await client.engine.createVault("Work");
  assert.ok(made.ok, JSON.stringify(made));
  shared.server = server;
  shared.clock = clock;
  shared.client = client;
  shared.vaultId = made.value.id;
  const vaults = await client.vaults();
  assert.ok(vaults.ok, JSON.stringify(vaults));
  assert.equal(vaults.value.length, 1);
  assert.equal(vaults.value[0].name, "Work");
  assert.equal(vaults.value[0].nameUnreadable, false);
  assert.equal(vaults.value[0].goneOnServer, false);
  assert.equal(vaults.value[0].items, 0);
});

test("K2: notes() shows path, title and tags of a pending note; noteText answers the text", async () => {
  const made = await shared.client.engine.createNote(shared.vaultId, note("plan.md", ["body line one"], { title: "My Plan", tags: ["work", "urgent"] }));
  assert.ok(made.ok, JSON.stringify(made));
  shared.noteId = made.value.id;
  const notes = await shared.client.notes(shared.vaultId);
  assert.ok(notes.ok, JSON.stringify(notes));
  assert.equal(notes.value.length, 1);
  const view = notes.value[0];
  assert.equal(view.id, shared.noteId);
  assert.equal(view.path, "plan.md");
  assert.equal(view.title, "My Plan");
  assert.deepEqual([...view.tags].sort(), ["urgent", "work"]);
  assert.equal(view.pending, true);
  assert.equal(view.pendingDelete, false);
  assert.equal(view.unreadable, false);
  assert.deepEqual(view.problems, []);
  const text = await shared.client.noteText(shared.vaultId, shared.noteId);
  assert.ok(text.ok, JSON.stringify(text));
  assert.ok(!("code" in text.value), "the note is found");
  assert.ok(text.value.text.includes("body line one"));
  assert.equal(text.value.path, "plan.md");
  assert.equal(text.value.title, "My Plan");
  assert.equal(text.value.pending, true);
  assert.equal(text.value.unreadable, false);
  const missing = await shared.client.noteText(shared.vaultId, "no-such-id");
  assert.ok(missing.ok);
  assert.deepEqual(missing.value, { code: "not-found" });
});

test("K3: after syncVault the note is not pending; a second client sees it after its own sync", async () => {
  const sync = await shared.client.engine.syncVault(shared.vaultId);
  assert.ok(sync.ok, JSON.stringify(sync));
  const notes = await shared.client.notes(shared.vaultId);
  assert.ok(notes.ok);
  assert.equal(notes.value[0].pending, false);
  const client2 = await makeClient(createMemoryVaultStore(), shared.server, shared.clock);
  shared.client2 = client2;
  const list = await client2.engine.syncVaultList();
  assert.ok(list.ok, JSON.stringify(list));
  const sync2 = await client2.engine.syncVault(shared.vaultId);
  assert.ok(sync2.ok, JSON.stringify(sync2));
  const notes2 = await client2.notes(shared.vaultId);
  assert.ok(notes2.ok);
  assert.equal(notes2.value.length, 1);
  assert.equal(notes2.value[0].path, "plan.md");
  assert.equal(notes2.value[0].pending, false);
  const text2 = await client2.noteText(shared.vaultId, shared.noteId);
  assert.ok(text2.ok);
  assert.ok(text2.value.text.includes("body line one"));
});

test("K6: openVaultStore opens dropitx-vault:<uid>; K1 to K3 hold on IndexedDB too", async () => {
  const clock = { value: 2_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const openedNames = [];
  const realOpen = indexedDB.open.bind(indexedDB);
  indexedDB.open = (name, version) => {
    openedNames.push(name);
    return realOpen(name, version);
  };
  const store = await openVaultStore(UID);
  assert.ok(openedNames.includes(`dropitx-vault:${UID}`), "the database is dropitx-vault:<uid>");
  const client = await makeClient(store, server, clock);
  const made = await client.engine.createVault("Work");
  assert.ok(made.ok, JSON.stringify(made));
  const vaults = await client.vaults();
  assert.ok(vaults.ok);
  assert.equal(vaults.value[0].name, "Work");
  const noteMade = await client.engine.createNote(made.value.id, note("idb.md", ["idb body"], { title: "IDB Note", tags: ["idb"] }));
  assert.ok(noteMade.ok, JSON.stringify(noteMade));
  const notes = await client.notes(made.value.id);
  assert.ok(notes.ok);
  assert.equal(notes.value[0].path, "idb.md");
  assert.equal(notes.value[0].title, "IDB Note");
  assert.deepEqual(notes.value[0].tags, ["idb"]);
  assert.equal(notes.value[0].pending, true);
  const sync = await client.engine.syncVault(made.value.id);
  assert.ok(sync.ok, JSON.stringify(sync));
  const notesAfter = await client.notes(made.value.id);
  assert.equal(notesAfter.value[0].pending, false);
  const store2 = await openVaultStore(UID);
  const client2 = await makeClient(store2, server, clock);
  const list = await client2.engine.syncVaultList();
  assert.ok(list.ok);
  const sync2 = await client2.engine.syncVault(made.value.id);
  assert.ok(sync2.ok, JSON.stringify(sync2));
  const notes2 = await client2.notes(made.value.id);
  assert.equal(notes2.value.length, 1);
  const text2 = await client2.noteText(made.value.id, noteMade.value.id);
  assert.ok(text2.ok);
  assert.ok(text2.value.text.includes("idb body"));
  shared.idb = { vaultId: made.value.id, noteId: noteMade.value.id, client };
});

// --- the plaintext dump ------------------------------------------------------

function collectMaterials(value, out) {
  if (value === null || value === undefined) return;
  const kind = typeof value;
  if (kind === "string") {
    out.strings.push(value);
    return;
  }
  if (value instanceof Uint8Array) {
    out.bytes.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectMaterials(item, out);
    return;
  }
  if (kind === "object") {
    for (const entry of Object.values(value)) collectMaterials(entry, out);
  }
}

function bytesContain(haystack, needle) {
  outer: for (let start = 0; start + needle.length <= haystack.length; start += 1) {
    for (let offset = 0; offset < needle.length; offset += 1) {
      if (haystack[start + offset] !== needle[offset]) continue outer;
    }
    return true;
  }
  return false;
}

async function dumpDatabase(name) {
  const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open(name);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const rows = [];
  try {
    for (const storeName of ["vaults", "items", "trash", "meta"]) {
      const rowsOfStore = await new Promise((resolve, reject) => {
        const request = db.transaction(storeName, "readonly").objectStore(storeName).getAll();
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      rows.push(...rowsOfStore);
    }
  } finally {
    db.close();
  }
  return rows;
}

test("K7: a dump of the stores holds none of the plaintext", async () => {
  const fragments = [
    "Work",                      // the vault name
    "plan.md", "My Plan", "work", "urgent", "body line one",       // the memory-store note
    "idb.md", "IDB Note", "idb", "idb body",                        // the IndexedDB note
  ];
  const out = { strings: [], bytes: [] };
  // Every stored value of the IndexedDB database, as it is at rest.
  for (const row of await dumpDatabase(`dropitx-vault:${UID}`)) collectMaterials(row, out);
  // Every value the memory stores hold, through their read side.
  for (const vault of await shared.client.store.listVaults()) collectMaterials(vault, out);
  for (const item of await shared.client.store.listItems(shared.vaultId)) collectMaterials(item, out);
  for (const entry of await shared.client.store.listTrash(shared.vaultId)) collectMaterials(entry, out);
  assert.ok(out.bytes.length > 0, "the dump holds containers");
  for (const fragment of fragments) {
    const needle = utf8Encode(fragment);
    assert.ok(!out.strings.some((text) => text.includes(fragment)), `no stored string holds "${fragment}"`);
    assert.ok(!out.bytes.some((bytes) => bytesContain(bytes, needle)), `no stored bytes hold "${fragment}"`);
  }
});

test("K8: the client's writes hold one tab lock per account and vault", async () => {
  const names = [];
  const locks = { request: (name, fn) => { names.push(name); return fn(); } };
  const server = createFakeVaultServer({ writesPerMinute: Infinity });
  const client = await openVaultClient({ uid: UID, currentUid: () => UID, store: createMemoryVaultStore(), fetchFn: (path, init) => server.fetch(path, init), locks });
  const made = await client.engine.createVault("Locked");
  assert.ok(made.ok, JSON.stringify(made));
  assert.ok((await client.engine.syncVault(made.value.id)).ok);
  assert.deepEqual(names, [`dropitx-vault:${UID}:${made.value.id}`]);
});

test("K9: no request is sent once another account is signed in", async () => {
  const sent = [];
  let signedIn = UID;
  const server = createFakeVaultServer({ writesPerMinute: Infinity });
  const client = await openVaultClient({ uid: UID, currentUid: () => signedIn, store: createMemoryVaultStore(), fetchFn: (path, init) => { sent.push(path); return server.fetch(path, init); } });
  assert.ok((await client.engine.syncVaultList()).ok);
  const before = sent.length;
  assert.ok(before > 0);
  for (const next of ["another-uid", null]) {
    signedIn = next;
    assert.equal((await client.engine.syncVaultList()).ok, false);
    assert.equal(sent.length, before, `nothing sent for ${next}`);
  }
});

test("K10: a client of one account reads and syncs nothing with another account's key session", async () => {
  const server = createFakeVaultServer({ writesPerMinute: Infinity });
  const store = createMemoryVaultStore();
  await store.putVaults([{ id: "v1", name: null, cursor: 0, goneOnServer: false, createdAt: 1, updatedAt: 1 }]);
  const sent = [];
  const client = await openVaultClient({ uid: "not-the-key-holder", currentUid: () => "not-the-key-holder", store, fetchFn: (path, init) => { sent.push(path); return server.fetch(path, init); } });
  assert.deepEqual(await client.vaults(), { ok: false, code: "account-changed" });
  assert.deepEqual(await client.notes("v1"), { ok: false, code: "account-changed" });
  const sync = await client.engine.syncVault("v1");
  assert.deepEqual([sync.ok, sync.code], [false, "account-changed"]);
  assert.equal(sent.length, 0);
});

test("K4: lock() stops the reads and the engine; unlock() restores them", async () => {
  lock();
  const notes = await shared.client.notes(shared.vaultId);
  assert.deepEqual({ ok: notes.ok, code: notes.ok ? null : notes.code }, { ok: false, code: "locked" });
  const text = await shared.client.noteText(shared.vaultId, shared.noteId);
  assert.deepEqual({ ok: text.ok, code: text.ok ? null : text.code }, { ok: false, code: "locked" });
  const trash = await shared.client.trashCount(shared.vaultId);
  assert.deepEqual({ ok: trash.ok, code: trash.ok ? null : trash.code }, { ok: false, code: "locked" });
  const sync = await shared.client.engine.syncVault(shared.vaultId);
  assert.deepEqual({ ok: sync.ok, code: sync.ok ? null : sync.code }, { ok: false, code: "locked" });
  await unlock(PASSPHRASE);
  assert.equal(getAccountKeyStatus(), "unlocked");
  const notesAfter = await shared.client.notes(shared.vaultId);
  assert.ok(notesAfter.ok, JSON.stringify(notesAfter));
  const textAfter = await shared.client.noteText(shared.vaultId, shared.noteId);
  assert.ok(textAfter.ok);
  assert.ok(textAfter.value.text.includes("body line one"));
  const trashAfter = await shared.client.trashCount(shared.vaultId);
  assert.ok(trashAfter.ok);
  const syncAfter = await shared.client.engine.syncVault(shared.vaultId);
  assert.ok(syncAfter.ok, JSON.stringify(syncAfter));
});

/** Back to the file's account with the key open. After an account move the session holds no record, so it reads it again first. */
async function reopen() {
  readerUid = UID;
  if (getAccountKeyStatus() === "unlocked") return;
  await refresh();
  await unlock(PASSPHRASE);
}

/** A client whose decrypts call `during` while running, or once the plaintext exists and before it is handed back. */
async function makeStoppableClient() {
  const real = createAppVaultCrypto();
  const hook = { during: null, when: "running", opened: 0 };
  const run = () => {
    const during = hook.during;
    hook.during = null;
    during?.();
  };
  const crypto = {
    seal: (...args) => real.seal(...args),
    async open(...args) {
      const opening = real.open(...args);
      if (hook.when === "running") run();
      const opened = await opening;
      hook.opened += 1;
      if (hook.when === "decrypted") run();
      return opened;
    },
  };
  const server = createFakeVaultServer({ writesPerMinute: Infinity });
  const client = await openVaultClient({ uid: UID, currentUid: () => UID, store: createMemoryVaultStore(), fetchFn: (path, init) => server.fetch(path, init), crypto });
  const vault = await client.engine.createVault("Stopped");
  assert.ok(vault.ok, JSON.stringify(vault));
  const made = await client.engine.createNote(vault.value.id, note("secret.md", ["marker body"]));
  assert.ok(made.ok, JSON.stringify(made));
  return { client, hook, vaultId: vault.value.id, noteId: made.value.id };
}

const STOPS = [
  { id: "K11", what: "lock()", stop: () => lock(), codes: ["locked"] },
  { id: "K12", what: "pagehide", stop: () => notifyAccountKeyPageHidden(), codes: ["locked"] },
  { id: "K13", what: "a move to another account", stop: () => { readerUid = "moved-mid-decrypt"; }, codes: ["account-changed", "locked"] },
];

// A move may be seen first by the open itself, which drops the keys: then the answer is `locked`.
for (const { id, what, stop, codes } of STOPS) {
  test(`${id}: ${what} while a decrypt runs: no read hands back anything`, async () => {
    const { client, hook, vaultId, noteId } = await makeStoppableClient();
    const reads = [
      () => client.noteText(vaultId, noteId),
      () => client.notes(vaultId),
      () => client.vaults(),
    ];
    for (const when of ["running", "decrypted"]) {
      for (const read of reads) {
        await reopen();
        hook.when = when;
        hook.during = stop;
        const result = await read();
        assert.equal(hook.during, null, `the stop happened (${when})`);
        assert.deepEqual(Object.keys(result).sort(), ["code", "ok"], `nothing but a stop code (${when})`);
        assert.equal(result.ok, false, when);
        assert.ok(codes.includes(result.code), `${result.code} (${when})`);
      }
    }
    await reopen();
    const after = await client.noteText(vaultId, noteId);
    assert.ok(after.ok && after.value.text.includes("marker body"), "the note reads again after an unlock");
  });
}

test("K5: when the account moves, the reads answer account-changed", async () => {
  // The account moves while a read runs: the reader's answer changes between
  // the capture and the first check, exactly as the auth SDK can. The move is
  // answered once; the session's reset then leaves the tab locked, so the
  // reads after it answer `locked` — the real tab's behavior after a move.
  const client = shared.client;
  const rawListItems = client.store.listItems.bind(client.store);
  const rawGetItem = client.store.getItem.bind(client.store);
  const rawListTrash = client.store.listTrashInfo.bind(client.store);
  let moves = 0;
  const move = () => {
    moves += 1;
    readerUid = `moved-uid-${moves}`;
  };
  client.store.listItems = async (...args) => {
    move();
    return rawListItems(...args);
  };
  client.store.getItem = async (...args) => {
    move();
    return rawGetItem(...args);
  };
  client.store.listTrashInfo = async (...args) => {
    move();
    return rawListTrash(...args);
  };
  const notes = await client.notes(shared.vaultId);
  assert.deepEqual({ ok: notes.ok, code: notes.ok ? null : notes.code }, { ok: false, code: "account-changed" });
  const text = await client.noteText(shared.vaultId, shared.noteId);
  assert.deepEqual({ ok: text.ok, code: text.ok ? null : text.code }, { ok: false, code: "locked" }, "the move's reset left the tab locked");
  const trash = await client.trashCount(shared.vaultId);
  assert.deepEqual({ ok: trash.ok, code: trash.ok ? null : trash.code }, { ok: false, code: "locked" }, "the move's reset left the tab locked");
});
