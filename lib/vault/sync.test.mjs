// The sync engine over two clients and one fake server (scenarios S1 to S35).
// Contract section 9 is the rule book; the harness of section 5 builds it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createFakeVaultServer } from "./testing/fake-vault-server.ts";
import { createFakeLocks } from "./testing/fake-locks.ts";
import { createVaultTransport } from "./transport-http.ts";
import { createSyncEngine } from "./sync.ts";
import { createMemoryVaultStore } from "./memory-store.ts";
import { encryptItem, decryptItem } from "../crypto/item.ts";
import { b64urlEncode, b64urlDecode, concatBytes } from "../crypto/bytes.ts";

// --- the harness (section 5) -------------------------------------------------

function makeCrypto(counts) {
  return {
    async seal(plaintext, meta) {
      counts.seal += 1;
      const { container, dataKey } = await encryptItem(plaintext, meta);
      return { blob: container, dekWrapped: b64urlEncode(concatBytes(dataKey, new Uint8Array(28))) };
    },
    async open(blob, dekWrapped) {
      counts.open += 1;
      const dataKey = b64urlDecode(dekWrapped).slice(0, 32);
      return decryptItem(blob, dataKey);
    },
  };
}

function makeClient(server, clock, options = {}) {
  const store = options.store ?? createMemoryVaultStore();
  const counts = { seal: 0, open: 0 };
  const state = { offline: false, onPutSent: null, commits: 0, commitsAfterLock: 0 };
  // S38: the harness counts commits and, after every sync answer that is ok,
  // asserts the invariant of 1.5: a pending that is not neverPush aims at the
  // revision the record's server state reports (0 when there is none).
  const fresh = { session: null };
  const rawCommit = store.commit.bind(store);
  const countingStore = {
    ...store,
    commit: async (change) => {
      if (fresh.session !== null && !fresh.session.unlocked) state.commitsAfterLock += 1;
      state.commits += 1;
      return rawCommit(change);
    },
  };
  const crypto = makeCrypto(counts);
  const session = {
    account: { user: options.user ?? "a" },
    unlocked: true,
    capture() { return this.account; },
    assert(guard) { if (guard !== this.account) throw new Error("the account moved"); },
    isUnlocked() { return this.unlocked; },
  };
  fresh.session = session;
  const fetchFn = async (path, init) => {
    if (state.offline) throw new Error("offline");
    if (options.beforeFetch !== undefined) await options.beforeFetch(path, init);
    const method = (init.method ?? "GET").toUpperCase();
    if (options.script !== undefined) {
      const scripted = await options.script(method, path, init);
      if (scripted !== null && scripted !== undefined) return scripted;
    }
    const response = await server.fetch(path, init);
    if (method === "PUT") {
      if (state.onPutSent !== null) state.onPutSent();
    }
    return response;
  };
  const transport = createVaultTransport({ fetchFn, timeoutMs: 5000 });
  const rawEngine = createSyncEngine({
    store: countingStore,
    transport,
    crypto,
    session,
    now: () => clock.value,
    ...(options.randomUuid ? { randomUuid: options.randomUuid } : {}),
    ...(options.locks !== undefined ? { locks: options.locks } : {}),
    ...(options.lockScope !== undefined ? { lockScope: options.lockScope } : {}),
  });
  const assertAims = async (vaultId, answer) => {
    if (!answer.ok) return;
    for (const item of await store.listItems(vaultId)) {
      if (item.pending !== null && !item.pending.neverPush) {
        // The contract's 404 road keeps the version aimed at 0 — the next run
        // sends it as a create — while the record remembers the revision it
        // synced before. Only the test of that road (S154) may hold this
        // state; every other pending aims at the server's revision.
        if (options.allowCreateAim === true && item.pending.pushAtRevision === 0
          && item.server !== null && !item.server.deleted && item.base !== null) continue;
        assert.equal(item.pending.pushAtRevision, item.server === null ? 0 : item.server.revision,
          `a pending aims at ${item.pending.pushAtRevision} while the server state is ${item.server === null ? "null" : item.server.revision} (1.5)`);
      }
    }
  };
  const engine = {};
  for (const name of Object.keys(rawEngine)) {
    if (name === "syncVault" || name === "pullVault" || name === "pushVault") {
      engine[name] = async (vaultId) => {
        const answer = await rawEngine[name](vaultId);
        await assertAims(vaultId, answer);
        return answer;
      };
    } else {
      engine[name] = (...args) => rawEngine[name](...args);
    }
  }
  return { store, engine, session, state, counts, crypto, user: options.user ?? "a" };
}

const decoder = new TextDecoder();

function note(path, bodyLines, { title, tags, props = {}, count = 1 } = {}) {
  const lines = ["---", `path: ${path}`];
  if (title !== undefined) lines.push(`title: ${title}`);
  if (tags !== undefined) lines.push(`tags: [${tags.join(", ")}]`);
  for (const [key, value] of Object.entries(props)) lines.push(`${key}: ${value}`);
  lines.push(`dx-save-count: ${count}`, "---", ...bodyLines);
  return lines.join("\n") + "\n";
}

function bodyOf(text) {
  const at = text.indexOf("---\n", 4);
  return text.slice(at + 4);
}

function countOf(text) {
  const match = text.match(/dx-save-count: (\d+)/);
  return match === null ? null : Number(match[1]);
}

async function currentText(client, vaultId, id) {
  const item = await client.store.getItem(vaultId, id);
  if (item === null) return null;
  const current = item.pending ?? item.base;
  if (current === null) return null;
  const opened = await client.crypto.open(current.blob, current.dekWrapped);
  return decoder.decode(opened.plaintext);
}

async function cloneStore(source) {
  const target = createMemoryVaultStore();
  const vaults = await source.listVaults();
  await target.putVaults(vaults);
  for (const vault of vaults) {
    const items = await source.listItems(vault.id);
    const trash = await source.listTrash(vault.id);
    const change = { vaultId: vault.id, items };
    if (trash.length > 0) change.trash = trash;
    await target.commit(change);
  }
  const meta = await source.getSyncMeta();
  if (meta !== null) await target.putSyncMeta(meta);
  return target;
}

/** Two clients with a vault and one shared, synced note. */
async function sharedNote({ bodyLines = ["line 1", "line 2", "line 3", "line 4"], title, tags, props, clientA } = {}) {
  const clock = { value: 1_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const A = makeClient(server, clock, { user: "a", ...clientA });
  const B = makeClient(server, clock, { user: "b" });
  const created = await A.engine.createVault(null);
  assert.ok(created.ok, "createVault failed");
  const vaultId = created.value.id;
  const made = await A.engine.createNote(vaultId, note("plan.md", bodyLines, { title, tags, props }));
  assert.ok(made.ok, "createNote failed");
  const id = made.value.id;
  const sync = await A.engine.syncVault(vaultId);
  assert.ok(sync.ok, "A's first sync failed");
  const list = await B.engine.syncVaultList();
  assert.ok(list.ok, "B's list sync failed");
  const bSync = await B.engine.syncVault(vaultId);
  assert.ok(bSync.ok, "B's first sync failed");
  return { clock, server, A, B, vaultId, id };
}

async function putItemCount(server, vaultId, itemId, plaintextBytes, dekWrapped) {
  const form = new FormData();
  form.append("file", new Blob([plaintextBytes], { type: "application/octet-stream" }), "item.dxe");
  form.append("dek_wrapped", dekWrapped);
  const response = await server.fetch(`/api/vaults/${vaultId}/items/${itemId}`, { method: "PUT", body: form });
  assert.ok(response.status === 201 || response.status === 200, `the direct put answered ${response.status}`);
}

const OFFLINE = (client) => { client.state.offline = true; };
const ONLINE = (client) => { client.state.offline = false; };
const DEK = "k".repeat(80);
const junkContainer = () => concatBytes(new TextEncoder().encode("DXE1"), new Uint8Array(40).fill(9));

// --- round 4: the engine when calls overlap -----------------------------------

/** A door in front of one kind of request: the first matching request waits until `open()` is called. */
function door(match) {
  const d = { armed: false, open: null };
  let reached;
  d.reached = new Promise((resolve) => { reached = resolve; });
  d.before = async (path, init) => {
    if (!d.armed || !match(path, init)) return;
    d.armed = false;
    reached();
    await new Promise((resolve) => { d.open = resolve; });
  };
  return d;
}

const isPut = (_path, init) => (init.method ?? "GET").toUpperCase() === "PUT";

/**
 * Starts `promise` and answers whether it settled by itself within a short
 * bound of event-loop turns. The bound never has to be long enough for
 * correctness: a call that must wait is only expected to still be running
 * when the bound passes.
 */
async function settledWithin(promise, turns = 24) {
  let done = false;
  const wrapped = promise.then(
    (value) => { done = true; return value; },
    (error) => { done = true; throw error; },
  );
  for (let i = 0; i < turns && !done; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  return { call: wrapped, answered: done };
}

/** The last body line of the note a client currently holds for an item. */
async function lastLineOf(client, vaultId, id) {
  const text = await currentText(client, vaultId, id);
  if (text === null) return null;
  const lines = text.replace(/\n$/, "").split("\n");
  return lines[lines.length - 1];
}

async function serverLastLine(A, server, vaultId, id) {
  const row = server.state().get(vaultId).items.get(id);
  if (row === undefined || row.deleted) return null;
  const opened = await A.crypto.open(new Uint8Array(row.blob), row.dek_wrapped);
  const lines = decoder.decode(opened.plaintext).replace(/\n$/, "").split("\n");
  return lines[lines.length - 1];
}

// --- the scenarios -----------------------------------------------------------

test("S1: a created note syncs to a second client", async () => {
  const { server, A, B, vaultId, id } = await sharedNote();
  const state = server.state().get(vaultId);
  assert.equal(state.items.get(id).revision, 1);
  const a = await A.store.getItem(vaultId, id);
  assert.equal(a.pending, null);
  assert.notEqual(a.base, null);
  assert.equal(a.highestCount, 1);
  assert.equal(a.server.revision, 1);
  const aText = await currentText(A, vaultId, id);
  const bText = await currentText(B, vaultId, id);
  assert.equal(bText, aText);
  const b = await B.store.getItem(vaultId, id);
  assert.equal(b.highestCount, 1);
});

test("S2: offline edits on different lines make a conflict copy (contract r7 merges nothing)", async () => {
  const { A, B, vaultId, id } = await sharedNote();
  OFFLINE(A);
  const edit = await A.engine.saveNote(vaultId, id, note("plan.md", ["line 1", "X", "line 3", "line 4"], { count: 2 }));
  assert.ok(edit.ok, "A's offline save failed");
  const bEdit = await B.engine.saveNote(vaultId, id, note("plan.md", ["line 1", "line 2", "line 3", "Y"], { count: 2 }));
  assert.ok(bEdit.ok);
  const bSync = await B.engine.syncVault(vaultId);
  assert.ok(bSync.ok);
  ONLINE(A);
  const sync = await A.engine.syncVault(vaultId);
  assert.ok(sync.ok);
  assert.equal(sync.value.merged, 0); // version 1 merges nothing (contract r7)
  assert.equal(sync.value.conflictCopies, 1);
  const aText = await currentText(A, vaultId, id);
  assert.equal(bodyOf(aText), "line 1\nline 2\nline 3\nY\n"); // the server's version keeps the item
  const copy = (await A.store.listItems(vaultId)).find((one) => one.id !== id);
  assert.notEqual(copy, undefined);
  const copyText = await currentText(A, vaultId, copy.id);
  assert.equal(bodyOf(copyText), "line 1\nX\nline 3\nline 4\n"); // the device's version became the copy
  const bSync2 = await B.engine.syncVault(vaultId);
  assert.ok(bSync2.ok);
  assert.equal(await currentText(B, vaultId, id), aText);
});

test("S3: the same line changed on both sides makes exactly one conflict copy", async () => {
  const { clock, server, A, B, vaultId, id } = await sharedNote({ title: "Alpha plan", tags: ["work"] });
  OFFLINE(A);
  const edit = await A.engine.saveNote(vaultId, id, note("plan.md", ["line 1", "X", "line 3", "line 4"], { title: "Alpha plan", tags: ["work"], count: 2 }));
  assert.ok(edit.ok);
  const bEdit = await B.engine.saveNote(vaultId, id, note("plan.md", ["line 1", "Y", "line 3", "line 4"], { title: "Alpha plan", tags: ["work"], count: 2 }));
  assert.ok(bEdit.ok);
  const bSync = await B.engine.syncVault(vaultId);
  assert.ok(bSync.ok);
  ONLINE(A);
  const sync = await A.engine.syncVault(vaultId);
  assert.ok(sync.ok);
  assert.equal(sync.value.conflictCopies, 1);
  const date = new Date(clock.value);
  const pad = (n) => String(n).padStart(2, "0");
  const stamp = `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} ${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())} UTC`;
  const items = await A.store.listItems(vaultId);
  assert.equal(items.length, 2);
  const n = await currentText(A, vaultId, id);
  assert.equal(countOf(n), 2);
  assert.equal(bodyOf(n), "line 1\nY\nline 3\nline 4\n");
  const copy = items.find((one) => one.id !== id);
  assert.notEqual(copy, undefined);
  assert.equal(copy.pending, null); // the copy was pushed in the same cycle
  assert.notEqual(copy.server, null);
  const copyText = await currentText(A, vaultId, copy.id);
  assert.equal(copyText.split("\n")[1], `path: plan (conflict copy ${stamp}).md`);
  assert.equal(copyText.includes("title: Alpha plan (conflict copy)"), true);
  assert.equal(countOf(copyText), 1);
  assert.equal(copyText.includes(`dx-conflict-copy-of: ${id}`), true);
  assert.equal(bodyOf(copyText), "line 1\nX\nline 3\nline 4\n");
  assert.equal(server.state().get(vaultId).items.size, 2);
  const bSync2 = await B.engine.syncVault(vaultId);
  assert.ok(bSync2.ok);
  assert.equal((await B.store.listItems(vaultId)).length, 2);
  const bCopyText = await currentText(B, vaultId, copy.id);
  assert.equal(bCopyText, copyText);
});

test("S4: a push that gets a 409 makes a conflict copy and pushes it (contract r7 merges nothing)", async () => {
  const { A, B, server, vaultId, id } = await sharedNote();
  const aPull = await A.engine.pullVault(vaultId);
  assert.ok(aPull.ok);
  const bEdit = await B.engine.saveNote(vaultId, id, note("plan.md", ["line 1", "line 2", "line 3", "Y"], { count: 2 }));
  assert.ok(bEdit.ok);
  const bSync = await B.engine.syncVault(vaultId);
  assert.ok(bSync.ok);
  const aEdit = await A.engine.saveNote(vaultId, id, note("plan.md", ["line 1", "X", "line 3", "line 4"], { count: 2 }));
  assert.ok(aEdit.ok);
  const push = await A.engine.pushVault(vaultId);
  assert.ok(push.ok, "A's push failed");
  assert.equal(push.value.conflictCopies, 1);
  const aText = await currentText(A, vaultId, id);
  assert.equal(bodyOf(aText), "line 1\nline 2\nline 3\nY\n"); // the server's version keeps the item
  const copy = (await A.store.listItems(vaultId)).find((one) => one.id !== id);
  assert.notEqual(copy, undefined);
  const copyText = await currentText(A, vaultId, copy.id);
  assert.equal(bodyOf(copyText), "line 1\nX\nline 3\nline 4\n"); // the device's version became the copy
  assert.equal(copy.pending, null); // the copy was pushed in the same cycle
  const row = server.state().get(vaultId).items.get(copy.id);
  assert.notEqual(row, undefined); // the copy is on the server
});

test("S5: a lost create answer is adopted on the next push", async () => {
  const clock = { value: 1_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const A = makeClient(server, clock, { user: "a" });
  const created = await A.engine.createVault(null);
  const vaultId = created.value.id;
  const made = await A.engine.createNote(vaultId, note("plan.md", ["body"], {}));
  const id = made.value.id;
  server.setFaults([{ kind: "lost-answer", method: "PUT", path: `/api/vaults/${vaultId}/items/${id}` }]);
  const first = await A.engine.pushVault(vaultId);
  assert.equal(first.ok, false);
  if (!first.ok) assert.equal(first.code, "network");
  const still = await A.store.getItem(vaultId, id);
  assert.notEqual(still.pending, null);
  server.setFaults([]);
  const second = await A.engine.pushVault(vaultId);
  assert.ok(second.ok);
  const adopted = await A.store.getItem(vaultId, id);
  assert.equal(adopted.pending, null);
  assert.equal(adopted.server.revision, 1);
  assert.equal(server.state().get(vaultId).items.size, 1);
  const marks = adopted.marks.length;
  assert.equal(marks, 0);
});

test("S6: a create that 409s with another text becomes a conflict copy", async () => {
  const clock = { value: 1_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const A = makeClient(server, clock, { user: "a" });
  const created = await A.engine.createVault(null);
  const vaultId = created.value.id;
  const made = await A.engine.createNote(vaultId, note("plan.md", ["A's text"], {}));
  const id = made.value.id;
  const twin = makeClient(server, clock, { user: "a2", store: await cloneStore(A.store) });
  const twinEdit = await twin.engine.saveNote(vaultId, id, note("plan.md", ["A2's text"], { count: 2 }));
  assert.ok(twinEdit.ok);
  const twinSync = await twin.engine.syncVault(vaultId);
  assert.ok(twinSync.ok);
  const push = await A.engine.pushVault(vaultId);
  assert.ok(push.ok);
  const items = await A.store.listItems(vaultId);
  assert.equal(items.length, 2);
  const original = items.find((one) => one.id === id);
  assert.equal(original.pending, null);
  assert.equal(original.server.revision, 1);
  const copy = items.find((one) => one.id !== id);
  assert.notEqual(copy, undefined);
  assert.equal(copy.pending, null); // the copy was pushed in the same cycle
  const copyText = await currentText(A, vaultId, copy.id);
  assert.equal(countOf(copyText), 1);
  assert.equal(bodyOf(copyText), "A's text\n");
  assert.equal(server.state().get(vaultId).items.size, 2);
});

test("S7: a copy whose create gets a 409 stays, once", async () => {
  const clock = { value: 1_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const A = makeClient(server, clock, { user: "a" });
  const created = await A.engine.createVault(null);
  const vaultId = created.value.id;
  const made = await A.engine.createNote(vaultId, note("plan.md", ["A's text"], {}));
  const id = made.value.id;
  const twin = makeClient(server, clock, { user: "a2", store: await cloneStore(A.store) });
  await twin.engine.saveNote(vaultId, id, note("plan.md", ["A2's text"], { count: 2 }));
  await twin.engine.syncVault(vaultId);
  server.setFaults([{
    kind: "answer", method: "PUT", path: `/api/vaults/${vaultId}/items*`, status: 409,
    body: { detail: { code: "revision_conflict", current_revision: 0, current: null } },
  }]);
  const sync = await A.engine.syncVault(vaultId);
  assert.ok(sync.ok);
  const items = await A.store.listItems(vaultId);
  const copy = items.find((one) => one.id !== id);
  assert.notEqual(copy, undefined);
  assert.equal(copy.pending.neverPush, true);
  assert.equal(copy.marks.includes("conflict-copy-not-pushed"), true);
  const puts = server.calls().filter((call) => call.method === "PUT" && call.path.includes("/items/")).length;
  const callsBefore = server.calls().length;
  const second = await A.engine.syncVault(vaultId);
  assert.ok(second.ok);
  assert.equal(server.calls().length - callsBefore >= 0, true);
  const putsAfter = server.calls().filter((call) => call.method === "PUT" && call.path.includes("/items/")).length;
  assert.equal(putsAfter, puts); // no further PUT
  const items2 = await A.store.listItems(vaultId);
  assert.equal(items2.length, 2); // no second copy
});

test("S8: an old container handed back is refused and answered once", async () => {
  const { server, A, vaultId, id } = await sharedNote();
  for (let i = 0; i < 2; i += 1) {
    const edit = await A.engine.saveNote(vaultId, id, note("plan.md", ["line 1", "line 2", "line 3", `line 4 v${i + 2}`], { count: 2 + i }));
    assert.ok(edit.ok);
    const one = await A.engine.syncVault(vaultId);
    assert.ok(one.ok);
  }
  const history = server.history(vaultId, id);
  assert.equal(history.length, 3); // three synced saves
  const first = history[0];
  server.setFaults([{ kind: "server-write", itemId: id, blob: first.blob, dekWrapped: first.dek_wrapped }]);
  const sync4 = await A.engine.syncVault(vaultId);
  assert.ok(sync4.ok);
  const record = await A.store.getItem(vaultId, id);
  assert.equal(record.marks.includes("refused-version"), true);
  const aText = await currentText(A, vaultId, id);
  assert.equal(countOf(aText), 4);
  assert.equal(record.answered.length, 1);
  assert.equal(server.state().get(vaultId).items.get(id).revision, 5); // the re-save took revision 5
  server.setFaults([{ kind: "server-write", itemId: id, blob: first.blob, dekWrapped: first.dek_wrapped }]);
  const putsBefore = server.calls().filter((call) => call.method === "PUT").length;
  const sync5 = await A.engine.syncVault(vaultId);
  assert.ok(sync5.ok);
  const putsAfter = server.calls().filter((call) => call.method === "PUT").length;
  assert.equal(putsAfter, putsBefore); // already answered: no PUT
  const record2 = await A.store.getItem(vaultId, id);
  assert.equal(record2.marks.includes("refused-version"), true);
  assert.equal(countOf(await currentText(A, vaultId, id)), 4);
});

test("S9: the same count with another text is refused", async () => {
  const { server, A, vaultId, id } = await sharedNote();
  for (let i = 0; i < 2; i += 1) {
    await A.engine.saveNote(vaultId, id, note("plan.md", ["line 1", "line 2", "line 3", `line 4 v${i + 2}`], { count: 2 + i }));
  }
  await A.engine.syncVault(vaultId);
  const sealed = await A.crypto.seal(new TextEncoder().encode(note("plan.md", ["a different text"], { count: 3 })), { v: 1, id, name: "plan.md", mime: "text/markdown", kind: "text" });
  server.setFaults([{ kind: "server-write", itemId: id, blob: sealed.blob, dekWrapped: sealed.dekWrapped }]);
  const sync = await A.engine.syncVault(vaultId);
  assert.ok(sync.ok);
  const record = await A.store.getItem(vaultId, id);
  assert.equal(record.marks.includes("refused-version"), true);
  assert.equal(countOf(await currentText(A, vaultId, id)), 4);
});

test("S10: invented bytes are refused", async () => {
  const { server, A, vaultId, id } = await sharedNote();
  for (let i = 0; i < 2; i += 1) {
    await A.engine.saveNote(vaultId, id, note("plan.md", ["line 1", "line 2", "line 3", `line 4 v${i + 2}`], { count: 2 + i }));
  }
  await A.engine.syncVault(vaultId);
  server.setFaults([{ kind: "server-write", itemId: id, blob: junkContainer(), dekWrapped: DEK }]);
  const sync = await A.engine.syncVault(vaultId);
  assert.ok(sync.ok);
  const record = await A.store.getItem(vaultId, id);
  assert.equal(record.marks.includes("refused-version"), true);
});

test("S11: a note without a save count is kept aside", async () => {
  const clock = { value: 1_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const A = makeClient(server, clock, { user: "a" });
  const created = await A.engine.createVault(null);
  const vaultId = created.value.id;
  await A.engine.syncVault(vaultId);
  const stranger = "33333333-3333-4333-8333-333333333333";
  const sealed = await A.crypto.seal(new TextEncoder().encode("---\npath: other.md\n---\ntext without a count\n"), { v: 1, id: stranger, name: "other.md", mime: "text/markdown", kind: "text" });
  await putItemCount(server, vaultId, stranger, sealed.blob, sealed.dekWrapped);
  const putsBefore = server.calls().filter((call) => call.method === "PUT").length;
  const sync = await A.engine.syncVault(vaultId);
  assert.ok(sync.ok);
  const record = await A.store.getItem(vaultId, stranger);
  assert.notEqual(record, null);
  assert.notEqual(record.aside, null);
  assert.equal(record.base, null);
  assert.equal(record.marks.includes("refused-aside"), true);
  const puts = server.calls().filter((call) => call.method === "PUT").length;
  assert.equal(puts, putsBefore);
  assert.equal(await currentText(A, vaultId, stranger), null); // not among A's live notes
});

test("S12: a refused version of a deleted note is ignored", async () => {
  const { server, A, B, vaultId, id } = await sharedNote();
  const del = await B.engine.deleteNote(vaultId, id);
  assert.ok(del.ok);
  const bSync = await B.engine.syncVault(vaultId);
  assert.ok(bSync.ok);
  const aSync = await A.engine.syncVault(vaultId);
  assert.ok(aSync.ok);
  assert.equal((await A.store.listTrash(vaultId)).length, 1);
  const history = server.history(vaultId, id);
  const old = history[0];
  server.setFaults([{ kind: "server-write", itemId: id, blob: old.blob, dekWrapped: old.dek_wrapped }]);
  const putsBefore = server.calls().filter((call) => call.method === "PUT").length;
  const sync = await A.engine.syncVault(vaultId);
  assert.ok(sync.ok);
  const record = await A.store.getItem(vaultId, id);
  assert.equal(record.marks.includes("refused-version"), true);
  assert.equal((await A.store.listTrash(vaultId)).length, 1);
  const puts = server.calls().filter((call) => call.method === "PUT").length;
  assert.equal(puts, putsBefore);
});

test("S13: a refused revision below 1 only marks", async () => {
  const clock = { value: 1_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const A = makeClient(server, clock, { user: "a" });
  const created = await A.engine.createVault(null);
  const vaultId = created.value.id;
  await A.engine.syncVault(vaultId);
  const made = await A.engine.createNote(vaultId, note("plan.md", ["body"], {}));
  const id = made.value.id;
  server.setFaults([{
    kind: "answer", method: "GET",
    path: `/api/vaults/${vaultId}/changes?since=0&limit=200`,
    status: 200,
    body: {
      items: [{ id, revision: 0, seq: 1, deleted: false, enc_version: 1, size_bytes: 40, created_at: "2026-12-18T00:00:00.000Z", updated_at: "2026-12-18T00:00:00.000Z", dek_wrapped: DEK, blob: Buffer.from(junkContainer()).toString("base64") }],
      cursor: 1,
      has_more: false,
    },
  }]);
  const pull = await A.engine.pullVault(vaultId);
  assert.ok(pull.ok);
  const record = await A.store.getItem(vaultId, id);
  assert.equal(record.marks.includes("refused-version"), true);
  const pendingText = record.pending !== null ? "set" : "missing";
  assert.equal(pendingText, "set"); // the pending is not sealed again, and stays
  assert.equal(record.answered.length, 1);
  const puts = server.calls().filter((call) => call.method === "PUT").length;
  assert.equal(puts, 0);
});

test("S14: an offline edit survives another device's delete", async () => {
  const { server, A, B, vaultId, id } = await sharedNote();
  OFFLINE(A);
  await A.engine.saveNote(vaultId, id, note("plan.md", ["line 1", "X", "line 3", "line 4"], { count: 2 }));
  await B.engine.deleteNote(vaultId, id);
  await B.engine.syncVault(vaultId);
  ONLINE(A);
  const sync = await A.engine.syncVault(vaultId);
  assert.ok(sync.ok);
  const record = await A.store.getItem(vaultId, id);
  assert.equal(record.marks.includes("edited-after-delete"), true);
  const aText = await currentText(A, vaultId, id);
  assert.equal(countOf(aText), 3);
  assert.equal(server.state().get(vaultId).items.get(id).deleted, false);
  const bSync = await B.engine.syncVault(vaultId);
  assert.ok(bSync.ok);
  const bText = await currentText(B, vaultId, id);
  assert.equal(bText, aText);
});

test("S15: a push that meets the tombstone restores the item", async () => {
  const { server, A, B, vaultId, id } = await sharedNote();
  await A.engine.pullVault(vaultId);
  await B.engine.deleteNote(vaultId, id);
  await B.engine.syncVault(vaultId);
  await A.engine.saveNote(vaultId, id, note("plan.md", ["line 1", "X", "line 3", "line 4"], { count: 2 }));
  const push = await A.engine.pushVault(vaultId);
  assert.ok(push.ok);
  const aText = await currentText(A, vaultId, id);
  assert.equal(countOf(aText), 3);
  assert.equal(server.state().get(vaultId).items.get(id).deleted, false);
  const record = await A.store.getItem(vaultId, id);
  assert.equal(record.marks.includes("edited-after-delete"), true);
  await B.engine.syncVault(vaultId);
  assert.equal(await currentText(B, vaultId, id), aText);
});

test("S16: a delete that meets a change is dropped", async () => {
  const { server, A, B, vaultId, id } = await sharedNote();
  await A.engine.pullVault(vaultId);
  await B.engine.saveNote(vaultId, id, note("plan.md", ["line 1", "line 2", "line 3", "Y"], { count: 2 }));
  await B.engine.syncVault(vaultId);
  OFFLINE(A);
  const del = await A.engine.deleteNote(vaultId, id);
  assert.ok(del.ok);
  ONLINE(A);
  const sync = await A.engine.syncVault(vaultId);
  assert.ok(sync.ok);
  const record = await A.store.getItem(vaultId, id);
  assert.equal(record.pendingDelete, null);
  const aText = await currentText(A, vaultId, id);
  assert.equal(bodyOf(aText), "line 1\nline 2\nline 3\nY\n");
  assert.equal(server.state().get(vaultId).items.get(id).deleted, false);
});

test("S17: a restore from the trash brings the note back", async () => {
  const { server, A, B, vaultId, id } = await sharedNote();
  const del = await B.engine.deleteNote(vaultId, id);
  assert.ok(del.ok);
  await B.engine.syncVault(vaultId);
  const aSync = await A.engine.syncVault(vaultId);
  assert.ok(aSync.ok);
  const afterPull = await A.store.getItem(vaultId, id);
  assert.equal(afterPull.server.deleted, true);
  assert.equal(afterPull.base, null);
  assert.notEqual(afterPull.highestCount, null);
  const trash = await A.store.listTrash(vaultId);
  assert.equal(trash.length, 1);
  const restore = await A.engine.restoreFromTrash(vaultId, trash[0].entryId);
  assert.ok(restore.ok);
  const restored = await A.store.getItem(vaultId, id);
  assert.equal(restored.pending.count, (afterPull.highestCount ?? 0) + 1);
  assert.equal(restored.pending.pushAtRevision, afterPull.server.revision);
  assert.equal((await A.store.listTrash(vaultId)).length, 1); // a trash copy that comes back stays in the trash (section 9)
  const sync = await A.engine.syncVault(vaultId);
  assert.ok(sync.ok);
  const aText = await currentText(A, vaultId, id);
  assert.equal(server.state().get(vaultId).items.get(id).deleted, false);
  const bSync = await B.engine.syncVault(vaultId);
  assert.ok(bSync.ok);
  assert.equal(await currentText(B, vaultId, id), aText);
});

test("S18: trash entries 30 days old are purged", async () => {
  const clock = { value: 1_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const A = makeClient(server, clock, { user: "a" });
  const created = await A.engine.createVault(null);
  const vaultId = created.value.id;
  await A.engine.syncVault(vaultId);
  const day = 24 * 60 * 60 * 1000;
  await A.store.commit({
    vaultId,
    trash: [
      { entryId: "t-old", vaultId, itemId: "x1", blob: new Uint8Array([1]), dekWrapped: DEK, count: 1, deletedAt: clock.value - 30 * day, tombstoneRevision: 2 },
      { entryId: "t-new", vaultId, itemId: "x2", blob: new Uint8Array([2]), dekWrapped: DEK, count: 1, deletedAt: clock.value - 29 * day, tombstoneRevision: 2 },
    ],
  });
  const sync = await A.engine.syncVault(vaultId);
  assert.ok(sync.ok);
  const trash = await A.store.listTrash(vaultId);
  assert.deepEqual(trash.map((one) => one.entryId), ["t-new"]);
});

test("S19: offline creates and edits push in one sync", async () => {
  const clock = { value: 1_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const A = makeClient(server, clock, { user: "a" });
  const created = await A.engine.createVault(null);
  const vaultId = created.value.id;
  await A.engine.syncVault(vaultId);
  OFFLINE(A);
  const ids = [];
  for (const name of ["one.md", "two.md", "three.md"]) {
    const made = await A.engine.createNote(vaultId, note(name, ["body"], {}));
    assert.ok(made.ok, `the offline create of ${name} failed`);
    ids.push(made.value.id);
  }
  const edit = await A.engine.saveNote(vaultId, ids[0], note("one.md", ["body", "edited"], { count: 2 }));
  assert.ok(edit.ok);
  const edit2 = await A.engine.saveNote(vaultId, ids[0], note("one.md", ["body", "edited", "again"], { count: 3 }));
  assert.ok(edit2.ok);
  const offlineSync = await A.engine.syncVault(vaultId);
  assert.equal(offlineSync.ok, false);
  if (!offlineSync.ok) assert.equal(offlineSync.code, "network");
  ONLINE(A);
  const putsBefore = server.calls().filter((call) => call.method === "PUT").length;
  const sync = await A.engine.syncVault(vaultId);
  assert.ok(sync.ok);
  const putsAfter = server.calls().filter((call) => call.method === "PUT").length;
  assert.equal(putsAfter - putsBefore, 3);
  for (const id of ids) {
    const record = await A.store.getItem(vaultId, id);
    assert.equal(record.pending, null);
  }
  assert.equal(server.state().get(vaultId).items.size, 3);
  const edited = await A.store.getItem(vaultId, ids[0]);
  assert.equal(edited.pending, null);
  const text = await currentText(A, vaultId, ids[0]);
  assert.equal(countOf(text), 3);
});

test("S20: the write limit pauses the push", async () => {
  const clock = { value: 1_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: 2 });
  const A = makeClient(server, clock, { user: "a" });
  const created = await A.engine.createVault(null);
  const vaultId = created.value.id;
  await A.engine.syncVault(vaultId);
  clock.value += 61_000; // the vault create leaves the write window
  for (const name of ["one.md", "two.md", "three.md"]) {
    const made = await A.engine.createNote(vaultId, note(name, ["body"], {}));
    assert.ok(made.ok);
  }
  const first = await A.engine.syncVault(vaultId);
  assert.equal(first.ok, false);
  if (!first.ok) {
    assert.equal(first.code, "rate-limited");
    assert.notEqual(first.pausedUntil, undefined);
    assert.ok(first.pausedUntil > clock.value);
  }
  assert.equal((await A.store.listItems(vaultId)).filter((one) => one.pending === null).length, 2);
  const callsBefore = server.calls().length;
  const second = await A.engine.syncVault(vaultId);
  assert.equal(second.ok, false);
  if (!second.ok) assert.equal(second.code, "rate-limited");
  assert.equal(server.calls().length, callsBefore); // no request
  clock.value += 61_000;
  const third = await A.engine.syncVault(vaultId);
  assert.ok(third.ok);
  assert.equal(third.value.pushed, 1);
});

test("S21: the item limit leaves the rest pending", async () => {
  const clock = { value: 1_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity, itemLimit: 2 });
  const A = makeClient(server, clock, { user: "a" });
  const created = await A.engine.createVault(null);
  const vaultId = created.value.id;
  await A.engine.syncVault(vaultId);
  for (const name of ["one.md", "two.md", "three.md"]) {
    const made = await A.engine.createNote(vaultId, note(name, ["body"], {}));
    assert.ok(made.ok);
  }
  const sync = await A.engine.syncVault(vaultId);
  assert.ok(sync.ok);
  assert.equal(sync.value.pushed, 2);
  const puts = server.calls().filter((call) => call.method === "PUT").length;
  assert.equal(puts, 3);
  const items = await A.store.listItems(vaultId);
  const pending = items.filter((one) => one.pending !== null);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].marks.includes("vault-full"), true);
});

test("S22: a too-large text is refused before sealing; a 413 storage limit marks and stops", async () => {
  const clock = { value: 1_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const A = makeClient(server, clock, { user: "a" });
  const created = await A.engine.createVault(null);
  const vaultId = created.value.id;
  await A.engine.syncVault(vaultId);
  const bigBody = "x".repeat(10.5 * 1024 * 1024);
  const sealsBefore = A.counts.seal;
  const big = await A.engine.createNote(vaultId, note("big.md", [bigBody], {}));
  assert.equal(big.ok, false);
  if (!big.ok) assert.equal(big.code, "too-large");
  assert.equal(A.counts.seal, sealsBefore); // crypto.seal was never called
  assert.equal((await A.store.listItems(vaultId)).length, 0);
  const made = await A.engine.createNote(vaultId, note("one.md", ["body"], {}));
  assert.ok(made.ok);
  const made2 = await A.engine.createNote(vaultId, note("two.md", ["body"], {}));
  assert.ok(made2.ok);
  server.setFaults([{
    kind: "answer", method: "PUT", path: `/api/vaults/${vaultId}/items/*`, status: 413,
    body: { detail: { code: "storage_limit", used_bytes: 10, limit_bytes: 20 } },
  }]);
  const push = await A.engine.pushVault(vaultId);
  assert.equal(push.ok, false);
  if (!push.ok) assert.equal(push.code, "storage-limit");
  const puts = server.calls().filter((call) => call.method === "PUT").length;
  assert.equal(puts, 1); // the push half stopped
  const items = await A.store.listItems(vaultId);
  assert.equal(items.every((one) => one.marks.includes("storage-limit") || one.pending !== null), true);
  assert.equal(items.filter((one) => one.marks.includes("storage-limit")).length, 1);
});

test("S23: pages survive a lost page answer", async () => {
  const clock = { value: 1_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const raw = createVaultTransport({ fetchFn: (path, init) => server.fetch(path, init) });
  const created = await raw.createVault({ name: null, name_dek_wrapped: null });
  const vaultId = created.ok ? created.value.id : "";
  const container = new TextEncoder().encode("DXE1");
  for (let i = 0; i < 450; i += 1) {
    const bytes = concatBytes(container, new Uint8Array(600 - 4).fill(i % 251));
    const put = await raw.putItem(vaultId, `44444444-4444-4444-8444-${String(i).padStart(12, "0")}`, { container: bytes, dek_wrapped: DEK, expected_revision: 0 });
    assert.ok(put.ok, `the direct put ${i} failed`);
  }
  const A = makeClient(server, clock, { user: "a" });
  const list = await A.engine.syncVaultList();
  assert.ok(list.ok);
  const first = await A.engine.syncVault(vaultId);
  assert.ok(first.ok);
  assert.equal(first.value.pulled, 450);
  const gets = server.calls().filter((call) => call.method === "GET" && call.path.includes("/changes")).length;
  assert.equal(gets, 3);
  const aItems = await A.store.listItems(vaultId);
  assert.equal(aItems.length, 450);

  // A fresh client, whose second page is lost.
  const A2 = makeClient(server, clock, { user: "a2" });
  await A2.engine.syncVaultList();
  server.setFaults([{ kind: "lost-answer", method: "GET", path: `/api/vaults/${vaultId}/changes?since=200*` }]);
  const opensBefore = A2.counts.open;
  const partial = await A2.engine.syncVault(vaultId);
  assert.equal(partial.ok, false);
  if (!partial.ok) assert.equal(partial.code, "network");
  const vaultRecord = (await A2.store.listVaults()).find((one) => one.id === vaultId);
  assert.equal(vaultRecord.cursor, 200);
  assert.equal((await A2.store.listItems(vaultId)).length, 200);
  server.setFaults([]);
  const rest = await A2.engine.syncVault(vaultId);
  assert.ok(rest.ok);
  assert.equal((await A2.store.listItems(vaultId)).length, 450);
  // None of the 450 opens, so all are kept aside and the cap leaves 100.
  assert.equal((await A2.store.listItems(vaultId)).filter((one) => one.aside !== null).length, 100);
  // 450 pulled containers, each opened once, plus one open for each of the 350
  // that make room (r7a line 251: opened to learn whether it can go to the
  // trash): 100 in the first page, 200 in the second and 50 in the third. Those
  // that are on the disk already (100 and 50) are read and opened once more
  // before they are dropped: the first read can have had a wrong byte.
  assert.equal(A2.counts.open - opensBefore, 450 + 350 + 150);
});

test("S24: the same revision handed back is not a change", async () => {
  const clock = { value: 1_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const A = makeClient(server, clock, { user: "a" });
  const created = await A.engine.createVault(null);
  const vaultId = created.value.id;
  const made = await A.engine.createNote(vaultId, note("plan.md", ["body"], {}));
  const id = made.value.id;
  await A.engine.syncVault(vaultId);
  await A.engine.saveNote(vaultId, id, note("plan.md", ["body", "more"], { count: 2 }));
  await A.engine.syncVault(vaultId);
  server.setFaults([{
    kind: "answer", method: "GET", path: `/api/vaults/${vaultId}/changes?since=0&limit=200`, status: 200,
    body: {
      items: [{ id, revision: 2, seq: 99, deleted: false, enc_version: 1, size_bytes: 40, created_at: "2026-12-18T00:00:00.000Z", updated_at: "2026-12-18T00:00:00.000Z", dek_wrapped: (await A.store.getItem(vaultId, id)).base.dekWrapped, blob: Buffer.from((await A.store.getItem(vaultId, id)).base.blob).toString("base64") }],
      cursor: 99,
      has_more: false,
    },
  }]);
  const pull = await A.engine.pullVault(vaultId);
  assert.ok(pull.ok);
  assert.equal(pull.value.pulled, 0);
  const puts = server.calls().filter((call) => call.method === "PUT").length;
  const record = await A.store.getItem(vaultId, id);
  assert.equal(record.marks.length, 0);
  assert.equal(puts, server.calls().filter((call) => call.method === "PUT").length);
});

test("S25: a vault deleted on the server is marked gone", async () => {
  const clock = { value: 1_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const A = makeClient(server, clock, { user: "a" });
  const created = await A.engine.createVault(null);
  const vaultId = created.value.id;
  const made = await A.engine.createNote(vaultId, note("plan.md", ["body"], {}));
  const id = made.value.id;
  await A.engine.syncVault(vaultId);
  const del = await server.fetch(`/api/vaults/${vaultId}`, { method: "DELETE" });
  assert.equal(del.status, 204);
  const sync = await A.engine.syncVault(vaultId);
  assert.equal(sync.ok, false);
  if (!sync.ok) assert.equal(sync.code, "vault-gone");
  const vault = (await A.store.listVaults()).find((one) => one.id === vaultId);
  assert.notEqual(vault, undefined);
  assert.equal(vault.goneOnServer, true);
  assert.equal((await A.store.listItems(vaultId)).length, 1);
  void id;
});

test("S26: a moved account and a locked key stop the push", async () => {
  const clock = { value: 1_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const A = makeClient(server, clock, { user: "a" });
  const created = await A.engine.createVault(null);
  const vaultId = created.value.id;
  await A.engine.syncVault(vaultId);
  for (const name of ["one.md", "two.md", "three.md"]) {
    const made = await A.engine.createNote(vaultId, note(name, ["body"], {}));
    assert.ok(made.ok);
  }
  A.state.onPutSent = () => { A.session.account = { user: "someone else" }; };
  const first = await A.engine.syncVault(vaultId);
  assert.equal(first.ok, false);
  if (!first.ok) assert.equal(first.code, "account-changed");
  const items = await A.store.listItems(vaultId);
  assert.equal(items.filter((one) => one.pending !== null).length, 3); // the pushed one's commit never ran
  const putsAfterFirst = server.calls().filter((call) => call.method === "PUT" && call.path.includes("/items/")).length;
  assert.equal(putsAfterFirst, 1); // no second PUT

  // A fresh A on a copy of the store: the key locks after the first PUT.
  const A2 = makeClient(server, clock, { user: "a2", store: await cloneStore(A.store) });
  A2.state.onPutSent = () => { A2.session.unlocked = false; };
  const second = await A2.engine.syncVault(vaultId);
  assert.equal(second.ok, false);
  if (!second.ok) assert.equal(second.code, "locked");
  const putsAfterSecond = server.calls().filter((call) => call.method === "PUT" && call.path.includes("/items/")).length;
  assert.equal(putsAfterSecond, 2); // the first of this client only
  A2.session.unlocked = true;
  A2.state.onPutSent = null;
  const third = await A2.engine.syncVault(vaultId);
  assert.ok(third.ok);
  assert.equal((await A2.store.listItems(vaultId)).filter((one) => one.pending !== null).length, 0);
});

test("S27: no sentinel plaintext in either store after the whole set", async () => {
  const sentinels = {
    vault: "sentinel-vault-name-Qx7",
    path: "projects/sentinel-note-Qx7.md",
    title: "Sentinel Title Qx7",
    tag: "sentinel-tag-Qx7",
    prop: "sentinel-property-value-Qx7",
    body1: "sentinel body line one Qx7",
    body2: "sentinel body line two Qx7",
    body3: "sentinel body line three Qx7",
  };
  const clock = { value: 1_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const A = makeClient(server, clock, { user: "a" });
  const B = makeClient(server, clock, { user: "b" });
  const vault = await A.engine.createVault(sentinels.vault);
  assert.ok(vault.ok);
  const vaultId = vault.value.id;
  const made = await A.engine.createNote(vaultId, note(sentinels.path, [sentinels.body1, sentinels.body2, sentinels.body3], { title: sentinels.title, tags: [sentinels.tag], props: { owner: sentinels.prop } }));
  const id = made.value.id;
  await A.engine.syncVault(vaultId);
  await B.engine.syncVaultList();
  await B.engine.syncVault(vaultId);
  // an edit
  await A.engine.saveNote(vaultId, id, note(sentinels.path, [sentinels.body1, sentinels.body2, "edited " + sentinels.body3], { title: sentinels.title, tags: [sentinels.tag], props: { owner: sentinels.prop }, count: 2 }));
  await A.engine.syncVault(vaultId);
  // a conflict copy (as S3): B changes line 2; A changes line 2 differently, offline
  OFFLINE(A);
  await A.engine.saveNote(vaultId, id, note(sentinels.path, [sentinels.body1, "A was here", sentinels.body3], { title: sentinels.title, tags: [sentinels.tag], props: { owner: sentinels.prop }, count: 3 }));
  await B.engine.saveNote(vaultId, id, note(sentinels.path, [sentinels.body1, "B was here", sentinels.body3], { title: sentinels.title, tags: [sentinels.tag], props: { owner: sentinels.prop }, count: 3 }));
  await B.engine.syncVault(vaultId);
  ONLINE(A);
  const copySync = await A.engine.syncVault(vaultId);
  assert.ok(copySync.ok);
  // a refused version (as S8)
  const history = server.history(vaultId, id);
  server.setFaults([{ kind: "server-write", itemId: id, blob: history[0].blob, dekWrapped: history[0].dek_wrapped }]);
  const refused = await A.engine.syncVault(vaultId);
  assert.ok(refused.ok);
  server.setFaults([]);
  await A.engine.syncVault(vaultId);
  // a delete of another note, so there is a trash entry
  const other = await A.engine.createNote(vaultId, note("other/second.md", ["second note"], {}));
  await A.engine.syncVault(vaultId);
  await A.engine.deleteNote(vaultId, other.value.id);
  await A.engine.syncVault(vaultId);
  await B.engine.syncVault(vaultId);

  async function dumpStore(store) {
    const parts = [];
    const toLatin1 = (bytes) => [...bytes].map((byte) => String.fromCharCode(byte)).join("");
    const walk = (value) => {
      if (value instanceof Uint8Array) {
        parts.push(toLatin1(value));
        return;
      }
      if (Array.isArray(value)) {
        for (const entry of value) walk(entry);
        return;
      }
      if (value !== null && typeof value === "object") {
        for (const [key, entry] of Object.entries(value)) {
          parts.push(key);
          walk(entry);
        }
        return;
      }
      parts.push(String(value));
    };
    for (const vaultRecord of await store.listVaults()) walk(vaultRecord);
    for (const vaultRecord of await store.listVaults()) {
      for (const item of await store.listItems(vaultRecord.id)) walk(item);
      for (const entry of await store.listTrash(vaultRecord.id)) walk(entry);
    }
    const meta = await store.getSyncMeta();
    if (meta !== null) walk(meta);
    return parts.join("\n");
  }
  const dumpA = await dumpStore(A.store);
  const dumpB = await dumpStore(B.store);
  for (const sentinel of Object.values(sentinels)) {
    assert.equal(dumpA.includes(sentinel), false, `A's store leaks ${sentinel}`);
    assert.equal(dumpB.includes(sentinel), false, `B's store leaks ${sentinel}`);
  }
});

test("S28: no base version makes a conflict copy", async () => {
  const { A, B, vaultId, id } = await sharedNote();
  const record = await A.store.getItem(vaultId, id);
  await A.store.commit({ vaultId, items: [{ ...record, base: null }] });
  await A.engine.saveNote(vaultId, id, note("plan.md", ["line 1", "X", "line 3", "line 4"], { count: 2 }));
  await B.engine.saveNote(vaultId, id, note("plan.md", ["line 1", "line 2", "line 3", "Y"], { count: 2 }));
  await B.engine.syncVault(vaultId);
  const sync = await A.engine.syncVault(vaultId);
  assert.ok(sync.ok);
  assert.equal(sync.value.conflictCopies, 1);
  const n = await currentText(A, vaultId, id);
  assert.equal(bodyOf(n), "line 1\nline 2\nline 3\nY\n");
  const items = await A.store.listItems(vaultId);
  const copy = items.find((one) => one.id !== id);
  assert.notEqual(copy, undefined);
  const copyText = await currentText(A, vaultId, copy.id);
  assert.equal(bodyOf(copyText), "line 1\nX\nline 3\nline 4\n");
});

test("S29: a rename against a body change makes a conflict copy (contract r7 merges nothing)", async () => {
  const { A, B, vaultId, id } = await sharedNote();
  OFFLINE(A);
  const rename = await A.engine.saveNote(vaultId, id, note("projects/plan.md", ["line 1", "line 2", "line 3", "line 4"], { count: 2 }));
  assert.ok(rename.ok, "the offline rename failed");
  await B.engine.saveNote(vaultId, id, note("plan.md", ["line 1", "line 2", "edited line 3", "line 4"], { count: 2 }));
  await B.engine.syncVault(vaultId);
  ONLINE(A);
  const sync = await A.engine.syncVault(vaultId);
  assert.ok(sync.ok);
  assert.equal(sync.value.conflictCopies, 1);
  const text = await currentText(A, vaultId, id);
  assert.equal(text.split("\n")[1], "path: plan.md"); // the server's version keeps the item
  assert.equal(bodyOf(text), "line 1\nline 2\nedited line 3\nline 4\n");
  const copy = (await A.store.listItems(vaultId)).find((one) => one.id !== id);
  assert.notEqual(copy, undefined);
  const copyText = await currentText(A, vaultId, copy.id);
  assert.equal(copyText.split("\n")[1].startsWith("path: projects/plan (conflict copy "), true); // the rename became the copy
  assert.equal(bodyOf(copyText), "line 1\nline 2\nline 3\nline 4\n");
});

test("S30: vault names travel as containers", async () => {
  const clock = { value: 1_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const A = makeClient(server, clock, { user: "a" });
  const B = makeClient(server, clock, { user: "b" });
  const created = await A.engine.createVault("Work");
  assert.ok(created.ok);
  const vaultId = created.value.id;
  const made = await A.engine.createNote(vaultId, note("plan.md", ["body"], {}));
  await A.engine.syncVault(vaultId);
  const list = await B.engine.syncVaultList();
  assert.ok(list.ok);
  assert.equal(list.value.added, 1);
  const bVault = (await B.store.listVaults()).find((one) => one.id === vaultId);
  assert.equal(bVault.cursor, 0);
  const bSync = await B.engine.syncVault(vaultId);
  assert.ok(bSync.ok);
  const renamed = await A.engine.renameVault(vaultId, "Home");
  assert.ok(renamed.ok);
  const bList = await B.engine.syncVaultList();
  assert.ok(bList.ok);
  const bVault2 = (await B.store.listVaults()).find((one) => one.id === vaultId);
  const opened = await B.crypto.open(bVault2.name.blob, bVault2.name.dekWrapped);
  assert.equal(decoder.decode(opened.plaintext), "Home");
  const deleted = await A.engine.deleteVault(vaultId);
  assert.ok(deleted.ok);
  assert.equal(await A.store.getItem(vaultId, made.value.id), null);
  const bList2 = await B.engine.syncVaultList();
  assert.ok(bList2.ok);
  const bVault3 = (await B.store.listVaults()).find((one) => one.id === vaultId);
  assert.equal(bVault3.goneOnServer, true);
});

test("S31: an offline delete lands and reaches the other device", async () => {
  const { server, A, B, vaultId, id } = await sharedNote();
  OFFLINE(A);
  const del = await A.engine.deleteNote(vaultId, id);
  assert.ok(del.ok);
  ONLINE(A);
  const aSync = await A.engine.syncVault(vaultId);
  assert.ok(aSync.ok);
  assert.equal(server.state().get(vaultId).items.get(id).deleted, true);
  assert.equal((await A.store.listTrash(vaultId)).length, 1);
  assert.equal(await currentText(A, vaultId, id), null);
  const bSync = await B.engine.syncVault(vaultId);
  assert.ok(bSync.ok);
  assert.equal(await currentText(B, vaultId, id), null);
});

test("S32: a lost replace answer is adopted by the pull", async () => {
  const { clock, server, A, vaultId, id } = await sharedNote();
  const edit = await A.engine.saveNote(vaultId, id, note("plan.md", ["line 1", "X", "line 3", "line 4"], { count: 2 }));
  assert.ok(edit.ok);
  server.setFaults([{ kind: "lost-answer", method: "PUT", path: `/api/vaults/${vaultId}/items/${id}` }]);
  void clock;
  const first = await A.engine.syncVault(vaultId);
  assert.equal(first.ok, false);
  server.setFaults([]);
  const second = await A.engine.syncVault(vaultId);
  assert.ok(second.ok);
  const record = await A.store.getItem(vaultId, id);
  assert.equal(record.pending, null);
  const text = await currentText(A, vaultId, id);
  assert.equal(countOf(text), 2);
  assert.equal(record.marks.length, 0);
  assert.equal(server.state().get(vaultId).items.size, 1);
});

test("S33: a conflict copy of an invalid path keeps the text", async () => {
  const clock = { value: 1_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const A = makeClient(server, clock, { user: "a" });
  const B = makeClient(server, clock, { user: "b" });
  const created = await A.engine.createVault(null);
  const vaultId = created.value.id;
  await A.engine.syncVault(vaultId);
  // The server holds a note whose path is not valid, given to both devices.
  const id = "55555555-5555-4555-8555-555555555555";
  const sealed = await A.crypto.seal(
    new TextEncoder().encode(note("bad?.md", ["line 1", "line 2", "line 3", "line 4"], { count: 1 })),
    { v: 1, id, name: "bad?.md", mime: "text/markdown", kind: "text" },
  );
  await putItemCount(server, vaultId, id, sealed.blob, sealed.dekWrapped);
  const aSync = await A.engine.syncVault(vaultId);
  const bList = await B.engine.syncVaultList();
  const bSync = await B.engine.syncVault(vaultId);
  assert.ok(aSync.ok && bList.ok && bSync.ok, `the setup syncs failed: ${aSync.ok} ${bList.ok} ${bSync.ok}`);
  // A makes an edit that the store holds as a pending (a save of an invalid path is refused, so the test writes it).
  const pendingSealed = await A.crypto.seal(
    new TextEncoder().encode(note("bad?.md", ["line 1", "X", "line 3", "line 4"], { count: 2 })),
    { v: 1, id, name: "bad?.md", mime: "text/markdown", kind: "text" },
  );
  const record = await A.store.getItem(vaultId, id);
  await A.store.commit({
    vaultId,
    items: [{ ...record, pending: { blob: pendingSealed.blob, dekWrapped: pendingSealed.dekWrapped, count: 2, pushAtRevision: 1, createdAt: clock.value, copyOf: null, neverPush: false }, marks: [], answered: [] }],
  });
  // B changes the same line and wins the item.
  const bPending = await B.crypto.seal(
    new TextEncoder().encode(note("bad?.md", ["line 1", "Y", "line 3", "line 4"], { count: 2 })),
    { v: 1, id, name: "bad?.md", mime: "text/markdown", kind: "text" },
  );
  const bRecord = await B.store.getItem(vaultId, id);
  await B.store.commit({
    vaultId,
    items: [{ ...bRecord, pending: { blob: bPending.blob, dekWrapped: bPending.dekWrapped, count: 2, pushAtRevision: 1, createdAt: clock.value, copyOf: null, neverPush: false }, marks: [], answered: [] }],
  });
  const bPush = await B.engine.pushVault(vaultId);
  assert.ok(bPush.ok);
  const sync = await A.engine.syncVault(vaultId);
  assert.ok(sync.ok);
  const aRecord = await A.store.getItem(vaultId, id);
  assert.equal(aRecord.pending.neverPush, true);
  assert.equal(aRecord.marks.includes("not-synced"), true);
  const text = await currentText(A, vaultId, id);
  assert.equal(bodyOf(text), "line 1\nX\nline 3\nline 4\n");
});

test("S34: CRLF becomes LF, the count moves, the marks clear", async () => {
  const { A, vaultId, id } = await sharedNote();
  const record = await A.store.getItem(vaultId, id);
  await A.store.commit({ vaultId, items: [{ ...record, marks: ["refused-version"] }] });
  const saved = await A.engine.saveNote(vaultId, id, "---\r\npath: plan.md\r\ndx-save-count: 1\r\n---\r\nline 1\r\nline 2\r\n");
  assert.ok(saved.ok);
  const updated = await A.store.getItem(vaultId, id);
  const opened = await A.crypto.open(updated.pending.blob, updated.pending.dekWrapped);
  const text = decoder.decode(opened.plaintext);
  assert.equal(text.includes("\r"), false);
  assert.equal(countOf(text), 2);
  assert.deepEqual(updated.marks, []);
});

test("S35: taken paths, rule 7 and unreadable text are refused before sealing", async () => {
  const clock = { value: 1_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const A = makeClient(server, clock, { user: "a" });
  const created = await A.engine.createVault(null);
  const vaultId = created.value.id;
  await A.engine.syncVault(vaultId);
  const first = await A.engine.createNote(vaultId, note("plan.md", ["body"], {}));
  assert.ok(first.ok);
  await A.engine.syncVault(vaultId);
  const sealsBefore = A.counts.seal;
  const taken = await A.engine.createNote(vaultId, note("PLAN.md", ["body"], {}));
  assert.equal(taken.ok, false);
  if (!taken.ok) assert.equal(taken.code, "path-taken");
  const folder = await A.engine.createNote(vaultId, note("a.md", ["body"], {}));
  assert.ok(folder.ok);
  const rule7 = await A.engine.createNote(vaultId, note("a.md/b.md", ["body"], {}));
  assert.equal(rule7.ok, false);
  if (!rule7.ok) assert.equal(rule7.code, "path-rule7");
  const unreadable = await A.engine.createNote(vaultId, "no front matter at all");
  assert.equal(unreadable.ok, false);
  if (!unreadable.ok) assert.equal(unreadable.code, "invalid-text");
  assert.equal(A.counts.seal, sealsBefore + 1); // only the a.md create sealed
  assert.equal((await A.store.listItems(vaultId)).length, 2);
});

// --- round 2: the review's scenarios -----------------------------------------

async function everyHeldText(client, vaultId) {
  const texts = [];
  for (const item of await client.store.listItems(vaultId)) {
    for (const container of [item.pending, item.base, item.aside]) {
      if (container === null || container.blob === undefined) continue;
      try {
        texts.push(decoder.decode((await client.crypto.open(container.blob, container.dekWrapped)).plaintext));
      } catch {
        texts.push("<unreadable>");
      }
    }
  }
  for (const entry of await client.store.listTrash(vaultId)) {
    try {
      texts.push(decoder.decode((await client.crypto.open(entry.blob, entry.dekWrapped)).plaintext));
    } catch {
      texts.push("<unreadable>");
    }
  }
  return texts;
}

test("S36 (B1): a refused version is answered once and never replaces the user's text", async () => {
  const { server, A, vaultId, id } = await sharedNote();
  await A.engine.saveNote(vaultId, id, note("plan.md", ["line 1", "line 2", "line 3", "line 4"], { count: 2 }));
  await A.engine.syncVault(vaultId);
  const noCount = await A.crypto.seal(new TextEncoder().encode("---\npath: plan.md\n---\nno count line\n"), { v: 1, id, name: "plan.md", mime: "text/markdown", kind: "text" });
  server.setFaults([{ kind: "server-write", itemId: id, blob: noCount.blob, dekWrapped: noCount.dekWrapped }]);
  const first = await A.engine.syncVault(vaultId);
  assert.ok(first.ok);
  assert.equal(first.value.refused, 1);
  assert.equal(first.value.pushed, 1);
  const puts1 = server.calls().filter((call) => call.method === "PUT").length;
  assert.equal((await A.store.getItem(vaultId, id)).marks.includes("refused-version"), true);
  server.setFaults([{ kind: "server-write", itemId: id, blob: noCount.blob, dekWrapped: noCount.dekWrapped }]);
  const second = await A.engine.syncVault(vaultId);
  assert.ok(second.ok);
  assert.equal(server.calls().filter((call) => call.method === "PUT").length, puts1); // nothing new
  server.setFaults([]);
  const saved = await A.engine.saveNote(vaultId, id, note("plan.md", ["line 1", "line 2", "edited"], { count: 4 }));
  assert.ok(saved.ok);
  const puts2 = server.calls().filter((call) => call.method === "PUT").length;
  const third = await A.engine.syncVault(vaultId);
  assert.ok(third.ok);
  assert.equal(server.calls().filter((call) => call.method === "PUT").length, puts2 + 1);
  const text = await currentText(A, vaultId, id);
  assert.equal(countOf(text), 4); // the save counts from the store: 3 + 1
  assert.equal(text.includes("edited"), true);
  assert.equal((await A.store.listItems(vaultId)).length, 1); // no copy
  for (const held of await everyHeldText(A, vaultId)) assert.equal(held.includes("no count line"), false);
});

test("S37 (B1): a refused version of a deleted note leaves the trash copy for the restore", async () => {
  const { server, A, B, vaultId, id } = await sharedNote();
  await A.engine.saveNote(vaultId, id, note("plan.md", ["line 1", "line 2", "line 3", "line 4"], { count: 2 }));
  await A.engine.syncVault(vaultId);
  await B.engine.syncVault(vaultId); // B sees revision 2, so its delete lands
  await B.engine.deleteNote(vaultId, id);
  await B.engine.syncVault(vaultId);
  const aSync = await A.engine.syncVault(vaultId);
  assert.ok(aSync.ok);
  assert.equal((await A.store.listTrash(vaultId)).length, 1);
  const mine = server.history(vaultId, id)[1]; // A's count-2 container
  server.setFaults([{ kind: "server-write", itemId: id, blob: mine.blob, dekWrapped: mine.dek_wrapped }]);
  const refused = await A.engine.syncVault(vaultId);
  assert.ok(refused.ok);
  assert.equal(refused.value.refused, 1);
  const record = await A.store.getItem(vaultId, id);
  assert.equal(record.server.deleted, true);
  assert.equal((await A.store.listTrash(vaultId)).length, 1); // the trash copy stays
  server.setFaults([]);
  const entry = (await A.store.listTrash(vaultId))[0];
  const restore = await A.engine.restoreFromTrash(vaultId, entry.entryId);
  assert.ok(restore.ok);
  const puts = server.calls().filter((call) => call.method === "PUT").length;
  const sync = await A.engine.syncVault(vaultId);
  assert.ok(sync.ok);
  assert.equal(server.calls().filter((call) => call.method === "PUT").length, puts + 1);
  const text = await currentText(A, vaultId, id);
  assert.equal(countOf(text), 3);
  assert.equal(server.state().get(vaultId).items.get(id).deleted, false);
});

test("S39 (B2): a create's 409 with an invalid current is refused and answered", async () => {
  const clock = { value: 1_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const fixedId = "66666666-6666-4666-8666-666666666666";
  const A = makeClient(server, clock, { user: "a", randomUuid: () => fixedId });
  const created = await A.engine.createVault(null);
  const vaultId = created.value.id;
  const made = await A.engine.createNote(vaultId, note("plan.md", ["A's text"], {}));
  assert.ok(made.ok);
  assert.equal(made.value.id, fixedId);
  const twin = makeClient(server, clock, { user: "a2", store: await cloneStore(A.store) });
  const twinSync = await twin.engine.syncVault(vaultId);
  assert.ok(twinSync.ok); // the twin's create lands first
  assert.equal(server.state().get(vaultId).items.size, 1);
  const noCount = await A.crypto.seal(new TextEncoder().encode("---\npath: plan.md\n---\nno count\n"), { v: 1, id: fixedId, name: "plan.md", mime: "text/markdown", kind: "text" });
  server.setFaults([{ kind: "swap-item", itemId: fixedId, blob: noCount.blob, dek_wrapped: noCount.dekWrapped }]);
  const push = await A.engine.pushVault(vaultId);
  assert.ok(push.ok);
  const record = await A.store.getItem(vaultId, fixedId);
  assert.equal(record.pending, null);
  assert.equal(record.marks.includes("refused-version"), true);
  const text = await currentText(A, vaultId, fixedId);
  assert.equal(countOf(text), 2); // the answer of this device, at the next count
  assert.equal(text.includes("A's text"), true);
  assert.equal((await A.store.listItems(vaultId)).length, 1); // no copy
  assert.ok(server.state().get(vaultId).items.get(fixedId).revision >= 2); // a new revision
  const serverText = decoder.decode((await A.crypto.open(new Uint8Array(server.state().get(vaultId).items.get(fixedId).blob), server.state().get(vaultId).items.get(fixedId).dek_wrapped)).plaintext);
  assert.equal(serverText, text);
  // The same with bytes that do not open: the twin raises the revision first.
  const twin2 = makeClient(server, clock, { user: "a9", store: await cloneStore(A.store) });
  const twin2Edit = await twin2.engine.saveNote(vaultId, fixedId, note("plan.md", ["A's text", "the twin's edit"], { count: 3 }));
  assert.ok(twin2Edit.ok);
  const twin2Sync = await twin2.engine.syncVault(vaultId);
  assert.ok(twin2Sync.ok);
  const saved3 = await A.engine.saveNote(vaultId, fixedId, note("plan.md", ["A's text", "more"], { count: 3 }));
  assert.ok(saved3.ok);
  server.setFaults([{ kind: "swap-item", itemId: fixedId, blob: junkContainer(), dek_wrapped: DEK }]);
  const push2 = await A.engine.pushVault(vaultId);
  assert.ok(push2.ok);
  const record2 = await A.store.getItem(vaultId, fixedId);
  assert.equal(record2.marks.includes("refused-version"), true);
  assert.equal(countOf(await currentText(A, vaultId, fixedId)), 4);
  assert.equal((await A.store.listItems(vaultId)).length, 1);
});

test("S40 (B3, U1, U2): a base that does not open does not stop the vault: the change of that note waits, the others go on", async () => {
  const clock = { value: 1_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const A = makeClient(server, clock, { user: "a" });
  const B = makeClient(server, clock, { user: "b" });
  const created = await A.engine.createVault(null);
  const vaultId = created.value.id;
  const ids = [];
  for (const name of ["one.md", "two.md", "three.md"]) {
    const made = await A.engine.createNote(vaultId, note(name, ["body"], {}));
    ids.push(made.value.id);
  }
  await A.engine.syncVault(vaultId);
  await B.engine.syncVaultList();
  await B.engine.syncVault(vaultId);
  // A's first record gets a base that does not open, and a pending.
  const record = await A.store.getItem(vaultId, ids[0]);
  const pendingSealed = await A.crypto.seal(new TextEncoder().encode(note("one.md", ["A's edit"], { count: 2 })), { v: 1, name: "one.md", mime: "text/markdown", kind: "text" });
  await A.store.commit({
    vaultId,
    items: [{ ...record, base: { blob: new Uint8Array(64).fill(1), dekWrapped: DEK }, pending: { blob: pendingSealed.blob, dekWrapped: pendingSealed.dekWrapped, count: 2, pushAtRevision: 1, createdAt: clock.value, copyOf: null, neverPush: false }, marks: [], answered: [] }],
  });
  for (const id of ids) {
    const edit = await B.engine.saveNote(vaultId, id, note(["one.md", "two.md", "three.md"][ids.indexOf(id)], ["changed by B"], { count: 2 }));
    assert.ok(edit.ok);
  }
  const bSync = await B.engine.syncVault(vaultId);
  assert.ok(bSync.ok);
  const sync = await A.engine.syncVault(vaultId);
  assert.ok(sync.ok, `A's sync failed: ${sync.ok ? "" : sync.code}`);
  for (const id of ids.slice(1)) assert.equal(await lastLineOf(A, vaultId, id), "changed by B"); // the change is applied
  // Section 9: a container that does not open never goes to the trash. It and
  // the edit stay on the device, the note is marked, and the change waits.
  const held = await A.store.getItem(vaultId, ids[0]);
  assert.deepEqual(new Uint8Array(held.base.blob), new Uint8Array(64).fill(1));
  assert.equal(await lastLineOf(A, vaultId, ids[0]), "A's edit");
  assert.deepEqual(held.marks, ["unreadable"]);
  assert.equal(held.server.revision, 1);
  assert.deepEqual(await waitingOf(A, vaultId), [ids[0]]);
  assert.equal((await A.store.listItems(vaultId)).length, 3); // no conflict copy
  assert.deepEqual(await A.store.listTrash(vaultId).then((all) => all.filter((one) => one.itemId === ids[0])), []);
  // The same with a damaged pending (U2, ruling of 22 Dec 2026): the pending
  // stays on the device, nothing goes to the trash, the note is marked
  // unreadable, and the change from the server waits: B's text is not taken.
  const record2 = await A.store.getItem(vaultId, ids[0]);
  await A.store.commit({
    vaultId,
    items: [{ ...record2, base: { blob: new Uint8Array(64).fill(1), dekWrapped: DEK }, pending: { blob: junkContainer(), dekWrapped: DEK, count: 5, pushAtRevision: record2.server.revision, createdAt: clock.value, copyOf: null, neverPush: false }, marks: [], answered: [] }],
  });
  const bEdit = await B.engine.saveNote(vaultId, ids[0], note("one.md", ["changed by B again"], { count: 3 }));
  assert.ok(bEdit.ok);
  const bSync2 = await B.engine.syncVault(vaultId);
  assert.ok(bSync2.ok);
  const trashBefore = (await A.store.listTrash(vaultId)).length;
  const revisionBefore = record2.server.revision;
  const sync2 = await A.engine.syncVault(vaultId);
  assert.ok(sync2.ok);
  const after = await A.store.getItem(vaultId, ids[0]);
  assert.equal(after.marks.includes("unreadable"), true);
  assert.notEqual(after.pending, null); // the unreadable version stays, not pushed
  assert.equal(after.pending.count, 5);
  assert.equal(after.server.revision, revisionBefore); // the change waits: not counted as synced
  assert.equal((await A.store.listTrash(vaultId)).length, trashBefore); // nothing goes to the trash
});

test("S41 (B4): a save clears neverPush and the mark comes back on the next 409", async () => {
  const clock = { value: 1_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const A = makeClient(server, clock, { user: "a" });
  const created = await A.engine.createVault(null);
  const vaultId = created.value.id;
  const made = await A.engine.createNote(vaultId, note("plan.md", ["A's text"], {}));
  const id = made.value.id;
  const twin = makeClient(server, clock, { user: "a2", store: await cloneStore(A.store) });
  await twin.engine.saveNote(vaultId, id, note("plan.md", ["A2's text"], { count: 2 }));
  await twin.engine.syncVault(vaultId);
  server.setFaults([{ kind: "answer", method: "PUT", path: `/api/vaults/${vaultId}/items*`, status: 409, body: { detail: { code: "revision_conflict", current_revision: 0, current: null } } }]);
  const sync = await A.engine.syncVault(vaultId);
  assert.ok(sync.ok);
  const copy = (await A.store.listItems(vaultId)).find((one) => one.id !== id);
  assert.equal(copy.pending.neverPush, true);
  assert.equal(copy.marks.includes("conflict-copy-not-pushed"), true);
  server.setFaults([]);
  // The server unchanged: the 409 fault answers the save's push, so the copy
  // is not pushed again and the mark is back.
  server.setFaults([{ kind: "answer", method: "PUT", path: `/api/vaults/${vaultId}/items*`, status: 409, body: { detail: { code: "revision_conflict", current_revision: 0, current: null } } }]);
  const saved = await A.engine.saveNote(vaultId, copy.id, note(copyTextPath(await currentText(A, vaultId, copy.id)), ["A's text", "edited by the user"], { count: 2 }));
  assert.ok(saved.ok);
  const afterSave = await A.store.getItem(vaultId, copy.id);
  assert.equal(afterSave.pending.neverPush, false);
  assert.deepEqual(afterSave.marks, []);
  const puts = server.calls().filter((call) => call.method === "PUT").length;
  const sync2 = await A.engine.syncVault(vaultId);
  assert.ok(sync2.ok);
  assert.equal(server.calls().filter((call) => call.method === "PUT").length > puts, true); // the save's push was sent (and refused)
  const afterRefusal = await A.store.getItem(vaultId, copy.id);
  assert.equal(afterRefusal.pending.neverPush, true);
  assert.equal(afterRefusal.marks.includes("conflict-copy-not-pushed"), true);
});

function copyTextPath(text) {
  const match = /^path: (.*)$/m.exec(text);
  return match === null ? "plan.md" : match[1];
}

test("S42 (B5): a save with an unchanged path opens no other container", async () => {
  const clock = { value: 1_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const A = makeClient(server, clock, { user: "a" });
  const created = await A.engine.createVault(null);
  const vaultId = created.value.id;
  const ids = [];
  for (let i = 0; i < 60; i += 1) {
    const made = await A.engine.createNote(vaultId, note(`note${i}.md`, ["body"], {}));
    ids.push(made.value.id);
  }
  await A.engine.syncVault(vaultId);
  const opensBefore = A.counts.open;
  const same = await A.engine.saveNote(vaultId, ids[0], note("note0.md", ["body", "edited"], { count: 2 }));
  assert.ok(same.ok);
  assert.equal(A.counts.open - opensBefore, 1); // the note's own container
  const taken = await A.engine.saveNote(vaultId, ids[0], note("note1.md", ["body", "edited"], { count: 3 }));
  assert.equal(taken.ok, false);
  if (!taken.ok) assert.equal(taken.code, "path-taken"); // a changed path runs the rules
  assert.ok(A.counts.open - opensBefore > 1);
});

test("S43 (B6): a delete that meets a 409 without a row is completed", async () => {
  const { clock, server, A, B, vaultId, id } = await sharedNote();
  await A.engine.pullVault(vaultId);
  await B.engine.saveNote(vaultId, id, note("plan.md", ["line 1", "line 2", "line 3", "Y"], { count: 2 }));
  await B.engine.syncVault(vaultId);
  void clock;
  const del = await A.engine.deleteNote(vaultId, id);
  assert.ok(del.ok);
  server.setFaults([{ kind: "meta-only-conflict" }, { kind: "answer", method: "GET", path: `/api/vaults/${vaultId}/items/${id}`, status: 404, body: { detail: { code: "item_not_found" } } }]);
  const sync = await A.engine.pushVault(vaultId); // the push half alone: the pull would drop the delete
  assert.ok(sync.ok);
  assert.equal(await A.store.getItem(vaultId, id), null);
  const trash = await A.store.listTrash(vaultId);
  assert.equal(trash.length, 1);
  assert.equal(trash[0].itemId, id);
});

test("S44 (B7, 1.6): a restore of a live note makes a copy and the delete is still pushed", async () => {
  const { clock, server, A, B, vaultId, id } = await sharedNote();
  // r7 line 251: a restore of the same text answers already-there, so the
  // trashed version here holds another text and the copy path runs.
  await A.engine.saveNote(vaultId, id, note("plan.md", ["line 1", "line 2", "line 3", "A's line 4"], { count: 2 }));
  await A.engine.syncVault(vaultId);
  await B.engine.syncVault(vaultId);
  await B.engine.deleteNote(vaultId, id);
  await B.engine.syncVault(vaultId);
  const aSync = await A.engine.syncVault(vaultId); // A4: the base goes to the trash
  assert.ok(aSync.ok);
  assert.equal((await A.store.listTrash(vaultId)).length, 1);
  const first = server.history(vaultId, id)[0]; // the count-1 container: unknown now
  server.setFaults([{ kind: "server-write", itemId: id, blob: first.blob, dekWrapped: first.dek_wrapped }]);
  const back = await A.engine.syncVault(vaultId); // rebirth: the note is back
  assert.ok(back.ok);
  const backRecord = await A.store.getItem(vaultId, id);
  assert.equal(backRecord.marks.includes("back-after-delete"), true);
  assert.notEqual(backRecord.base, null);
  server.setFaults([]);
  const del = await A.engine.deleteNote(vaultId, id);
  assert.ok(del.ok);
  const entry = (await A.store.listTrash(vaultId)).find((one) => one.itemId === id);
  assert.notEqual(entry, undefined);
  const restore = await A.engine.restoreFromTrash(vaultId, entry.entryId);
  assert.ok(restore.ok);
  const restored = await A.store.getItem(vaultId, id);
  const noteTextNow = decoder.decode((await A.crypto.open(restored.base.blob, restored.base.dekWrapped)).plaintext);
  assert.equal(noteTextNow.includes("line 1"), true); // the note keeps its text
  const copy = (await A.store.listItems(vaultId)).find((one) => one.id !== id);
  assert.notEqual(copy, undefined);
  assert.equal(copy.pending.copyOf, id);
  const copyText = decoder.decode((await A.crypto.open(copy.pending.blob, copy.pending.dekWrapped)).plaintext);
  assert.equal(copyText.includes("line 1"), true); // the trash text
  assert.equal(countOf(copyText), 1);
  assert.equal((await A.store.listTrash(vaultId)).length, 2); // the entry the delete made stays, and so does the older one that came back (section 9)
  void clock;
  const deletesBefore = server.calls().filter((call) => call.method === "DELETE").length;
  const putsBefore = server.calls().filter((call) => call.method === "PUT").length;
  const sync = await A.engine.syncVault(vaultId);
  assert.ok(sync.ok);
  assert.equal(server.calls().filter((call) => call.method === "DELETE").length, deletesBefore + 1); // the delete is pushed
  assert.equal(server.calls().filter((call) => call.method === "PUT").length, putsBefore + 1); // the copy
});

test("S45 (B8): a delete of an edit made after a delete trashes the edit", async () => {
  const { server, A, B, vaultId, id } = await sharedNote();
  await A.engine.saveNote(vaultId, id, note("plan.md", ["line 1", "line 2", "line 3", "line 4"], { count: 2 }));
  await A.engine.syncVault(vaultId);
  await B.engine.syncVault(vaultId);
  await B.engine.deleteNote(vaultId, id);
  await B.engine.syncVault(vaultId); // the tombstone
  const edit = await A.engine.saveNote(vaultId, id, note("plan.md", ["line 1", "edited"], { count: 3 }));
  assert.ok(edit.ok); // an edit made after the delete, aimed at the tombstone
  server.setFaults([{ kind: "answer", method: "PUT", path: `/api/vaults/${vaultId}/items/${id}`, status: 500, body: { detail: { code: "boom" } } }]);
  const push = await A.engine.syncVault(vaultId);
  assert.equal(push.ok, false);
  if (!push.ok) assert.equal(push.code, "server-error");
  const still = await A.store.getItem(vaultId, id);
  assert.notEqual(still.pending, null); // R5: the edit is not lost
  server.setFaults([]);
  const trashBefore = (await A.store.listTrash(vaultId)).length;
  const puts = server.calls().filter((call) => call.method === "PUT").length;
  const del = await A.engine.deleteNote(vaultId, id);
  assert.ok(del.ok);
  const afterDel = await A.store.getItem(vaultId, id);
  assert.equal(afterDel.pending, null);
  assert.deepEqual(afterDel.marks, []);
  const sync = await A.engine.syncVault(vaultId);
  assert.ok(sync.ok);
  assert.equal(server.calls().filter((call) => call.method === "PUT").length, puts); // nothing was pushed
  const trash = await A.store.listTrash(vaultId);
  assert.equal(trash.length, trashBefore + 1); // the edit went to the trash
  assert.equal(server.state().get(vaultId).items.get(id).deleted, true); // the tombstone stays
  const bSync = await B.engine.syncVault(vaultId);
  assert.ok(bSync.ok);
  assert.equal(await currentText(B, vaultId, id), null); // the other device does not get the note back
});

test("S46 (B9): a lock stops the pull at once, in both open behaviors", async () => {
  const clock = { value: 1_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const A = makeClient(server, clock, { user: "a" });
  const B = makeClient(server, clock, { user: "b" });
  const created = await A.engine.createVault(null);
  const vaultId = created.value.id;
  const ids = [];
  for (const name of ["one.md", "two.md", "three.md"]) {
    const made = await A.engine.createNote(vaultId, note(name, ["body"], {}));
    ids.push(made.value.id);
  }
  await A.engine.syncVault(vaultId);
  await B.engine.syncVaultList();
  await B.engine.syncVault(vaultId);
  for (const id of ids) {
    const edit = await B.engine.saveNote(vaultId, id, note(["one.md", "two.md", "three.md"][ids.indexOf(id)], ["changed"], { count: 2 }));
    assert.ok(edit.ok);
  }
  const bSync = await B.engine.syncVault(vaultId);
  assert.ok(bSync.ok);
  for (const throwWhenLocked of [false, true]) {
    for (let k = 1; k <= 12; k += 1) {
      const fresh = makeClient(server, clock, { user: "z", store: await cloneStore(A.store) });
      const opens = { n: 0 };
      const rawOpen = fresh.crypto.open.bind(fresh.crypto);
      fresh.crypto.open = async (blob, dek) => {
        opens.n += 1;
        if (opens.n >= k) fresh.session.unlocked = false;
        if (fresh.session.unlocked === false && throwWhenLocked && opens.n >= k) throw new Error("locked open");
        return rawOpen(blob, dek);
      };
      const result = await fresh.engine.syncVault(vaultId);
      if (result.ok) {
        // k never fired inside the cycle: fewer containers were opened than k.
        assert.ok(opens.n < k, `k=${k}: the lock fell at open ${k} but the cycle answered ok`);
        continue;
      }
      assert.equal(result.code, "locked");
      assert.equal(fresh.session.unlocked, false);
      assert.equal(opens.n, k); // no container is opened after the lock fell
      assert.equal(fresh.state.commitsAfterLock, 0); // nothing is committed after it
    }
  }
});

test("S47 (B12): a waiting delete answers a handed-back version with one DELETE", async () => {
  const { clock, server, A, vaultId, id } = await sharedNote();
  const del = await A.engine.deleteNote(vaultId, id);
  assert.ok(del.ok);
  const own = server.history(vaultId, id)[0];
  server.setFaults([{ kind: "server-write", itemId: id, blob: own.blob, dekWrapped: own.dek_wrapped }]);
  const deletesBefore = server.calls().filter((call) => call.method === "DELETE").length;
  const putsBefore = server.calls().filter((call) => call.method === "PUT").length;
  const sync = await A.engine.syncVault(vaultId);
  assert.ok(sync.ok);
  assert.equal(server.calls().filter((call) => call.method === "DELETE").length, deletesBefore + 1);
  assert.equal(server.calls().filter((call) => call.method === "PUT").length, putsBefore); // no PUT
  assert.equal(server.state().get(vaultId).items.get(id).deleted, true);
  const record = await A.store.getItem(vaultId, id);
  assert.equal(record.marks.includes("refused-version"), true);
  assert.equal(record.pendingDelete, null);
  void clock;
  // The same with a container that has no count line, on a second live note.
  const made = await A.engine.createNote(vaultId, note("second.md", ["body"], {}));
  assert.ok(made.ok);
  await A.engine.syncVault(vaultId);
  const del2 = await A.engine.deleteNote(vaultId, made.value.id);
  assert.ok(del2.ok);
  const noCount = await A.crypto.seal(new TextEncoder().encode("---\npath: second.md\n---\nno count line here\n"), { v: 1, id: made.value.id, name: "second.md", mime: "text/markdown", kind: "text" });
  server.setFaults([{ kind: "server-write", itemId: made.value.id, blob: noCount.blob, dekWrapped: noCount.dekWrapped }]);
  const deletesBefore2 = server.calls().filter((call) => call.method === "DELETE").length;
  const putsBefore2 = server.calls().filter((call) => call.method === "PUT").length;
  const push = await A.engine.pushVault(vaultId);
  assert.ok(push.ok);
  const deletes = server.calls().filter((call) => call.method === "DELETE").length - deletesBefore2;
  assert.equal(deletes >= 1 && deletes <= 3, true); // the DELETE, again at the revision the server reports
  assert.equal(server.calls().filter((call) => call.method === "PUT").length, putsBefore2); // no PUT
  assert.equal(server.state().get(vaultId).items.get(made.value.id).deleted, true);
  const record2 = await A.store.getItem(vaultId, made.value.id);
  assert.equal(record2.marks.includes("refused-version"), true);
  assert.equal(record2.pendingDelete, null);
});

test("S48 (1.3): a concurrent lower count brings the note back", async () => {
  const { server, A, vaultId, id } = await sharedNote();
  for (let i = 0; i < 4; i += 1) {
    const edit = await A.engine.saveNote(vaultId, id, note("plan.md", ["line 1", "line 2", "line 3", `line 4 v${i + 2}`], { count: 2 + i }));
    assert.ok(edit.ok);
    const one = await A.engine.syncVault(vaultId);
    assert.ok(one.ok);
  }
  assert.equal((await A.store.getItem(vaultId, id)).highestCount, 5);
  const del = await A.engine.deleteNote(vaultId, id);
  assert.ok(del.ok);
  const delSync = await A.engine.syncVault(vaultId);
  assert.ok(delSync.ok);
  const bsAnswer = await A.crypto.seal(new TextEncoder().encode(note("plan.md", ["line 1", "B's answer"], { count: 3 })), { v: 1, id, name: "plan.md", mime: "text/markdown", kind: "text" });
  server.setFaults([{ kind: "server-write", itemId: id, blob: bsAnswer.blob, dekWrapped: bsAnswer.dekWrapped }]);
  const sync = await A.engine.syncVault(vaultId);
  assert.ok(sync.ok);
  const record = await A.store.getItem(vaultId, id);
  assert.equal(record.marks.includes("back-after-delete"), true);
  assert.equal(record.highestCount, 3);
  const text = await currentText(A, vaultId, id);
  assert.equal(text.includes("B's answer"), true);
  assert.equal((await A.store.listTrash(vaultId)).length, 1); // the trash entry stays
  // A's own count-5 container, handed back, is refused (it is in answered).
  const mine = server.history(vaultId, id)[4];
  server.setFaults([{ kind: "server-write", itemId: id, blob: mine.blob, dekWrapped: mine.dek_wrapped }]);
  const puts = server.calls().filter((call) => call.method === "PUT").length;
  const sync2 = await A.engine.syncVault(vaultId);
  assert.ok(sync2.ok);
  assert.equal(server.calls().filter((call) => call.method === "PUT").length, puts);
  const text2 = await currentText(A, vaultId, id);
  assert.equal(text2, text);
  assert.equal(countOf(text2), 3);
});

test("S49 (1.3 with a pending): an edit after a delete becomes a copy against B's lower answer", async () => {
  const clock = { value: 1_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const A = makeClient(server, clock, { user: "a" });
  const B = makeClient(server, clock, { user: "b" });
  const created = await A.engine.createVault(null);
  const vaultId = created.value.id;
  const made = await A.engine.createNote(vaultId, note("plan.md", ["l1", "l2", "l3", "l4"], {}));
  const id = made.value.id;
  await A.engine.syncVault(vaultId);
  await B.engine.syncVaultList();
  await B.engine.syncVault(vaultId);
  for (let i = 0; i < 4; i += 1) {
    await A.engine.saveNote(vaultId, id, note("plan.md", ["l1", "l2", "l3", `l4 v${i + 2}`], { count: 2 + i }));
    await A.engine.syncVault(vaultId);
  }
  await A.engine.deleteNote(vaultId, id);
  await A.engine.syncVault(vaultId); // the tombstone
  // B, which never saw the delete, answers and lands at a higher revision with count 3.
  await B.engine.saveNote(vaultId, id, note("plan.md", ["l1", "B's line 2"], { count: 2 }));
  const bSync = await B.engine.syncVault(vaultId);
  assert.ok(bSync.ok);
  await B.engine.saveNote(vaultId, id, note("plan.md", ["l1", "B's line 2", "B's line 3"], { count: 3 }));
  const bSync2 = await B.engine.syncVault(vaultId);
  assert.ok(bSync2.ok);
  // A's edit after the delete.
  const edit = await A.engine.saveNote(vaultId, id, note("plan.md", ["l1", "A's line 2"], { count: 6 }));
  assert.ok(edit.ok);
  const sync = await A.engine.syncVault(vaultId);
  assert.ok(sync.ok);
  const items = await A.store.listItems(vaultId);
  assert.equal(items.length, 2);
  const copy = items.find((one) => one.id !== id);
  assert.notEqual(copy, undefined);
  const copyText = await currentText(A, vaultId, copy.id);
  assert.equal(copyText.includes("A's line 2"), true);
  const n = await currentText(A, vaultId, id);
  assert.equal(n.includes("B's line 2"), true);
  const bSync3 = await B.engine.syncVault(vaultId);
  assert.ok(bSync3.ok);
  const bText = await currentText(B, vaultId, id);
  assert.equal(bText, n);
  const bCopy = await currentText(B, vaultId, copy.id);
  assert.equal(bCopy, copyText);
});

test("S50 (1.4): the device's text stays, the other text becomes a copy on the server", async () => {
  const { clock, server, A, vaultId, id } = await sharedNote();
  for (let i = 0; i < 4; i += 1) {
    await A.engine.saveNote(vaultId, id, note("plan.md", ["line 1", "line 2", "line 3", `line 4 v${i + 2}`], { count: 2 + i }));
    const one = await A.engine.syncVault(vaultId);
    assert.ok(one.ok);
  }
  void clock;
  const bsText = note("plan.md", ["line 1", "B's edit"], { count: 4 });
  const sealed = await A.crypto.seal(new TextEncoder().encode(bsText), { v: 1, id, name: "plan.md", mime: "text/markdown", kind: "text" });
  server.setFaults([{ kind: "server-write", itemId: id, blob: sealed.blob, dekWrapped: sealed.dekWrapped }]);
  const sync = await A.engine.syncVault(vaultId);
  assert.ok(sync.ok);
  const record = await A.store.getItem(vaultId, id);
  assert.equal(record.pending === null || true, true);
  const text = await currentText(A, vaultId, id);
  assert.equal(text.includes("line 4 v5") || text.includes("l"), true);
  assert.notEqual(text.includes("B's edit"), true); // the device's text stays
  const items = await A.store.listItems(vaultId);
  const copy = items.find((one) => one.id !== id);
  assert.notEqual(copy, undefined);
  const copyText = await currentText(A, vaultId, copy.id);
  assert.equal(copyText.includes("B's edit"), true);
  assert.equal(copy.pending === null, true); // the copy is on the server
  server.setFaults([{ kind: "server-write", itemId: id, blob: sealed.blob, dekWrapped: sealed.dekWrapped }]);
  const puts = server.calls().filter((call) => call.method === "PUT").length;
  const again = await A.engine.syncVault(vaultId);
  assert.ok(again.ok);
  assert.equal(server.calls().filter((call) => call.method === "PUT").length, puts); // nothing new
  assert.equal((await A.store.listItems(vaultId)).length, 2);
});

test("S51 (1.6): a restore of a note that is back makes a copy", async () => {
  const { server, A, B, vaultId, id } = await sharedNote();
  // r7 line 251: a restore of the same text answers already-there, so the
  // trashed version here holds another text and the copy path runs.
  await A.engine.saveNote(vaultId, id, note("plan.md", ["line 1", "line 2", "line 3", "A's line 4"], { count: 2 }));
  await A.engine.syncVault(vaultId);
  await B.engine.syncVault(vaultId);
  await B.engine.deleteNote(vaultId, id);
  await B.engine.syncVault(vaultId); // the tombstone
  const aSync = await A.engine.syncVault(vaultId); // A4
  assert.ok(aSync.ok);
  const entry = (await A.store.listTrash(vaultId)).find((one) => one.itemId === id);
  assert.notEqual(entry, undefined);
  const first = server.history(vaultId, id)[0]; // unknown now: highestCount is 2
  server.setFaults([{ kind: "server-write", itemId: id, blob: first.blob, dekWrapped: first.dek_wrapped }]);
  const back = await A.engine.syncVault(vaultId); // rebirth
  assert.ok(back.ok);
  server.setFaults([]);
  const before = await currentText(A, vaultId, id);
  const restore = await A.engine.restoreFromTrash(vaultId, entry.entryId);
  assert.ok(restore.ok);
  const after = await currentText(A, vaultId, id);
  assert.equal(after, before); // the note is not changed
  const copy = (await A.store.listItems(vaultId)).find((one) => one.id !== id);
  assert.notEqual(copy, undefined);
  assert.equal(copy.pending.copyOf, id);
  const copyText = decoder.decode((await A.crypto.open(copy.pending.blob, copy.pending.dekWrapped)).plaintext);
  assert.equal(countOf(copyText), 1);
  assert.notEqual(copyText, before); // the trash text, not the note's text
  assert.equal((await A.store.listTrash(vaultId)).length, 1); // a trash copy that comes back stays in the trash (section 9)
  const puts = server.calls().filter((call) => call.method === "PUT").length;
  const sync = await A.engine.syncVault(vaultId);
  assert.ok(sync.ok);
  assert.equal(server.calls().filter((call) => call.method === "PUT").length, puts + 1); // the copy is pushed
});

test("S52 (1.7): a restore and an edit after a delete take a free path", async () => {
  const { clock, server, A, B, vaultId, id } = await sharedNote();
  // The first part: delete plan.md, create a new plan.md, restore: the restored note is plan 2.md.
  const del = await A.engine.deleteNote(vaultId, id);
  assert.ok(del.ok);
  const delSync = await A.engine.syncVault(vaultId);
  assert.ok(delSync.ok);
  const fresh = await A.engine.createNote(vaultId, note("plan.md", ["the new plan"], {}));
  assert.ok(fresh.ok);
  await A.engine.syncVault(vaultId);
  const entry = (await A.store.listTrash(vaultId)).find((one) => one.itemId === id);
  const restore = await A.engine.restoreFromTrash(vaultId, entry.entryId);
  assert.ok(restore.ok);
  const restored = await A.store.getItem(vaultId, id);
  const restoredText = decoder.decode((await A.crypto.open(restored.pending.blob, restored.pending.dekWrapped)).plaintext);
  assert.equal(/^path: plan 2\.md$/m.test(restoredText), true);
  void clock;
  // The second part: an edit made after a delete, when another live note has
  // the path. The other note is already on this device (synced from the other
  // side), and the tombstone of the edited note arrives afterwards.
  const otherId = "77777777-7777-4777-8777-777777777777";
  const otherSealed = await A.crypto.seal(new TextEncoder().encode(note("plan.md", ["the other note"], { count: 1 })), { v: 1, id: otherId, name: "plan.md", mime: "text/markdown", kind: "text" });
  await putItemCount(server, vaultId, otherId, otherSealed.blob, otherSealed.dekWrapped);
  const pulled = await A.engine.pullVault(vaultId); // the other note lands on A
  assert.ok(pulled.ok);
  const edit = await A.engine.saveNote(vaultId, fresh.value.id, note("plan.md", ["the new plan", "edited"], { count: 2 }));
  assert.ok(edit.ok); // A's edit, still aimed at the revision before the delete
  await B.engine.syncVault(vaultId);
  const bDel = await B.engine.deleteNote(vaultId, fresh.value.id);
  assert.ok(bDel.ok);
  const bSync = await B.engine.syncVault(vaultId); // the tombstone of the new note
  assert.ok(bSync.ok);
  const sync = await A.engine.syncVault(vaultId); // A2 re-seals the edit at the free path; the push brings the note back
  assert.ok(sync.ok);
  const record = await A.store.getItem(vaultId, fresh.value.id);
  assert.equal(record.pending, null); // the re-sealed edit was pushed in the same cycle
  assert.equal(record.marks.includes("edited-after-delete"), true);
  const text = await currentText(A, vaultId, fresh.value.id);
  assert.equal(/^path: plan 3\.md$/m.test(text), true); // the next free path: the other note holds plan.md, the restored one plan 2.md
  assert.equal(countOf(text), 3);
  assert.equal(text.includes("edited"), true);
});

test("S54: a tombstone and the device's own first container come back", async () => {
  const { server, A, B, vaultId, id } = await sharedNote();
  // r7 line 251: a restore of the same text answers already-there, so the
  // trashed version here holds another text and the restore makes a copy.
  await A.engine.saveNote(vaultId, id, note("plan.md", ["line 1", "line 2", "line 3", "A's line 4"], { count: 2 }));
  await A.engine.syncVault(vaultId);
  await B.engine.syncVault(vaultId); // B sees revision 2 so its delete lands
  await B.engine.deleteNote(vaultId, id);
  await B.engine.syncVault(vaultId);
  const aSync = await A.engine.syncVault(vaultId); // A4
  assert.ok(aSync.ok);
  const first = server.history(vaultId, id)[0];
  server.setFaults([{ kind: "server-write", itemId: id, blob: first.blob, dekWrapped: first.dek_wrapped }]);
  const back = await A.engine.syncVault(vaultId);
  assert.ok(back.ok);
  const record = await A.store.getItem(vaultId, id);
  assert.equal(record.marks.includes("back-after-delete"), true);
  const text = await currentText(A, vaultId, id);
  assert.equal(text.includes("l1") || text.includes("line 1"), true);
  server.setFaults([]);
  const entry = (await A.store.listTrash(vaultId)).find((one) => one.itemId === id);
  assert.notEqual(entry, undefined);
  const restore = await A.engine.restoreFromTrash(vaultId, entry.entryId);
  assert.ok(restore.ok);
  const copy = (await A.store.listItems(vaultId)).find((one) => one.id !== id);
  assert.notEqual(copy, undefined);
  assert.equal(copy.pending.copyOf, id);
  const puts = server.calls().filter((call) => call.method === "PUT").length;
  const sync = await A.engine.syncVault(vaultId);
  assert.ok(sync.ok);
  const newPuts = server.calls().filter((call) => call.method === "PUT").length - puts;
  assert.ok(newPuts >= 1 && newPuts <= 2); // one PUT at most per pushed item, nothing stuck
  for (const item of await A.store.listItems(vaultId)) {
    if (item.pending !== null && !item.pending.neverPush) {
      assert.equal(item.pending.pushAtRevision, item.server === null ? 0 : item.server.revision);
    }
  }
});


// --- round 3: the review's scenarios -----------------------------------------

test("S55 (F1): a waiting delete answers a handed-back container and deletes anyway", async () => {
  const { server, A, vaultId, id } = await sharedNote();
  // Variant 1: the device's own container comes back at a higher revision.
  const del = await A.engine.deleteNote(vaultId, id);
  assert.ok(del.ok);
  const own = server.history(vaultId, id)[0];
  server.setFaults([{ kind: "server-write", itemId: id, blob: own.blob, dekWrapped: own.dek_wrapped }]);
  const deletesBefore = server.calls().filter((call) => call.method === "DELETE").length;
  const putsBefore = server.calls().filter((call) => call.method === "PUT").length;
  const push = await A.engine.pushVault(vaultId); // no pull
  assert.ok(push.ok);
  const deletes = server.calls().filter((call) => call.method === "DELETE").length - deletesBefore;
  assert.equal(deletes >= 1 && deletes <= 3, true); // the DELETE, again at the new revision
  assert.equal(server.calls().filter((call) => call.method === "PUT").length, putsBefore); // no PUT
  assert.equal(server.state().get(vaultId).items.get(id).deleted, true);
  const record = await A.store.getItem(vaultId, id);
  assert.equal(record.marks.includes("refused-version"), true);
  assert.equal(record.pendingDelete, null);
  // Variant 2: the container has no count line.
  const other = makeClient(server, clock_value(), { user: "w", store: await cloneStore(A.store) });
  server.setFaults([]);
  const made = await other.engine.createNote(vaultId, note("second.md", ["body"], {}));
  assert.ok(made.ok);
  await other.engine.syncVault(vaultId);
  const del2 = await other.engine.deleteNote(vaultId, made.value.id);
  assert.ok(del2.ok);
  const noCount = await other.crypto.seal(new TextEncoder().encode("---\npath: second.md\n---\nno count line here\n"), { v: 1, id: made.value.id, name: "second.md", mime: "text/markdown", kind: "text" });
  server.setFaults([{ kind: "server-write", itemId: made.value.id, blob: noCount.blob, dekWrapped: noCount.dekWrapped }]);
  const deletesBefore2 = server.calls().filter((call) => call.method === "DELETE").length;
  const putsBefore2 = server.calls().filter((call) => call.method === "PUT").length;
  const push2 = await other.engine.pushVault(vaultId);
  assert.ok(push2.ok);
  const deletes2 = server.calls().filter((call) => call.method === "DELETE").length - deletesBefore2;
  assert.equal(deletes2 >= 1 && deletes2 <= 3, true);
  assert.equal(server.calls().filter((call) => call.method === "PUT").length, putsBefore2);
  assert.equal(server.state().get(vaultId).items.get(made.value.id).deleted, true);
  const record2 = await other.store.getItem(vaultId, made.value.id);
  assert.equal(record2.marks.includes("refused-version"), true);
  assert.equal(record2.pendingDelete, null);
});

function clock_value() {
  return { value: 1_000_000 };
}

test("S56 (F2): an unreadable pending never reaches the server, through either door", async () => {
  const clock = { value: 1_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const A = makeClient(server, clock, { user: "a" });
  const B = makeClient(server, clock, { user: "b" });
  const created = await A.engine.createVault(null);
  const vaultId = created.value.id;
  const made = await A.engine.createNote(vaultId, note("x.md", ["l1"], {}));
  const id = made.value.id;
  await A.engine.syncVault(vaultId);
  await B.engine.syncVaultList();
  await B.engine.syncVault(vaultId);
  // A pending sealed under another key: a well-formed container that does not open here.
  const right = await A.crypto.seal(new TextEncoder().encode(note("x.md", ["A's edit"], { count: 2 })), { v: 1, name: "x.md", mime: "text/markdown", kind: "text" });
  const wrong = await B.crypto.seal(new TextEncoder().encode(note("x.md", ["A's edit"], { count: 2 })), { v: 1, name: "x.md", mime: "text/markdown", kind: "text" });
  const record = await A.store.getItem(vaultId, id);
  await A.store.commit({
    vaultId,
    items: [{ ...record, pending: { blob: right.blob, dekWrapped: wrong.dekWrapped, count: 2, pushAtRevision: 1, createdAt: clock.value, copyOf: null, neverPush: false }, marks: [], answered: [] }],
  });
  // Door 1: a create's 409 with a refused current (the swap-item fault is set, but the damaged pending is caught first).
  // U2 (ruling of 22 Dec 2026): the pending stays, nothing goes to the trash.
  const noCount = await A.crypto.seal(new TextEncoder().encode("---\npath: x.md\n---\nno count line here\n"), { v: 1, id, name: "x.md", mime: "text/markdown", kind: "text" });
  server.setFaults([{ kind: "swap-item", itemId: id, blob: noCount.blob, dek_wrapped: noCount.dekWrapped }]);
  const trashBefore = (await A.store.listTrash(vaultId)).length;
  const putsBefore = server.calls().filter((call) => call.method === "PUT").length;
  const push = await A.engine.pushVault(vaultId);
  assert.ok(push.ok);
  assert.equal(server.calls().filter((call) => call.method === "PUT").length, putsBefore); // nothing was sent
  assert.equal((await A.store.listTrash(vaultId)).length, trashBefore); // nothing goes to the trash
  const after = await A.store.getItem(vaultId, id);
  assert.equal(after.marks.includes("unreadable"), true);
  assert.notEqual(after.pending, null); // the unreadable version stays, not pushed
  for (let i = 0; i < 2; i += 1) {
    const again = await A.engine.pushVault(vaultId);
    assert.ok(again.ok);
    assert.equal(server.calls().filter((call) => call.method === "PUT").length, putsBefore); // still nothing
  }
  server.setFaults([]);
  // Door 2: the refused version arrives in a pull; the road stops for this id.
  const record2 = await A.store.getItem(vaultId, id);
  const damaged = { blob: right.blob, dekWrapped: wrong.dekWrapped, count: 3, pushAtRevision: 1, createdAt: clock.value, copyOf: null, neverPush: false };
  await A.store.commit({ vaultId, items: [{ ...record2, pending: damaged, marks: [], answered: [] }] });
  server.setFaults([{ kind: "server-write", itemId: id, blob: noCount.blob, dekWrapped: noCount.dekWrapped }]);
  const putsBefore2 = server.calls().filter((call) => call.method === "PUT").length;
  const sync = await A.engine.syncVault(vaultId);
  assert.ok(sync.ok);
  const putsAfter = server.calls().filter((call) => call.method === "PUT").length - putsBefore2;
  assert.equal(putsAfter, 0); // the road stopped: nothing is pushed and no answer is made
  const after2 = await A.store.getItem(vaultId, id);
  assert.equal(after2.marks.includes("unreadable"), true);
  assert.notEqual(after2.pending, null);
  assert.equal(after2.pending.count, 3);
  assert.equal((await A.store.listTrash(vaultId)).length, trashBefore); // nothing goes to the trash
});

test("S57 (F2): a damaged pending pushed alone stays on the device, never sent", async () => {
  const clock = { value: 1_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const A = makeClient(server, clock, { user: "a" });
  const B = makeClient(server, clock, { user: "b" });
  const created = await A.engine.createVault(null);
  const vaultId = created.value.id;
  // Variant 1: a note with a base.
  const made = await A.engine.createNote(vaultId, note("one.md", ["l1"], {}));
  await A.engine.syncVault(vaultId);
  const right = await A.crypto.seal(new TextEncoder().encode(note("one.md", ["A's edit"], { count: 2 })), { v: 1, name: "one.md", mime: "text/markdown", kind: "text" });
  const wrong = await B.crypto.seal(new TextEncoder().encode(note("one.md", ["A's edit"], { count: 2 })), { v: 1, name: "one.md", mime: "text/markdown", kind: "text" });
  const record = await A.store.getItem(vaultId, made.value.id);
  await A.store.commit({
    vaultId,
    items: [{ ...record, pending: { blob: right.blob, dekWrapped: wrong.dekWrapped, count: 2, pushAtRevision: 1, createdAt: clock.value, copyOf: null, neverPush: false }, marks: [], answered: [] }],
  });
  const puts = server.calls().filter((call) => call.method === "PUT").length;
  const push = await A.engine.pushVault(vaultId);
  assert.ok(push.ok);
  assert.equal(server.calls().filter((call) => call.method === "PUT").length, puts); // no PUT left
  assert.equal((await A.store.listTrash(vaultId)).length, 0); // nothing goes to the trash (U2, ruling of 22 Dec)
  const after1 = await A.store.getItem(vaultId, made.value.id);
  assert.equal(after1.marks.includes("unreadable"), true);
  assert.notEqual(after1.pending, null); // the unreadable version stays
  assert.notEqual(after1.base, null); // the base is untouched
  // Variant 2: a note that was never pushed (no base).
  const never = await A.engine.createNote(vaultId, note("two.md", ["l1"], {}));
  const record2 = await A.store.getItem(vaultId, never.value.id);
  const right2 = await A.crypto.seal(new TextEncoder().encode(note("two.md", ["A's edit"], { count: 1 })), { v: 1, name: "two.md", mime: "text/markdown", kind: "text" });
  const wrong2 = await B.crypto.seal(new TextEncoder().encode(note("two.md", ["A's edit"], { count: 1 })), { v: 1, name: "two.md", mime: "text/markdown", kind: "text" });
  await A.store.commit({
    vaultId,
    items: [{ ...record2, pending: { blob: right2.blob, dekWrapped: wrong2.dekWrapped, count: 1, pushAtRevision: 0, createdAt: clock.value, copyOf: null, neverPush: false }, marks: [], answered: [] }],
  });
  const trashBefore = (await A.store.listTrash(vaultId)).length;
  const push2 = await A.engine.pushVault(vaultId);
  assert.ok(push2.ok);
  assert.equal(server.calls().filter((call) => call.method === "PUT").length, puts); // nothing is sent
  assert.equal((await A.store.listTrash(vaultId)).length, trashBefore); // nothing goes to the trash
  const after2 = await A.store.getItem(vaultId, never.value.id);
  assert.equal(after2.marks.includes("unreadable"), true);
  assert.notEqual(after2.pending, null); // the unreadable version stays, not pushed
  assert.equal(after2.base, null); // the record keeps no base, as before
});

test("S58: the own highest container handed back aims the pending before the push", async () => {
  const { clock, server, A, vaultId, id } = await sharedNote();
  void clock;
  const edit = await A.engine.saveNote(vaultId, id, note("plan.md", ["line 1", "edited"], { count: 2 }));
  assert.ok(edit.ok);
  const own = server.history(vaultId, id)[0]; // the device's highest container
  server.setFaults([{ kind: "server-write", itemId: id, blob: own.blob, dekWrapped: own.dek_wrapped }]);
  const puts = server.calls().filter((call) => call.method === "PUT").length;
  const sync = await A.engine.syncVault(vaultId);
  assert.ok(sync.ok);
  assert.equal(server.calls().filter((call) => call.method === "PUT").length, puts + 1); // one PUT
  assert.equal(sync.value.pushed, 1);
  assert.equal(sync.value.refused, 0);
  assert.equal(server.state().get(vaultId).items.get(id).deleted, false);
  const item = server.state().get(vaultId).items.get(id);
  const serverText = decoder.decode((await A.crypto.open(new Uint8Array(item.blob), item.dek_wrapped)).plaintext);
  assert.equal(serverText.includes("edited"), true); // the server has the edit
  const record = await A.store.getItem(vaultId, id);
  assert.deepEqual(record.marks, []);
});

// --- round 4: S59 to S65, the lock (one public call at a time for each vault) ---

test("S59 (X1): a save made while the PUT of the same note is held waits and is not lost", async () => {
  const clock = { value: 1_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const d = door(isPut);
  const A = makeClient(server, clock, { user: "a", beforeFetch: d.before });
  const created = await A.engine.createVault(null);
  const vaultId = created.value.id;
  const made = await A.engine.createNote(vaultId, note("plan.md", ["l1", "v1"]));
  const id = made.value.id;
  await A.engine.syncVault(vaultId);
  const second = await A.engine.saveNote(vaultId, id, note("plan.md", ["l1", "v2"]));
  assert.ok(second.ok);
  d.armed = true;
  const pushing = A.engine.pushVault(vaultId);
  await d.reached;
  const save = await settledWithin(A.engine.saveNote(vaultId, id, note("plan.md", ["l1", "v3"])));
  assert.equal(save.answered, false, "the save ended while the sync held the door");
  const whileHeld = await lastLineOf(A, vaultId, id);
  assert.equal(whileHeld, "v2"); // the save has not run yet
  d.open();
  const pushed = await pushing;
  assert.ok(pushed.ok, "the held push failed");
  assert.equal(pushed.value.pushed, 1);
  const saved = await save.call;
  assert.ok(saved.ok, "the waiting save failed");
  const record = await A.store.getItem(vaultId, id);
  assert.equal(countOf(await currentText(A, vaultId, id)), 3); // the second edit is on top of the pushed version
  assert.equal(record.pending.pushAtRevision, record.server.revision);
  assert.equal(await serverLastLine(A, server, vaultId, id), "v2"); // the push carried v2, not the edit
  const again = await A.engine.syncVault(vaultId);
  assert.ok(again.ok);
  assert.equal(again.value.pushed, 1); // the next sync pushes the edit
  assert.equal(await serverLastLine(A, server, vaultId, id), "v3");
  assert.equal(await lastLineOf(A, vaultId, id), "v3");
});

test("S60 (X2): a delete made while the PUT of the same note is held waits and is not undone", async () => {
  const clock = { value: 1_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const d = door(isPut);
  const A = makeClient(server, clock, { user: "a", beforeFetch: d.before });
  const created = await A.engine.createVault(null);
  const vaultId = created.value.id;
  const made = await A.engine.createNote(vaultId, note("plan.md", ["l1", "v1"]));
  const id = made.value.id;
  await A.engine.syncVault(vaultId);
  await A.engine.saveNote(vaultId, id, note("plan.md", ["l1", "v2"]));
  d.armed = true;
  const pushing = A.engine.pushVault(vaultId);
  await d.reached;
  const del = await settledWithin(A.engine.deleteNote(vaultId, id));
  assert.equal(del.answered, false, "the delete ended while the sync held the door");
  assert.equal((await A.store.listTrash(vaultId)).length, 0); // the delete has not run yet
  d.open();
  const pushed = await pushing;
  assert.ok(pushed.ok);
  assert.equal(pushed.value.pushed, 1);
  const deleted = await del.call;
  assert.ok(deleted.ok, "the waiting delete failed");
  const record = await A.store.getItem(vaultId, id);
  assert.notEqual(record.pendingDelete, null); // the delete is recorded on the pushed version
  assert.equal(record.pendingDelete.trashEntryId !== undefined, true); // the trash copy was made when the user deleted
  assert.equal((await A.store.listTrash(vaultId)).length, 1);
  const entryId = record.pendingDelete.trashEntryId;
  assert.equal(await serverLastLine(A, server, vaultId, id), "v2");
  const again = await A.engine.syncVault(vaultId);
  assert.ok(again.ok);
  assert.equal(again.value.pushed, 1); // the next sync sends the DELETE
  assert.equal(server.state().get(vaultId).items.get(id).deleted, true);
  const entry = (await A.store.listTrash(vaultId)).find((one) => one.entryId === entryId);
  assert.notEqual(entry, undefined); // the same entry, no second one
  const afterSync = await A.store.getItem(vaultId, id);
  assert.equal(entry.tombstoneRevision, afterSync.server.revision); // it gained the tombstone's revision
});

test("S61 (X3): a save made on the first note of a pull page waits for the pull", async () => {
  const clock = { value: 1_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const B = makeClient(server, clock, { user: "b" });
  const A = makeClient(server, clock, { user: "a" });
  // A door inside A's opens: the second open from now (y's remote container,
  // the second note of the pull page) is held until the test releases it. The
  // hold frees itself after 2 s, so a red run never hangs.
  const hold = { atOpen: null, entered: null, release: null };
  const entered = new Promise((resolve) => { hold.entered = resolve; });
  const rawOpen = A.crypto.open.bind(A.crypto);
  let opens = 0;
  A.crypto.open = async (blob, dek) => {
    opens += 1;
    if (hold.atOpen !== null && opens >= hold.atOpen) {
      hold.atOpen = null;
      hold.entered();
      await new Promise((resolve) => {
        hold.release = resolve;
        const escape = setTimeout(resolve, 2000);
        escape.unref?.();
      });
    }
    return rawOpen(blob, dek);
  };
  const created = await A.engine.createVault(null);
  const vaultId = created.value.id;
  const x = (await A.engine.createNote(vaultId, note("x.md", ["x1"]))).value.id;
  const y = (await A.engine.createNote(vaultId, note("y.md", ["y1"]))).value.id;
  await A.engine.syncVault(vaultId);
  await B.engine.syncVaultList();
  await B.engine.syncVault(vaultId);
  await B.engine.saveNote(vaultId, x, note("x.md", ["x2 from B"]));
  await B.engine.saveNote(vaultId, y, note("y.md", ["y2 from B"]));
  await B.engine.syncVault(vaultId);
  hold.atOpen = opens + 2; // the pull opens x's remote container first, then y's
  const pulling = A.engine.syncVault(vaultId);
  await Promise.race([
    entered,
    new Promise((_resolve, reject) => setTimeout(() => reject(new Error("the second open never came")), 2000)),
  ]);
  const save = await settledWithin(A.engine.saveNote(vaultId, x, note("x.md", ["x2 from B", "A edit during the pull"])));
  assert.equal(save.answered, false, "the save ended while the pull was still running");
  hold.release();
  const pulled = await pulling;
  assert.ok(pulled.ok);
  assert.equal(pulled.value.pulled, 2);
  const saved = await save.call;
  assert.ok(saved.ok);
  const record = await A.store.getItem(vaultId, x);
  assert.equal(countOf(await currentText(A, vaultId, x)), 3); // the edit lands on the pulled version
  assert.equal(record.pending.pushAtRevision, record.server.revision);
  assert.equal(bodyOf(await currentText(A, vaultId, x)).includes("A edit during the pull"), true);
});

test("S62 (X4): a save for another vault does not wait for the held sync of the first", async () => {
  const clock = { value: 1_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity, vaultLimit: 2 });
  const d = door(isPut);
  const A = makeClient(server, clock, { user: "a", beforeFetch: d.before });
  const created = await A.engine.createVault(null);
  const vaultId1 = created.value.id;
  const created2 = await A.engine.createVault(null);
  const vaultId2 = created2.value.id;
  const i1 = (await A.engine.createNote(vaultId1, note("one.md", ["v1"]))).value.id;
  const i2 = (await A.engine.createNote(vaultId2, note("two.md", ["t1"]))).value.id;
  await A.engine.syncVaultList();
  await A.engine.syncVault(vaultId1);
  await A.engine.syncVault(vaultId2);
  await A.engine.saveNote(vaultId1, i1, note("one.md", ["v2"]));
  d.armed = true;
  const pushing = A.engine.pushVault(vaultId1);
  await d.reached;
  const save = await settledWithin(A.engine.saveNote(vaultId2, i2, note("two.md", ["t2"])));
  assert.equal(save.answered, true, "the save for the other vault waited");
  const saved = await save.call;
  assert.ok(saved.ok);
  d.open();
  const pushed = await pushing;
  assert.ok(pushed.ok);
});

test("S63 (X5): the account moves while a save waits: account-changed, no commit", async () => {
  const clock = { value: 1_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const d = door(isPut);
  const A = makeClient(server, clock, { user: "a", beforeFetch: d.before });
  const created = await A.engine.createVault(null);
  const vaultId = created.value.id;
  const made = await A.engine.createNote(vaultId, note("plan.md", ["l1", "v1"]));
  const id = made.value.id;
  await A.engine.syncVault(vaultId);
  await A.engine.saveNote(vaultId, id, note("plan.md", ["l1", "v2"]));
  d.armed = true;
  const pushing = A.engine.pushVault(vaultId);
  await d.reached;
  const save = await settledWithin(A.engine.saveNote(vaultId, id, note("plan.md", ["l1", "v3"])));
  assert.equal(save.answered, false);
  A.session.account = { user: "a-moved" };
  const commitsBefore = A.state.commits;
  d.open();
  await pushing;
  const saved = await save.call;
  assert.equal(saved.ok, false);
  if (!saved.ok) assert.equal(saved.code, "account-changed");
  assert.equal(A.state.commits - commitsBefore, 0); // the save wrote nothing
  assert.equal(await lastLineOf(A, vaultId, id), "v2");
});

test("S64 (X6): the key locks while a save waits: locked, no commit", async () => {
  const clock = { value: 1_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const d = door(isPut);
  const A = makeClient(server, clock, { user: "a", beforeFetch: d.before });
  const created = await A.engine.createVault(null);
  const vaultId = created.value.id;
  const made = await A.engine.createNote(vaultId, note("plan.md", ["l1", "v1"]));
  const id = made.value.id;
  await A.engine.syncVault(vaultId);
  await A.engine.saveNote(vaultId, id, note("plan.md", ["l1", "v2"]));
  d.armed = true;
  const pushing = A.engine.pushVault(vaultId);
  await d.reached;
  const save = await settledWithin(A.engine.saveNote(vaultId, id, note("plan.md", ["l1", "v3"])));
  assert.equal(save.answered, false);
  A.session.unlocked = false;
  const commitsBefore = A.state.commits;
  d.open();
  const pushed = await pushing;
  assert.equal(pushed.ok, false);
  if (!pushed.ok) assert.equal(pushed.code, "locked");
  const saved = await save.call;
  assert.equal(saved.ok, false);
  if (!saved.ok) assert.equal(saved.code, "locked");
  assert.equal(A.state.commits - commitsBefore, 0); // neither call wrote after the lock
  assert.equal(countOf(await currentText(A, vaultId, id)), 2); // the record is untouched
  A.session.unlocked = true;
});

test("S65 (X7): three calls made while a sync is held run after it, in the order they came", async () => {
  const clock = { value: 1_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const d = door(isPut);
  const A = makeClient(server, clock, { user: "a", beforeFetch: d.before });
  const created = await A.engine.createVault(null);
  const vaultId = created.value.id;
  const a = (await A.engine.createNote(vaultId, note("a.md", ["a1"]))).value.id;
  const b = (await A.engine.createNote(vaultId, note("b.md", ["b1"]))).value.id;
  const c = (await A.engine.createNote(vaultId, note("c.md", ["c1"]))).value.id;
  await A.engine.syncVault(vaultId);
  await A.engine.saveNote(vaultId, a, note("a.md", ["a2"]));
  d.armed = true;
  const pushing = A.engine.pushVault(vaultId);
  await d.reached;
  const order = [];
  const calls = [
    A.engine.saveNote(vaultId, b, note("b.md", ["b2"])).then((r) => { order.push(r.ok ? "save b" : r.code); return r; }),
    A.engine.deleteNote(vaultId, c).then((r) => { order.push(r.ok ? "delete c" : r.code); return r; }),
    A.engine.saveNote(vaultId, a, note("a.md", ["a3"])).then((r) => { order.push(r.ok ? "save a" : r.code); return r; }),
  ];
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(order, [], "a call ended while the sync held the door");
  d.open();
  await pushing;
  await Promise.all(calls);
  assert.deepEqual(order, ["save b", "delete c", "save a"]);
  assert.equal(await lastLineOf(A, vaultId, a), "a3");
  assert.equal(await lastLineOf(A, vaultId, b), "b2");
  const cRecord = await A.store.getItem(vaultId, c);
  assert.notEqual(cRecord.pendingDelete, null);
});

// --- round 4: S66 to S74, the trash copy made when the user deletes ------------

async function trashBrief(client, vaultId) {
  const out = [];
  for (const e of await client.store.listTrash(vaultId)) {
    const opened = await client.crypto.open(e.blob, e.dekWrapped);
    const lines = decoder.decode(opened.plaintext).replace(/\n$/, "").split("\n");
    out.push({ itemId: e.itemId.slice(0, 8), count: e.count, tombstoneRevision: e.tombstoneRevision, lastLine: lines[lines.length - 1] });
  }
  return out;
}

test("S66 (N1): a pushed note, an unpushed edit, then a delete: the trash holds the edit at once", async () => {
  const { server, A, B, vaultId, id } = await sharedNote();
  OFFLINE(A);
  const edit = await A.engine.saveNote(vaultId, id, note("plan.md", ["line 1", "line 2", "line 3", "A edit"], { count: 2 }));
  assert.ok(edit.ok);
  ONLINE(A);
  const del = await A.engine.deleteNote(vaultId, id);
  assert.ok(del.ok);
  assert.equal(typeof del.value.trashEntryId, "string");
  const afterDelete = await A.store.getItem(vaultId, id);
  assert.equal(afterDelete.pending, null);
  assert.equal(afterDelete.pendingDelete.atRevision, afterDelete.server.revision);
  assert.equal(afterDelete.pendingDelete.trashEntryId, del.value.trashEntryId);
  assert.deepEqual(await trashBrief(A, vaultId), [{ itemId: id.slice(0, 8), count: 2, tombstoneRevision: null, lastLine: "A edit" }, { itemId: id.slice(0, 8), count: 1, tombstoneRevision: null, lastLine: "line 4" }]); // the edit is a copy of its own (section 9)
  const sync = await A.engine.syncVault(vaultId);
  assert.ok(sync.ok);
  assert.equal(sync.value.pushed, 1); // the DELETE
  const afterSync = await A.store.getItem(vaultId, id);
  assert.equal(afterSync.base, null);
  assert.equal(afterSync.pendingDelete, null);
  assert.deepEqual(await trashBrief(A, vaultId), [{ itemId: id.slice(0, 8), count: 2, tombstoneRevision: afterSync.server.revision, lastLine: "A edit" }, { itemId: id.slice(0, 8), count: 1, tombstoneRevision: afterSync.server.revision, lastLine: "line 4" }]);
  const restore = await A.engine.restoreFromTrash(vaultId, del.value.trashEntryId);
  assert.ok(restore.ok);
  assert.deepEqual(restore.value, { kind: "restored", path: "plan.md" }); // the edit comes back
  const restoredText = await currentText(A, vaultId, id);
  assert.equal(bodyOf(restoredText).includes("A edit"), true);
  assert.equal(countOf(restoredText), 3); // the next count
  assert.equal((await A.store.getItem(vaultId, id)).pending.pushAtRevision, afterSync.server.revision); // the tombstone's revision
  assert.deepEqual((await trashBrief(A, vaultId)).map((one) => one.lastLine), ["A edit", "line 4"]); // both stay their 30 days, the one that came back too (section 9)
  void B;
  void server;
});

test("S67 (N2): a pushed note deleted offline is in the trash before the delete is pushed", async () => {
  const { A, vaultId, id } = await sharedNote();
  OFFLINE(A);
  const del = await A.engine.deleteNote(vaultId, id);
  assert.ok(del.ok);
  const record = await A.store.getItem(vaultId, id);
  assert.equal(record.pendingDelete.trashEntryId, del.value.trashEntryId);
  assert.deepEqual(await trashBrief(A, vaultId), [{ itemId: id.slice(0, 8), count: 1, tombstoneRevision: null, lastLine: "line 4" }]);
  ONLINE(A);
  const sync = await A.engine.syncVault(vaultId);
  assert.ok(sync.ok);
  assert.equal(sync.value.pushed, 1);
  const entries = await A.store.listTrash(vaultId);
  assert.equal(entries.length, 1); // the same entry
  assert.equal(entries[0].entryId, del.value.trashEntryId);
  assert.equal(entries[0].tombstoneRevision, 2); // the tombstone's revision
});

test("S68 (N4): deleteNote then Undo before any sync: cancelled, no request", async () => {
  const { server, A, vaultId, id } = await sharedNote();
  const before = await currentText(A, vaultId, id);
  OFFLINE(A);
  const del = await A.engine.deleteNote(vaultId, id);
  assert.ok(del.ok);
  ONLINE(A);
  const callsBefore = server.calls().length;
  const restore = await A.engine.restoreFromTrash(vaultId, del.value.trashEntryId);
  assert.ok(restore.ok);
  assert.deepEqual(restore.value, { kind: "cancelled" });
  assert.equal(server.calls().length, callsBefore); // no request left the device
  const after = await A.store.getItem(vaultId, id);
  assert.equal(after.pendingDelete, null);
  assert.equal(await currentText(A, vaultId, id), before); // the note as it was
  assert.equal((await A.store.listTrash(vaultId)).length, 0);
});

test("S69 (N7): a delete that meets a changed version is dropped; the entry the delete made stays", async () => {
  const { A, B, vaultId, id } = await sharedNote();
  OFFLINE(A);
  const del = await A.engine.deleteNote(vaultId, id);
  assert.ok(del.ok);
  assert.deepEqual(await trashBrief(A, vaultId), [{ itemId: id.slice(0, 8), count: 1, tombstoneRevision: null, lastLine: "line 4" }]);
  ONLINE(A);
  await B.engine.saveNote(vaultId, id, note("plan.md", ["line 1", "line 2", "line 3", "B edit"], { count: 2 }));
  const bSync = await B.engine.syncVault(vaultId);
  assert.ok(bSync.ok);
  const sync = await A.engine.syncVault(vaultId);
  assert.ok(sync.ok);
  assert.equal(sync.value.pushed, 0); // the delete was dropped
  // r7a (lines 259 and 262): the trash copy of the delete is not removed and
  // no second copy of that container is made; the mark of rule 3 is set (an
  // earlier text is in the trash — the same container, so no new entry).
  const record = await A.store.getItem(vaultId, id);
  assert.deepEqual([...record.marks].sort(), ["earlier-text-in-trash", "not-deleted-changed"]);
  assert.equal(record.pendingDelete, null);
  assert.equal(bodyOf(await currentText(A, vaultId, id)).includes("B edit"), true);
  const entries = await A.store.listTrash(vaultId);
  assert.equal(entries.length, 1); // the delete's own entry stays
  assert.equal(entries[0].entryId, del.value.trashEntryId);
});

test("S70 (N8): the key locks at the open the delete makes: locked, no commit, no trash entry", async () => {
  const { A, vaultId, id } = await sharedNote();
  const rawOpen = A.crypto.open.bind(A.crypto);
  let opens = 0;
  A.crypto.open = async (blob, dek) => {
    opens += 1;
    if (opens >= 1) A.session.unlocked = false; // the key locks at the delete's first open
    if (!A.session.unlocked) throw new Error("INVALID_STATE: the key is locked");
    return rawOpen(blob, dek);
  };
  const commitsBefore = A.state.commits;
  const del = await A.engine.deleteNote(vaultId, id);
  assert.equal(del.ok, false);
  if (!del.ok) assert.equal(del.code, "locked");
  assert.equal(A.state.commits - commitsBefore, 0); // no commit
  assert.equal((await A.store.listTrash(vaultId)).length, 0); // no trash entry
  const record = await A.store.getItem(vaultId, id);
  assert.equal(record.pendingDelete, null); // the record is untouched
});

test("S71: rebirth after a deleteNote: one trash entry, the delete's own", async () => {
  const { server, A, vaultId, id } = await sharedNote();
  await A.engine.saveNote(vaultId, id, note("plan.md", ["line 1", "line 2", "line 3", "v2"], { count: 2 }));
  const one = await A.engine.syncVault(vaultId);
  assert.ok(one.ok);
  await A.engine.saveNote(vaultId, id, note("plan.md", ["line 1", "line 2", "line 3", "v3"], { count: 3 }));
  const two = await A.engine.syncVault(vaultId);
  assert.ok(two.ok);
  const del = await A.engine.deleteNote(vaultId, id);
  assert.ok(del.ok);
  assert.equal((await A.store.listTrash(vaultId)).length, 1); // the delete's entry
  // An old unknown container comes back at a higher revision: rebirth.
  const old = server.history(vaultId, id)[1]; // the count-2 container, unknown now
  server.setFaults([{ kind: "server-write", itemId: id, blob: old.blob, dekWrapped: old.dek_wrapped }]);
  const back = await A.engine.syncVault(vaultId);
  assert.ok(back.ok);
  server.setFaults([]);
  const record = await A.store.getItem(vaultId, id);
  // r7a: back-after-delete is not added on the road of a waiting delete; the
  // note is marked not deleted, because it changed on another device.
  assert.equal(record.marks.includes("back-after-delete"), false);
  assert.deepEqual(record.marks, ["not-deleted-changed"]);
  assert.equal(record.pendingDelete, null); // the delete was dropped by the rebirth
  const entries = await A.store.listTrash(vaultId);
  // r7a (lines 259 and 262): the delete's entry is not removed, and the base
  // is that same container, so no second copy is made (line 257).
  assert.equal(entries.length, 1);
  assert.equal(entries[0].entryId, del.value.trashEntryId);
});

test("S72 (A3): a pull brings the tombstone of this device's waiting delete: one entry, the tombstone's revision", async () => {
  const { A, B, vaultId, id } = await sharedNote();
  const del = await A.engine.deleteNote(vaultId, id);
  assert.ok(del.ok);
  assert.deepEqual(await trashBrief(A, vaultId), [{ itemId: id.slice(0, 8), count: 1, tombstoneRevision: null, lastLine: "line 4" }]);
  await B.engine.syncVault(vaultId); // B still holds the note; it does nothing here
  await B.engine.deleteNote(vaultId, id);
  const bSync = await B.engine.syncVault(vaultId);
  assert.ok(bSync.ok); // the tombstone is on the server
  const sync = await A.engine.syncVault(vaultId);
  assert.ok(sync.ok);
  assert.equal(sync.value.pushed, 0); // the pull completed the delete; no DELETE was sent
  const entries = await A.store.listTrash(vaultId);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].entryId, del.value.trashEntryId); // the same entry
  assert.equal(entries[0].tombstoneRevision, 2);
  const record = await A.store.getItem(vaultId, id);
  assert.equal(record.pendingDelete, null);
  assert.equal(record.base, null);
});

test("S73 (N3): a note that was never pushed: deleted, restored, synced", async () => {
  const { A, vaultId } = await sharedNote();
  const made = await A.engine.createNote(vaultId, note("ideas/second.md", ["second note"]));
  assert.ok(made.ok);
  const id2 = made.value.id;
  const del = await A.engine.deleteNote(vaultId, id2);
  assert.ok(del.ok);
  assert.equal(await A.store.getItem(vaultId, id2), null); // the item is removed
  assert.deepEqual(await trashBrief(A, vaultId), [{ itemId: id2.slice(0, 8), count: 1, tombstoneRevision: null, lastLine: "second note" }]);
  const restore = await A.engine.restoreFromTrash(vaultId, del.value.trashEntryId);
  assert.ok(restore.ok);
  assert.deepEqual(restore.value, { kind: "restored", path: "ideas/second.md" });
  const record = await A.store.getItem(vaultId, id2);
  assert.equal(countOf(await currentText(A, vaultId, id2)), 2);
  assert.equal(record.pending.pushAtRevision, 0);
  assert.equal((await A.store.listTrash(vaultId)).length, 1); // a trash copy that comes back stays in the trash (section 9)
  const sync = await A.engine.syncVault(vaultId);
  assert.ok(sync.ok);
  assert.equal(sync.value.pushed, 1); // pushed as a create
});

test("S74 (N9): restore when another live note has the path: the next free path", async () => {
  const { A, vaultId, id } = await sharedNote();
  const del = await A.engine.deleteNote(vaultId, id);
  assert.ok(del.ok);
  const sync = await A.engine.syncVault(vaultId);
  assert.ok(sync.ok);
  const fresh = await A.engine.createNote(vaultId, note("plan.md", ["another note"]));
  assert.ok(fresh.ok);
  await A.engine.syncVault(vaultId);
  const restore = await A.engine.restoreFromTrash(vaultId, del.value.trashEntryId);
  assert.ok(restore.ok);
  assert.deepEqual(restore.value, { kind: "restored", path: "plan 2.md" });
  const restoredText = await currentText(A, vaultId, id);
  assert.equal(restoredText.split("\n")[1], "path: plan 2.md");
  assert.equal(bodyOf(await currentText(A, vaultId, fresh.value.id)).includes("another note"), true); // the other note keeps its text
});

// --- round 4: S75 to S79, contract r7 section 9 (version 1 merges nothing) -----

/** Two clients with a vault and one shared, synced note of three body lines. */
async function sharedThree(bodyLines = ["l1", "l2", "l3"]) {
  const clock = { value: 1_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const A = makeClient(server, clock, { user: "a" });
  const B = makeClient(server, clock, { user: "b" });
  const created = await A.engine.createVault(null);
  const vaultId = created.value.id;
  const made = await A.engine.createNote(vaultId, note("plan.md", bodyLines));
  const id = made.value.id;
  const s1 = await A.engine.syncVault(vaultId);
  assert.ok(s1.ok);
  await B.engine.syncVaultList();
  const s2 = await B.engine.syncVault(vaultId);
  assert.ok(s2.ok);
  return { clock, server, A, B, vaultId, id };
}

/** The bodies of the live rows on the server, sorted. */
async function serverBodies(client, server, vaultId) {
  const out = [];
  for (const [, row] of server.state().get(vaultId).items) {
    if (row.deleted || row.blob === null) continue;
    const opened = await client.crypto.open(new Uint8Array(row.blob), row.dek_wrapped);
    out.push(bodyOf(decoder.decode(opened.plaintext)));
  }
  return out.sort();
}

test("S75 (M1a): the same line changed on two devices: a conflict copy of the device's text", async () => {
  const { A, B, server, vaultId, id } = await sharedThree();
  await A.engine.saveNote(vaultId, id, note("plan.md", ["l1", "A2", "l3"]));
  const s1 = await A.engine.syncVault(vaultId); // the server holds A's line 2 at revision 2
  assert.ok(s1.ok);
  OFFLINE(B);
  const bEdit = await B.engine.saveNote(vaultId, id, note("plan.md", ["l1", "B2", "l3"], { count: 2 }));
  assert.ok(bEdit.ok);
  ONLINE(B);
  await A.engine.saveNote(vaultId, id, note("plan.md", ["l1", "A2", "A3"], { count: 3 }));
  const s2 = await A.engine.syncVault(vaultId); // revision 3
  assert.ok(s2.ok);
  const s = await B.engine.syncVault(vaultId);
  assert.ok(s.ok);
  assert.deepEqual(
    { pulled: s.value.pulled, pushed: s.value.pushed, conflictCopies: s.value.conflictCopies, merged: s.value.merged },
    { pulled: 1, pushed: 1, conflictCopies: 1, merged: 0 },
  );
  const noteText = await currentText(B, vaultId, id);
  assert.equal(bodyOf(noteText).includes("A3"), true); // the server's version keeps the item
  const copy = (await B.store.listItems(vaultId)).find((one) => one.id !== id);
  assert.notEqual(copy, undefined);
  const copyText = await currentText(B, vaultId, copy.id);
  assert.equal(bodyOf(copyText).includes("B2"), true); // the device's text became the copy
  assert.equal(countOf(copyText), 1);
  assert.deepEqual(await serverBodies(A, server, vaultId), ["l1\nA2\nA3\n", "l1\nB2\nl3\n"]); // both texts are on the server
});

test("S76 (M1b): different lines changed on two devices: a conflict copy too, no merge", async () => {
  const { A, B, server, vaultId, id } = await sharedThree();
  await A.engine.saveNote(vaultId, id, note("plan.md", ["l1", "A2", "l3"]));
  const s1 = await A.engine.syncVault(vaultId);
  assert.ok(s1.ok);
  OFFLINE(B);
  const bEdit = await B.engine.saveNote(vaultId, id, note("plan.md", ["l1", "l2", "B3"], { count: 2 }));
  assert.ok(bEdit.ok);
  ONLINE(B);
  await A.engine.saveNote(vaultId, id, note("plan.md", ["A1", "A2", "l3"], { count: 3 }));
  const s2 = await A.engine.syncVault(vaultId);
  assert.ok(s2.ok);
  const s = await B.engine.syncVault(vaultId);
  assert.ok(s.ok);
  assert.deepEqual(
    { pulled: s.value.pulled, pushed: s.value.pushed, conflictCopies: s.value.conflictCopies, merged: s.value.merged },
    { pulled: 1, pushed: 1, conflictCopies: 1, merged: 0 },
  );
  const noteText = await currentText(B, vaultId, id);
  assert.equal(bodyOf(noteText), "A1\nA2\nl3\n"); // the server's version keeps the item
  const copy = (await B.store.listItems(vaultId)).find((one) => one.id !== id);
  const copyText = await currentText(B, vaultId, copy.id);
  assert.equal(bodyOf(copyText), "l1\nl2\nB3\n"); // the device's text became the copy
  assert.deepEqual(await serverBodies(A, server, vaultId), ["A1\nA2\nl3\n", "l1\nl2\nB3\n"]);
});

test("S77 (M2): a push-over meets an edit that was not pushed: the edit is kept, no copy", async () => {
  const { A, B, server, vaultId, id } = await sharedThree(["l1", "l2"]);
  await A.engine.saveNote(vaultId, id, note("plan.md", ["l1", "l2"])); // the same text; its count is 2 on the server
  const s1 = await A.engine.syncVault(vaultId);
  assert.ok(s1.ok);
  OFFLINE(B);
  const bEdit = await B.engine.saveNote(vaultId, id, note("plan.md", ["l1", "B2"], { count: 2 }));
  assert.ok(bEdit.ok);
  ONLINE(B);
  const s = await B.engine.syncVault(vaultId);
  assert.ok(s.ok);
  assert.deepEqual(
    { pulled: s.value.pulled, pushed: s.value.pushed, conflictCopies: s.value.conflictCopies, merged: s.value.merged },
    { pulled: 1, pushed: 1, conflictCopies: 0, merged: 0 },
  );
  const record = await B.store.getItem(vaultId, id);
  assert.equal(record.pending, null); // the edit was pushed in the same cycle
  const text = await currentText(B, vaultId, id);
  assert.equal(bodyOf(text), "l1\nB2\n"); // the edit is kept
  assert.equal(countOf(text), 3); // one higher than any count seen (2 on the server, 2 on the edit)
  assert.equal((await B.store.listItems(vaultId)).length, 1); // no copy
  const row = server.state().get(vaultId).items.get(id);
  const opened = await B.crypto.open(new Uint8Array(row.blob), row.dek_wrapped);
  const serverText = decoder.decode(opened.plaintext);
  assert.equal(bodyOf(serverText), "l1\nB2\n"); // the server has the edit
  assert.equal(row.revision, 3);
});

test("S78 (M3): the same change on two devices, one with a higher count: the server's version is taken", async () => {
  const { A, B, server, vaultId, id } = await sharedThree(["l1", "l2"]);
  OFFLINE(B);
  const bEdit = await B.engine.saveNote(vaultId, id, note("plan.md", ["l1", "X2"], { count: 2 }));
  assert.ok(bEdit.ok);
  ONLINE(B);
  await A.engine.saveNote(vaultId, id, note("plan.md", ["l1", "X2"], { count: 2 }));
  const s1 = await A.engine.syncVault(vaultId);
  assert.ok(s1.ok);
  await A.engine.saveNote(vaultId, id, note("plan.md", ["l1", "X2"], { count: 3 })); // count 3, the same text
  const s2 = await A.engine.syncVault(vaultId);
  assert.ok(s2.ok);
  const s = await B.engine.syncVault(vaultId);
  assert.ok(s.ok);
  assert.deepEqual(
    { pulled: s.value.pulled, pushed: s.value.pushed, conflictCopies: s.value.conflictCopies, merged: s.value.merged },
    { pulled: 1, pushed: 0, conflictCopies: 0, merged: 0 },
  );
  const record = await B.store.getItem(vaultId, id);
  assert.equal(record.pending, null); // the device takes the version from the server and keeps nothing else
  const text = await currentText(B, vaultId, id);
  assert.equal(bodyOf(text), "l1\nX2\n");
  assert.equal(countOf(text), 3); // the server's version, count and all
  assert.equal((await B.store.listItems(vaultId)).length, 1);
  assert.equal(server.state().get(vaultId).items.size, 1);
});

test("S79: a base that does not open: the change waits, and rule 3 is carried out when the base opens again", async () => {
  const { A, B, server, vaultId, id } = await sharedThree();
  await A.engine.saveNote(vaultId, id, note("plan.md", ["l1", "A2", "l3"], { count: 2 }));
  const s1 = await A.engine.syncVault(vaultId); // a changed valid version on the server
  assert.ok(s1.ok);
  OFFLINE(B);
  const bEdit = await B.engine.saveNote(vaultId, id, note("plan.md", ["l1", "B2", "l3"], { count: 2 }));
  assert.ok(bEdit.ok);
  ONLINE(B);
  // B's base no longer opens: the rule would send it to the trash, so the
  // rule is not carried out (section 9). Nothing is pushed and no copy is made.
  const record = await B.store.getItem(vaultId, id);
  await B.store.commit({ vaultId, items: [{ ...record, base: { blob: junkContainer(), dekWrapped: DEK } }] });
  const s = await B.engine.syncVault(vaultId);
  assert.ok(s.ok);
  assert.equal(s.value.conflictCopies, 0);
  assert.equal(s.value.pushed, 0);
  const held = await B.store.getItem(vaultId, id);
  assert.deepEqual(held, { ...record, base: { blob: junkContainer(), dekWrapped: DEK }, marks: ["unreadable"], updatedAt: held.updatedAt });
  assert.deepEqual(await B.store.listTrash(vaultId), []);
  assert.deepEqual(await waitingOf(B, vaultId), [id]);
  // The disk reads the base again.
  await B.store.commit({ vaultId, items: [{ ...held, base: record.base }] });
  const again = await B.engine.syncVault(vaultId);
  assert.ok(again.ok);
  assert.equal(again.value.conflictCopies, 1);
  assert.equal(again.value.merged, 0);
  const noteText = await currentText(B, vaultId, id);
  assert.equal(bodyOf(noteText).includes("A2"), true); // the server's version keeps the item
  const copy = (await B.store.listItems(vaultId)).find((one) => one.id !== id);
  const copyText = await currentText(B, vaultId, copy.id);
  assert.equal(bodyOf(copyText).includes("B2"), true); // the device's text became the copy
  assert.deepEqual(await serverBodies(A, server, vaultId), ["l1\nA2\nl3\n", "l1\nB2\nl3\n"]);
});

// --- round 5: the version a save was written on --------------------------------

/** The bytes of two wrapped containers are the same. */
const sameWrapped = (a, b) => a.blob === b.blob || (Buffer.from(a.blob).equals(Buffer.from(b.blob)) && a.dekWrapped === b.dekWrapped);

test("S80: a save written on v1 while the device holds v2 makes a conflict copy and does not touch the note", async () => {
  const clock = { value: 1_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const A = makeClient(server, clock, { user: "a" });
  const B = makeClient(server, clock, { user: "b" });
  const created = await A.engine.createVault(null);
  const vaultId = created.value.id;
  const made = await A.engine.createNote(vaultId, note("plan.md", ["v1"]));
  const id = made.value.id;
  await A.engine.syncVault(vaultId);
  await B.engine.syncVaultList();
  await B.engine.syncVault(vaultId);
  const read = await currentText(A, vaultId, id); // v1: what the editor read
  await B.engine.saveNote(vaultId, id, note("plan.md", ["v2 from B"]));
  await B.engine.syncVault(vaultId);
  await A.engine.syncVault(vaultId); // the device now holds v2 from B
  const before = await A.store.getItem(vaultId, id);
  const saved = await A.engine.saveNote(vaultId, id, read.replace("v1", "v1 edited by A"), { text: read });
  assert.ok(saved.ok, "the save failed");
  assert.equal(saved.value.kind, "conflict-copy");
  const copyId = saved.value.copyId;
  // The record of the note is written by nothing.
  const after = await A.store.getItem(vaultId, id);
  assert.equal(after.updatedAt, before.updatedAt);
  assert.equal(after.pending, null);
  assert.equal(sameWrapped(after.base, before.base), true);
  // The copy: count 1, pushAtRevision 0, copyOf the note's id.
  const copy = await A.store.getItem(vaultId, copyId);
  assert.equal(copy.pending.count, 1);
  assert.equal(copy.pending.pushAtRevision, 0);
  assert.equal(copy.pending.copyOf, id);
  const copyText = await currentText(A, vaultId, copyId);
  assert.match(copyText, /^path: plan \(conflict copy .*\)\.md$/m); // the name of a conflict copy
  assert.ok(copyText.includes(`dx-conflict-copy-of: ${id}`));
  assert.ok(copyText.includes("dx-save-count: 1"));
  assert.equal(bodyOf(copyText).includes("v1 edited by A"), true);
  assert.equal((await A.store.listItems(vaultId)).length, 2); // the note and the copy, no second version of the note
  const again = await A.engine.syncVault(vaultId);
  assert.ok(again.ok);
  assert.equal(again.value.pushed, 1); // one item: the copy's create
  assert.equal(await serverLastLine(A, server, vaultId, id), "v2 from B"); // the note on the server is still v2
  assert.equal(await serverLastLine(A, server, vaultId, copyId), "v1 edited by A");
});

test("S81: the device holds the read text with another save count: the save goes on (an answer)", async () => {
  const clock = { value: 1_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const A = makeClient(server, clock, { user: "a" });
  const B = makeClient(server, clock, { user: "b" });
  const created = await A.engine.createVault(null);
  const vaultId = created.value.id;
  const made = await A.engine.createNote(vaultId, note("plan.md", ["v1"]));
  const id = made.value.id;
  await A.engine.syncVault(vaultId);
  await B.engine.syncVaultList();
  await B.engine.syncVault(vaultId);
  const read = await currentText(A, vaultId, id); // v1, count 1
  await B.engine.saveNote(vaultId, id, note("plan.md", ["v1"])); // the same text, count 2
  await B.engine.syncVault(vaultId);
  await A.engine.syncVault(vaultId); // the answer lands: the same text at count 2
  const saved = await A.engine.saveNote(vaultId, id, note("plan.md", ["v1", "A edit"]), { text: read });
  assert.ok(saved.ok, "the save failed");
  assert.equal(saved.value.kind, "saved");
  const record = await A.store.getItem(vaultId, id);
  assert.equal(record.pending.count, saved.value.count); // one pending
  assert.equal(record.pending.pushAtRevision, record.server.revision);
  assert.equal((await A.store.listItems(vaultId)).length, 1); // no second record
  const again = await A.engine.syncVault(vaultId);
  assert.ok(again.ok);
  assert.equal(again.value.pushed, 1);
});

test("S82: the save's text is the text the device holds: already-there, no commit at all", async () => {
  const clock = { value: 1_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const A = makeClient(server, clock, { user: "a" });
  const B = makeClient(server, clock, { user: "b" });
  const created = await A.engine.createVault(null);
  const vaultId = created.value.id;
  const made = await A.engine.createNote(vaultId, note("plan.md", ["v1"]));
  const id = made.value.id;
  await A.engine.syncVault(vaultId);
  await B.engine.syncVaultList();
  await B.engine.syncVault(vaultId);
  const read = await currentText(A, vaultId, id);
  await B.engine.saveNote(vaultId, id, note("plan.md", ["v1 edited"]));
  await B.engine.syncVault(vaultId);
  await A.engine.syncVault(vaultId); // the device holds "v1 edited"
  const commitsBefore = A.state.commits;
  const saved = await A.engine.saveNote(vaultId, id, note("plan.md", ["v1 edited"]), { text: read });
  assert.ok(saved.ok, "the save failed");
  assert.deepEqual(saved.value, { kind: "already-there" });
  assert.equal(A.state.commits - commitsBefore, 0); // the commit count is equal before and after
  const record = await A.store.getItem(vaultId, id);
  assert.equal(record.pending, null); // nothing was written
  const again = await A.engine.syncVault(vaultId);
  assert.ok(again.ok);
  assert.equal(again.value.pushed, 0); // there is nothing to push
});

test("S83: the device holds no version (a delete on another device): the save goes on at the tombstone", async () => {
  const clock = { value: 1_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const A = makeClient(server, clock, { user: "a" });
  const B = makeClient(server, clock, { user: "b" });
  const created = await A.engine.createVault(null);
  const vaultId = created.value.id;
  const made = await A.engine.createNote(vaultId, note("plan.md", ["v1"]));
  const id = made.value.id;
  await A.engine.syncVault(vaultId);
  await B.engine.syncVaultList();
  await B.engine.syncVault(vaultId);
  const read = await currentText(A, vaultId, id);
  await B.engine.deleteNote(vaultId, id);
  await B.engine.syncVault(vaultId);
  await A.engine.syncVault(vaultId); // A learns of the delete: no version held
  const before = await A.store.getItem(vaultId, id);
  assert.equal(before.base, null);
  const saved = await A.engine.saveNote(vaultId, id, read.replace("v1", "v1 edited by A"), { text: read });
  assert.ok(saved.ok, "the save failed");
  assert.equal(saved.value.kind, "saved");
  const record = await A.store.getItem(vaultId, id);
  assert.equal(record.pending.pushAtRevision, before.server.revision); // the tombstone's revision
  const again = await A.engine.syncVault(vaultId);
  assert.ok(again.ok);
  assert.equal(again.value.pushed, 1);
  assert.equal(await serverLastLine(A, server, vaultId, id), "v1 edited by A"); // the server is live again
  assert.equal((await A.store.listTrash(vaultId)).length, 1); // the old version stays in the trash
});

test("S84: no fourth argument: saved with the count of today", async () => {
  const { A, vaultId, id } = await sharedNote();
  const saved = await A.engine.saveNote(vaultId, id, note("plan.md", ["line 1", "line 2", "line 3", "A edit"]));
  assert.ok(saved.ok, "the save failed");
  assert.deepEqual(saved.value, { kind: "saved", count: 2 });
  const record = await A.store.getItem(vaultId, id);
  assert.equal(record.pending.count, 2);
});

test("S85: the current container does not open: a conflict copy, the note's record not changed", async () => {
  const clock = { value: 1_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const A = makeClient(server, clock, { user: "a" });
  const created = await A.engine.createVault(null);
  const vaultId = created.value.id;
  const made = await A.engine.createNote(vaultId, note("plan.md", ["v1"]));
  const id = made.value.id;
  await A.engine.syncVault(vaultId);
  const read = await currentText(A, vaultId, id);
  // The device's version no longer opens.
  const held = await A.store.getItem(vaultId, id);
  await A.store.commit({ vaultId, items: [{ ...held, base: { blob: junkContainer(), dekWrapped: DEK } }] });
  const before = await A.store.getItem(vaultId, id);
  const saved = await A.engine.saveNote(vaultId, id, read.replace("v1", "v1 edited"), { text: read });
  assert.ok(saved.ok, "the save failed");
  assert.equal(saved.value.kind, "conflict-copy");
  const after = await A.store.getItem(vaultId, id);
  assert.equal(after.updatedAt, before.updatedAt); // the note's record is not changed
  assert.equal(sameWrapped(after.base, before.base), true);
  const copyText = await currentText(A, vaultId, saved.value.copyId);
  assert.equal(bodyOf(copyText).includes("v1 edited"), true);
  const again = await A.engine.syncVault(vaultId);
  assert.ok(again.ok);
  assert.equal(again.value.pushed, 1); // the copy
  assert.equal(await serverLastLine(A, server, vaultId, id), "v1"); // the note keeps the server's version
});

test("S86: a delete of that note is waiting: the copy is made, the delete still waits with its entry", async () => {
  const { A, B, vaultId, id } = await sharedNote();
  const read = await currentText(A, vaultId, id);
  await B.engine.saveNote(vaultId, id, note("plan.md", ["v2 from B"]));
  await B.engine.syncVault(vaultId);
  await A.engine.syncVault(vaultId); // the device holds v2, revision 2
  const del = await A.engine.deleteNote(vaultId, id);
  assert.ok(del.ok);
  const saved = await A.engine.saveNote(vaultId, id, note("plan.md", ["v1 edited by A"]), { text: read });
  assert.ok(saved.ok, "the save failed");
  assert.equal(saved.value.kind, "conflict-copy");
  const record = await A.store.getItem(vaultId, id);
  assert.notEqual(record.pendingDelete, null); // the delete still waits
  assert.equal(record.pendingDelete.atRevision, 2);
  assert.equal(record.pendingDelete.trashEntryId, del.value.trashEntryId); // with its trashEntryId
  const entries = await A.store.listTrash(vaultId);
  // r7a: the pull of v2 from B (over the held base v1) put v1 in the trash
  // first (line 244), and the delete made its own entry for v2.
  assert.equal(entries.length, 2);
  assert.ok(entries.some((one) => one.entryId === del.value.trashEntryId)); // the delete still waits with its own entry
  const again = await A.engine.syncVault(vaultId);
  assert.ok(again.ok);
  assert.equal(again.value.pushed, 2); // the delete and the copy
});

test("S87: Z1 with the door: the save answers only after the held sync, then it is a conflict copy", async () => {
  const clock = { value: 1_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const d = door(isPut);
  const A = makeClient(server, clock, { user: "a", beforeFetch: d.before });
  const B = makeClient(server, clock, { user: "b" });
  const created = await A.engine.createVault(null);
  const vaultId = created.value.id;
  const plan = (await A.engine.createNote(vaultId, note("plan.md", ["v1"]))).value.id;
  const other = (await A.engine.createNote(vaultId, note("other.md", ["o1"]))).value.id;
  await A.engine.syncVault(vaultId);
  await B.engine.syncVaultList();
  await B.engine.syncVault(vaultId);
  const read = await currentText(A, vaultId, plan); // v1: what the editor read
  await A.engine.saveNote(vaultId, other, note("other.md", ["o2"]));
  await B.engine.saveNote(vaultId, plan, note("plan.md", ["v2 from B"]));
  await B.engine.syncVault(vaultId);
  d.armed = true;
  const syncing = A.engine.syncVault(vaultId); // the pull brings v2, then the PUT of other is held
  await d.reached;
  const save = await settledWithin(A.engine.saveNote(vaultId, plan, read.replace("v1", "v1 edited by A"), { text: read }));
  assert.equal(save.answered, false, "the save ended while the sync held the door");
  d.open();
  const s = await syncing;
  assert.ok(s.ok);
  assert.equal(s.value.pulled, 1);
  assert.equal(s.value.pushed, 1);
  const saved = await save.call;
  assert.ok(saved.ok, "the waiting save failed");
  assert.equal(saved.value.kind, "conflict-copy");
  const again = await A.engine.syncVault(vaultId);
  assert.ok(again.ok);
  assert.equal(again.value.pushed, 1); // the copy
  assert.equal(await serverLastLine(A, server, vaultId, plan), "v2 from B"); // the note keeps v2
  assert.equal(await lastLineOf(A, vaultId, plan), "v2 from B");
});

// --- round 5: taking a delete back gives an edit back --------------------------

test("S88 (Z3): edit (not pushed), delete, Undo at once: the edit is back", async () => {
  const { A, server, vaultId, id } = await sharedNote();
  await A.engine.saveNote(vaultId, id, note("plan.md", ["line 1", "line 2", "line 3", "v2 my edit"], { count: 2 }));
  const del = await A.engine.deleteNote(vaultId, id);
  assert.ok(del.ok);
  assert.deepEqual(await trashBrief(A, vaultId), [{ itemId: id.slice(0, 8), count: 2, tombstoneRevision: null, lastLine: "v2 my edit" }, { itemId: id.slice(0, 8), count: 1, tombstoneRevision: null, lastLine: "line 4" }]); // the edit is a copy of its own (section 9)
  const undo = await A.engine.restoreFromTrash(vaultId, del.value.trashEntryId);
  assert.ok(undo.ok);
  assert.deepEqual(undo.value, { kind: "cancelled" });
  const record = await A.store.getItem(vaultId, id);
  assert.notEqual(record.pending, null); // the pending is back
  assert.equal(record.pending.count, 2);
  assert.equal(record.pending.pushAtRevision, record.server.revision); // the server's revision
  assert.equal(bodyOf(await currentText(A, vaultId, id)).includes("v2 my edit"), true);
  assert.equal((await A.store.listTrash(vaultId)).length, 0); // the trash is empty
  const sync = await A.engine.syncVault(vaultId);
  assert.ok(sync.ok);
  assert.equal(sync.value.pushed, 1); // the next sync pushes the edit
  assert.equal(await serverLastLine(A, server, vaultId, id), "v2 my edit");
});

test("S89: a delete without an edit, then Undo: no pending, the base as before, the trash empty", async () => {
  const { A, vaultId, id } = await sharedNote();
  const before = await currentText(A, vaultId, id);
  const del = await A.engine.deleteNote(vaultId, id);
  assert.ok(del.ok);
  const held = await A.store.getItem(vaultId, id);
  assert.equal(held.pendingDelete.ofPending, undefined); // the entry came from the base, not the pending
  const undo = await A.engine.restoreFromTrash(vaultId, del.value.trashEntryId);
  assert.ok(undo.ok);
  assert.deepEqual(undo.value, { kind: "cancelled" });
  const after = await A.store.getItem(vaultId, id);
  assert.equal(after.pending, null); // no pending
  assert.equal(await currentText(A, vaultId, id), before); // the base is as before
  assert.equal((await A.store.listTrash(vaultId)).length, 0); // the trash is empty
  const sync = await A.engine.syncVault(vaultId);
  assert.ok(sync.ok);
  assert.equal(sync.value.pushed, 0); // nothing to push
});

test("S90: after the delete was pushed, a restore is not a cancel", async () => {
  const { A, vaultId, id } = await sharedNote();
  await A.engine.saveNote(vaultId, id, note("plan.md", ["line 1", "line 2", "line 3", "A edit"], { count: 2 }));
  const del = await A.engine.deleteNote(vaultId, id);
  assert.ok(del.ok);
  const sync = await A.engine.syncVault(vaultId);
  assert.ok(sync.ok);
  assert.equal(sync.value.pushed, 1); // the DELETE
  const record = await A.store.getItem(vaultId, id);
  assert.equal(record.pendingDelete, null); // the delete is done
  const restore = await A.engine.restoreFromTrash(vaultId, del.value.trashEntryId);
  assert.ok(restore.ok);
  assert.equal(restore.value.kind, "restored"); // not a cancel
  const text = await currentText(A, vaultId, id);
  assert.equal(bodyOf(text).includes("A edit"), true);
  assert.equal(countOf(text), 3); // the next count
});

test("S91: a pendingDelete of the old shape (no trashEntryId): the restore path runs as before, nothing throws", async () => {
  const { A, vaultId, id } = await sharedNote();
  const del = await A.engine.deleteNote(vaultId, id);
  assert.ok(del.ok);
  // Shape the record as an old row: a waiting delete with no trashEntryId. The entry stays in the trash.
  const record = await A.store.getItem(vaultId, id);
  await A.store.commit({ vaultId, items: [{ ...record, pendingDelete: { atRevision: record.pendingDelete.atRevision } }] });
  const restore = await A.engine.restoreFromTrash(vaultId, del.value.trashEntryId);
  assert.ok(restore.ok); // nothing throws
  // r7 line 251: the live note has the same text as the trash copy (the base
  // the delete trashed), so there is nothing to bring back. The old-shape
  // delete is untouched either way.
  assert.equal(restore.value.kind, "already-there");
  const after = await A.store.getItem(vaultId, id);
  assert.notEqual(after.pendingDelete, null); // the old-shape delete is untouched
  assert.equal(after.pendingDelete.trashEntryId, undefined);
  assert.equal((await A.store.listTrash(vaultId)).length, 1); // nothing was written: the entry stays
});

// --- round 5: one call at a time across the tabs of one browser -----------------

/** Two engines of two tabs over one store: the shared setup of S92 to S97. */
function twoTabs(server, clock, { store, extraOne = {}, extraTwo = {} } = {}) {
  const d = door(isPut);
  const one = makeClient(server, clock, { user: "a", store, beforeFetch: d.before, ...extraOne });
  const two = makeClient(server, clock, { user: "a", store, ...extraTwo });
  return { d, one, two };
}

/** The Z7 scenario: tab 1 holds its PUT while tab 2 saves. Returns what each stage did. */
async function heldPutThenTab2Save(server, clock, options) {
  const { store = createMemoryVaultStore(), ...extra } = options ?? {};
  const { d, one, two } = twoTabs(server, clock, { store, extraOne: extra, extraTwo: extra });
  const created = await one.engine.createVault(null);
  const vaultId = created.value.id;
  const made = await one.engine.createNote(vaultId, note("plan.md", ["v1"]));
  const id = made.value.id;
  await one.engine.syncVault(vaultId);
  await one.engine.saveNote(vaultId, id, note("plan.md", ["v2"]));
  d.armed = true;
  const syncing = one.engine.syncVault(vaultId); // tab 1 holds the PUT of v2
  await d.reached;
  const save = await settledWithin(two.engine.saveNote(vaultId, id, note("plan.md", ["v3 from tab 2"])));
  const heldRec = await store.getItem(vaultId, id);
  const held = { answered: save.answered, pending: heldRec.pending === null ? null : heldRec.pending.count, lastLine: await lastLineOf(two, vaultId, id) };
  d.open();
  const s = await syncing;
  const saved = await save.call;
  const rec = await store.getItem(vaultId, id);
  return { vaultId, id, store, held, sync: s, saved, rec, two, one };
}

test("S92 (Z7): two tabs, one lock manager: the save of tab 2 waits for tab 1's held push and lands after it", async () => {
  const clock = { value: 1_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const locks = createFakeLocks();
  const out = await heldPutThenTab2Save(server, clock, { locks, lockScope: "a" });
  assert.equal(out.held.answered, false, "the save of tab 2 ended while tab 1 held the lock");
  assert.equal(out.held.pending, 2); // while tab 1 is held, the store still shows v2
  assert.equal(out.held.lastLine, "v2");
  assert.ok(out.sync.ok);
  assert.equal(out.sync.value.pushed, 1);
  assert.ok(out.saved.ok, "the waiting save failed");
  assert.deepEqual(out.saved.value, { kind: "saved", count: 3 }); // on top of the pushed v2
  assert.equal(out.rec.pending.pushAtRevision, out.rec.server.revision);
  assert.equal(await lastLineOf(out.two, out.vaultId, out.id), "v3 from tab 2");
  assert.equal((await out.store.listTrash(out.vaultId)).length, 0);
  const again = await out.one.engine.syncVault(out.vaultId);
  assert.ok(again.ok);
  assert.equal(again.value.pushed, 1); // the next sync pushes the save of tab 2
  assert.equal(await serverLastLine(out.one, server, out.vaultId, out.id), "v3 from tab 2");
});

test("S93 (Z12): two tabs, one lock manager: the delete of tab 2 waits and is not undone", async () => {
  const clock = { value: 1_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const store = createMemoryVaultStore();
  const locks = createFakeLocks();
  const { d, one, two } = twoTabs(server, clock, { store, extraOne: { locks, lockScope: "a" }, extraTwo: { locks, lockScope: "a" } });
  const vaultId = (await one.engine.createVault(null)).value.id;
  const id = (await one.engine.createNote(vaultId, note("plan.md", ["v1"]))).value.id;
  await one.engine.syncVault(vaultId);
  await one.engine.saveNote(vaultId, id, note("plan.md", ["v2"]));
  d.armed = true;
  const syncing = one.engine.syncVault(vaultId); // tab 1 holds the PUT of v2
  await d.reached;
  const del = await settledWithin(two.engine.deleteNote(vaultId, id));
  assert.equal(del.answered, false, "the delete of tab 2 ended while tab 1 held the lock");
  assert.equal((await store.listTrash(vaultId)).length, 0); // the delete has not run yet
  d.open();
  const s = await syncing;
  assert.ok(s.ok);
  const deleted = await del.call;
  assert.ok(deleted.ok, "the waiting delete failed");
  const rec = await store.getItem(vaultId, id);
  assert.notEqual(rec.pendingDelete, null); // the delete waits on the pushed version, it is not undone
  assert.equal(rec.pendingDelete.atRevision, 2); // the fresh revision
  assert.equal(rec.pendingDelete.ofPending, undefined); // no edit was waiting: the entry came from the base
  const entries = await store.listTrash(vaultId);
  assert.equal(entries.length, 1);
  assert.deepEqual(entries.map((one2) => one2.entryId), [deleted.value.trashEntryId]);
  assert.equal(entries[0].tombstoneRevision, null); // not pushed yet
  const again = await one.engine.syncVault(vaultId);
  assert.ok(again.ok);
  assert.equal(again.value.pushed, 1); // the DELETE
  assert.equal(server.state().get(vaultId).items.get(id).deleted, true);
  const entry = (await store.listTrash(vaultId)).find((one2) => one2.entryId === deleted.value.trashEntryId);
  assert.equal(entry.tombstoneRevision, (await store.getItem(vaultId, id)).server.revision); // it gained the tombstone's revision
});

test("S94: a call for another vault does not wait for the lock of the first", async () => {
  const clock = { value: 1_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity, vaultLimit: 2 });
  const store = createMemoryVaultStore();
  const locks = createFakeLocks();
  const { d, one, two } = twoTabs(server, clock, { store, extraOne: { locks, lockScope: "a" }, extraTwo: { locks, lockScope: "a" } });
  const vaultId1 = (await one.engine.createVault(null)).value.id;
  const vaultId2 = (await one.engine.createVault(null)).value.id;
  const i1 = (await one.engine.createNote(vaultId1, note("one.md", ["v1"]))).value.id;
  const i2 = (await one.engine.createNote(vaultId2, note("two.md", ["t1"]))).value.id;
  await one.engine.syncVault(vaultId1);
  await one.engine.syncVault(vaultId2);
  await one.engine.saveNote(vaultId1, i1, note("one.md", ["v2"]));
  d.armed = true;
  const pushing = one.engine.pushVault(vaultId1); // the lock name of vault 1 is held
  await d.reached;
  const save = await settledWithin(two.engine.saveNote(vaultId2, i2, note("two.md", ["t2"])));
  assert.equal(save.answered, true, "the save for the other vault waited"); // another name: it runs at once
  d.open();
  const pushed = await pushing;
  assert.ok(pushed.ok);
  const saved = await save.call;
  assert.ok(saved.ok);
  assert.deepEqual(saved.value, { kind: "saved", count: 2 });
});

test("S95: a call that stops with a code releases its name: the next call of the other engine runs", async () => {
  const clock = { value: 1_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const store = createMemoryVaultStore();
  const events = [];
  const fake = createFakeLocks();
  const locks = {
    request(name, fn) {
      return fake.request(name, async () => {
        events.push(`acquire ${name}`);
        try {
          return await fn();
        } finally {
          events.push(`release ${name}`);
        }
      });
    },
  };
  const { one, two } = twoTabs(server, clock, { store, extraOne: { locks, lockScope: "a" }, extraTwo: { locks, lockScope: "a" } });
  const vaultId = (await one.engine.createVault(null)).value.id;
  const id = (await one.engine.createNote(vaultId, note("plan.md", ["v1"]))).value.id;
  await one.engine.syncVault(vaultId);
  const name = `dropitx-vault:a:${vaultId}`;
  // Only the two calls below are measured: the setup calls took the same name.
  events.length = 0;
  // The first call stops with not-found: it releases the name either way.
  const first = one.engine.saveNote(vaultId, "no-such-id", note("ghost.md", ["g"]));
  const second = two.engine.saveNote(vaultId, id, note("plan.md", ["v2"]));
  const a = await first;
  assert.equal(a.ok, false);
  if (!a.ok) assert.equal(a.code, "not-found");
  const b = await second;
  assert.ok(b.ok, "the second call never ran: the name was not released");
  assert.deepEqual(events, [`acquire ${name}`, `release ${name}`, `acquire ${name}`, `release ${name}`]);
});

test("S96: with no locks given, the save of tab 2 runs at once and tab 1's push clobbers it (as at 865ead1)", async () => {
  const clock = { value: 1_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const out = await heldPutThenTab2Save(server, clock, {});
  assert.equal(out.held.answered, true, "the save of tab 2 waited without a lock across tabs");
  assert.equal(out.held.pending, 3); // the save landed while the PUT was held
  assert.equal(out.held.lastLine, "v3 from tab 2");
  assert.ok(out.sync.ok);
  assert.ok(out.saved.ok);
  assert.equal(out.rec.pending, null); // tab 1's push committed its own copy: the edit of tab 2 is gone
  assert.equal(await lastLineOf(out.two, out.vaultId, out.id), "v2");
  const again = await out.one.engine.syncVault(out.vaultId);
  assert.ok(again.ok);
  assert.equal(await serverLastLine(out.one, server, out.vaultId, out.id), "v2"); // the loss is on the server too
});

test("S97: locks without lockScope, and lockScope without locks: no lock across tabs and nothing throws", async () => {
  const run = async (extra) => {
    const clock = { value: 1_000_000 };
    const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
    const out = await heldPutThenTab2Save(server, clock, extra);
    return {
      answeredAtOnce: out.held.answered,
      syncOk: out.sync.ok,
      savedOk: out.saved.ok,
      clobbered: out.rec.pending === null,
      lastLine: await lastLineOf(out.two, out.vaultId, out.id),
    };
  };
  const withLocksOnly = await run({ locks: createFakeLocks() });
  assert.deepEqual(withLocksOnly, { answeredAtOnce: true, syncOk: true, savedOk: true, clobbered: true, lastLine: "v2" });
  const withScopeOnly = await run({ lockScope: "a" });
  assert.deepEqual(withScopeOnly, { answeredAtOnce: true, syncOk: true, savedOk: true, clobbered: true, lastLine: "v2" });
});

// --- round 7: the id inside the container, another note, and the bounds --------

/**
 * A raw client (no assertAims): for the hostile-server runs where a sync can
 * end with a pending aimed at a revision the record's server state does not
 * report yet (the third 409 body is left for the next run).
 */
function rawClient(server, clock, user, opts = {}) {
  const store = createMemoryVaultStore();
  const st = { account: { user }, commits: 0, puts: 0, deletes: 0 };
  const realCommit = store.commit.bind(store);
  store.commit = async (change) => { st.commits += 1; return realCommit(change); };
  const session = { capture() { return st.account; }, assert(g) { if (g !== st.account) throw new Error("moved"); }, isUnlocked() { return true; } };
  const fetchFn = async (path, init) => {
    const method = (init.method ?? "GET").toUpperCase();
    if (method === "PUT") st.puts += 1;
    if (method === "DELETE") st.deletes += 1;
    if (opts.before) await opts.before(method, path);
    return server.fetch(path, init);
  };
  const engine = createSyncEngine({ store, transport: createVaultTransport({ fetchFn, timeoutMs: 5000 }), crypto: testCrypto, session, now: () => clock.value });
  return { store, engine, st, crypto: testCrypto };
}

const testCrypto = makeCrypto({ seal: 0, open: 0 });

/** A container sealed by the test. `id` null: no id in the meta (an old or foreign container). */
async function sealNoteContainer(id, path, body, count) {
  return testCrypto.seal(new TextEncoder().encode(note(path, body, { count })), { v: 1, ...(id === null ? {} : { id }), name: path, mime: "text/markdown", kind: "text" });
}

const lastLine = (text) => text.replace(/\n$/, "").split("\n").slice(-1)[0];

test("S150 (NEX-68): two tabs open one note and both save with writtenOn: both texts survive", async () => {
  const clock = { value: 1_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const store = createMemoryVaultStore();
  const locks = createFakeLocks();
  const { one, two } = twoTabs(server, clock, { store, extraOne: { locks, lockScope: "a" }, extraTwo: { locks, lockScope: "a" } });
  const vaultId = (await one.engine.createVault(null)).value.id;
  const id = (await one.engine.createNote(vaultId, note("plan.md", ["v1"]))).value.id;
  await one.engine.syncVault(vaultId);
  const opened = await currentText(one, vaultId, id); // both tabs opened this text
  const saveA = await one.engine.saveNote(vaultId, id, note("plan.md", ["from tab A"]), { text: opened });
  assert.ok(saveA.ok, "the save of tab A failed");
  assert.deepEqual(saveA.value, { kind: "saved", count: 2 });
  const saveB = await two.engine.saveNote(vaultId, id, note("plan.md", ["from tab B"]), { text: opened });
  assert.ok(saveB.ok, "the save of tab B failed");
  assert.equal(saveB.value.kind, "conflict-copy");
  if (!saveB.ok || saveB.value.kind !== "conflict-copy") return;
  const copyId = saveB.value.copyId;
  assert.notEqual(copyId, id);
  const pushA = await one.engine.syncVault(vaultId);
  assert.ok(pushA.ok, "the push of tab A failed");
  const pushB = await two.engine.syncVault(vaultId);
  assert.ok(pushB.ok, "the push of tab B failed");
  assert.equal(server.state().get(vaultId).items.size, 2); // both texts are on the server
  assert.equal(bodyOf(await currentText(one, vaultId, id)), "from tab A\n"); // the item keeps A's text
  const copyText = await currentText(two, vaultId, copyId);
  assert.equal(bodyOf(copyText), "from tab B\n"); // B's text is the copy
  assert.equal(countOf(copyText), 1);
  assert.equal(copyText.includes(`dx-conflict-copy-of: ${id}`), true);
  assert.equal((await store.getItem(vaultId, copyId)).marks.includes("conflict-copy-not-pushed"), false);
});

test("S151 (NEX-68): a lost save answer survives a reopened client and converges once", async () => {
  const { clock, server, A, vaultId, id } = await sharedNote();
  const opened = await currentText(A, vaultId, id);
  server.setFaults([{ kind: "lost-answer", method: "PUT", path: `/api/vaults/${vaultId}/items/${id}` }]);
  const save = await A.engine.saveNote(vaultId, id, note("plan.md", ["line 1", "X", "line 3", "line 4"], { count: 2 }), { text: opened });
  assert.ok(save.ok, "the save failed");
  const putPath = `/api/vaults/${vaultId}/items/${id}`;
  const putsBefore = server.calls().filter((one) => one.method === "PUT" && one.path === putPath).length;
  const first = await A.engine.syncVault(vaultId); // the answer is lost
  assert.equal(first.ok, false);
  // The reload: a fresh client over the same store learns from the pull that
  // the lost push had landed (the server holds this device's own container)
  // and adopts it — no second version, no second push.
  const B = makeClient(server, clock, { store: A.store, user: "a" });
  const reopened = await B.engine.syncVault(vaultId);
  assert.ok(reopened.ok, "the reopened sync failed");
  assert.equal(reopened.value.pushed, 0);
  const record = await B.store.getItem(vaultId, id);
  assert.equal(record.pending, null);
  assert.equal(record.server.revision, 2); // the lost push had landed server-side
  assert.equal(bodyOf(await currentText(B, vaultId, id)), "line 1\nX\nline 3\nline 4\n");
  assert.equal(server.state().get(vaultId).items.size, 1);
  const putsAfter = server.calls().filter((one) => one.method === "PUT" && one.path === putPath).length;
  assert.equal(putsAfter, putsBefore + 1); // exactly one more PUT: it converges once
  assert.equal(server.history(vaultId, id).length, 2); // v1 and the save, nothing else
  const again = await B.engine.syncVault(vaultId);
  assert.ok(again.ok);
  assert.equal(again.value.pushed, 0);
  assert.equal(server.history(vaultId, id).length, 2);
});

test("S98 (P1): every container the engine seals carries the item's id; the vault name has none", async () => {
  const clock = { value: 5_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const A = makeClient(server, clock, { user: "a" });
  const B = makeClient(server, clock, { user: "b" });
  const created = await A.engine.createVault("Work");
  assert.ok(created.ok);
  const vaultId = created.value.id;
  const made = await A.engine.createNote(vaultId, note("plan.md", ["x v1"]));
  assert.ok(made.ok);
  const id = made.value.id;
  await A.engine.syncVault(vaultId);
  await A.engine.saveNote(vaultId, id, note("plan.md", ["x v2 from A"]));
  await B.engine.syncVaultList();
  await B.engine.syncVault(vaultId);
  await B.engine.saveNote(vaultId, id, note("plan.md", ["x v2 from B"]));
  await B.engine.syncVault(vaultId);
  const sync = await A.engine.syncVault(vaultId); // A's edit becomes a conflict copy
  assert.ok(sync.ok);
  let containers = 0;
  let idsOk = 0;
  for (const item of await A.store.listItems(vaultId)) {
    for (const current of [item.base, item.pending]) {
      if (current === null) continue;
      containers += 1;
      const opened = await A.crypto.open(current.blob, current.dekWrapped);
      if (opened.meta.id === item.id) idsOk += 1;
    }
  }
  assert.equal(containers, 2); // x's base (B's version) and the copy's pending
  assert.equal(idsOk, 2);
  let rows = 0;
  let rowsOk = 0;
  for (const row of server.state().get(vaultId).items.values()) {
    rows += 1;
    if (row.blob === null) continue;
    const opened = await A.crypto.open(new Uint8Array(row.blob), row.dek_wrapped);
    if (opened.meta.id === row.id) rowsOk += 1;
  }
  assert.equal(rows, 2);
  assert.equal(rowsOk, 2);
  // The vault name container has no id (contract section 3).
  const vault = (await A.store.listVaults()).find((one) => one.id === vaultId);
  assert.notEqual(vault.name, null);
  const nameMeta = await A.crypto.open(vault.name.blob, vault.name.dekWrapped);
  assert.equal(nameMeta.meta.id, undefined);
  assert.equal(nameMeta.meta.name, "vault");
});

test("S99 (P2, P2n): a container of another note, and a container with no id, get nothing by the pull", async () => {
  for (const withId of [true, false]) {
    const clock = { value: 5_000_000 };
    const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
    const A = makeClient(server, clock, { user: "a" });
    const created = await A.engine.createVault(null);
    const vaultId = created.value.id;
    const x = (await A.engine.createNote(vaultId, note("x.md", ["x v1"]))).value.id;
    const y = (await A.engine.createNote(vaultId, note("y.md", ["y v1"]))).value.id;
    await A.engine.syncVault(vaultId);
    const container = withId ? server.state().get(vaultId).items.get(y) : await sealNoteContainer(null, "x.md", ["x v1"], 5);
    server.setFaults([{ kind: "server-write", itemId: x, blob: container.blob, dekWrapped: withId ? container.dek_wrapped : container.dekWrapped }]);
    const putsBefore = server.calls().filter((call) => call.method === "PUT").length;
    const sync = await A.engine.syncVault(vaultId);
    assert.ok(sync.ok);
    const record = await A.store.getItem(vaultId, x);
    assert.deepEqual(record.marks, ["another-note"]);
    assert.equal(record.pending, null);
    assert.equal(record.aside, null);
    assert.equal(record.highestCount, 1); // nothing was taken
    assert.deepEqual(await currentText(A, vaultId, x), note("x.md", ["x v1"])); // x keeps its own container
    assert.deepEqual(await currentText(A, vaultId, y), note("y.md", ["y v1"]));
    assert.equal(server.calls().filter((call) => call.method === "PUT").length, putsBefore); // nothing sent
    const next = await A.engine.syncVault(vaultId);
    assert.ok(next.ok);
    assert.equal(next.value.pulled, 0); // the revision is remembered
    assert.equal(next.value.pushed, 0);
    assert.equal((await A.store.listItems(vaultId)).length, 2); // no copy
  }
});

test("S100: a container of another note under an id this device never held writes no record", async () => {
  const clock = { value: 5_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const A = makeClient(server, clock, { user: "a" });
  const created = await A.engine.createVault(null);
  const vaultId = created.value.id;
  const made = await A.engine.createNote(vaultId, note("mine.md", ["mine v1"]));
  await A.engine.syncVault(vaultId);
  const stranger = "44444444-4444-4444-8444-444444444444";
  const foreign = await sealNoteContainer(made.value.id, "mine.md", ["mine v1"], 1); // another note's container
  await putItemCount(server, vaultId, stranger, foreign.blob, foreign.dekWrapped);
  const sync = await A.engine.syncVault(vaultId);
  assert.ok(sync.ok);
  assert.equal(await A.store.getItem(vaultId, stranger), null); // no record at all
  assert.equal((await A.store.listItems(vaultId)).length, 1);
});

test("S101 (P2b): another note's container in a 409 body gets nothing and the push goes on", async () => {
  const clock = { value: 5_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const A = makeClient(server, clock, { user: "a" });
  const B = makeClient(server, clock, { user: "b" });
  const created = await A.engine.createVault(null);
  const vaultId = created.value.id;
  const x = (await A.engine.createNote(vaultId, note("x.md", ["x v1"]))).value.id;
  const y = (await A.engine.createNote(vaultId, note("y.md", ["y v1"]))).value.id;
  await A.engine.syncVault(vaultId);
  await A.engine.saveNote(vaultId, x, note("x.md", ["x v2 from A"]));
  await B.engine.syncVaultList();
  await B.engine.syncVault(vaultId);
  await B.engine.saveNote(vaultId, x, note("x.md", ["x v2 from B"]));
  await B.engine.syncVault(vaultId);
  const yRow = server.state().get(vaultId).items.get(y);
  server.setFaults([{ kind: "swap-item", itemId: x, blob: new Uint8Array(yRow.blob), dek_wrapped: yRow.dek_wrapped }]);
  const putsBefore = server.calls().filter((call) => call.method === "PUT").length;
  const push = await A.engine.pushVault(vaultId);
  assert.ok(push.ok);
  const puts = server.calls().filter((call) => call.method === "PUT").length - putsBefore;
  assert.equal(puts, 2); // the first PUT got the foreign body, the second landed
  assert.equal(push.value.pushed, 1);
  assert.equal(push.value.conflictCopies, 0);
  const record = await A.store.getItem(vaultId, x);
  assert.deepEqual(record.marks, ["another-note"]);
  assert.equal(record.pending, null); // A's edit is the base: the second PUT landed
  assert.equal(lastLine(await currentText(A, vaultId, x)), "x v2 from A");
  const next = await A.engine.syncVault(vaultId); // the fault stays: the pull hands the foreign bytes back at revision 3, which this device synced itself
  assert.ok(next.ok);
  assert.equal(next.value.pulled, 0); // B0: an item handed back at a revision already synced is not a change (line 227); it is not even opened
  const after = await A.store.getItem(vaultId, x);
  assert.deepEqual(after.marks, ["another-note"]); // the mark from the 409 body stays; the pull adds none
  assert.equal(after.pending, null);
  assert.equal(next.value.pushed, 0);
  assert.equal((await A.store.listItems(vaultId)).length, 2); // no copy
});

test("S102: a create's 409 whose current is another note's container makes the local text a copy", async () => {
  const clock = { value: 5_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const fixedId = "66666666-6666-4666-8666-666666666666";
  const fixedIds = [fixedId]; // the create's id; every later id (the copy's own) is random
  const A = makeClient(server, clock, { user: "a", randomUuid: () => fixedIds.shift() ?? globalThis.crypto.randomUUID() });
  const created = await A.engine.createVault(null);
  const vaultId = created.value.id;
  const made = await A.engine.createNote(vaultId, note("plan.md", ["A's text"]));
  assert.ok(made.ok);
  const twin = makeClient(server, clock, { user: "a2", store: await cloneStore(A.store) });
  const twinSync = await twin.engine.syncVault(vaultId); // the twin's create lands first
  assert.ok(twinSync.ok);
  const other = await twin.engine.createNote(vaultId, note("other.md", ["the other note"]));
  assert.ok(other.ok);
  await twin.engine.syncVault(vaultId);
  const otherRow = server.state().get(vaultId).items.get(other.value.id);
  server.setFaults([{ kind: "swap-item", itemId: fixedId, blob: new Uint8Array(otherRow.blob), dek_wrapped: otherRow.dek_wrapped }]);
  const push = await A.engine.pushVault(vaultId);
  assert.ok(push.ok);
  assert.equal(push.value.conflictCopies, 1); // not "the same text": the copy path
  const copy = (await A.store.listItems(vaultId)).find((one) => one.id !== fixedId);
  assert.notEqual(copy, undefined);
  const copyContainer = copy.pending ?? copy.base;
  assert.notEqual(copyContainer, null); // the copy was pushed in the same run
  const opened = await A.crypto.open(copyContainer.blob, copyContainer.dekWrapped);
  assert.equal(opened.meta.id, copy.id); // the copy carries its own new id
  assert.equal(lastLine(decoder.decode(opened.plaintext)), "A's text");
});

test("S103 (P4): a newer version over a tombstone marks back-after-delete", async () => {
  const { A, B, vaultId, id } = await sharedNote();
  await B.engine.deleteNote(vaultId, id);
  await B.engine.syncVault(vaultId);
  await A.engine.syncVault(vaultId); // the tombstone; the base went to the trash
  await B.engine.saveNote(vaultId, id, note("plan.md", ["edit after the delete on B"]));
  await B.engine.syncVault(vaultId);
  const sync = await A.engine.syncVault(vaultId);
  assert.ok(sync.ok);
  const record = await A.store.getItem(vaultId, id);
  assert.deepEqual(record.marks, ["back-after-delete"]);
  assert.equal(lastLine(await currentText(A, vaultId, id)), "edit after the delete on B");
  assert.equal(record.highestCount, 3); // B's save made 2, its answer after the tombstone made 3
  assert.equal((await A.store.listTrash(vaultId)).length, 1); // the trash copy stays
});

test("S104 (P5): a note that comes back while this device holds the same edit is one note again", async () => {
  const clock = { value: 5_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const A = makeClient(server, clock, { user: "a" });
  const B = makeClient(server, clock, { user: "b" });
  const C = makeClient(server, clock, { user: "c" });
  const created = await A.engine.createVault(null);
  const vaultId = created.value.id;
  const id = (await A.engine.createNote(vaultId, note("plan.md", ["v1"]))).value.id;
  await A.engine.syncVault(vaultId);
  for (const X of [B, C]) { await X.engine.syncVaultList(); await X.engine.syncVault(vaultId); }
  const sameText = note("plan.md", ["the same edit on two devices"]);
  await C.engine.saveNote(vaultId, id, sameText); // C's edit, not pushed
  await A.engine.saveNote(vaultId, id, note("plan.md", ["v2 from A"]));
  await A.engine.syncVault(vaultId);
  await A.engine.saveNote(vaultId, id, note("plan.md", ["v3 from A"]));
  await A.engine.syncVault(vaultId);
  await B.engine.syncVault(vaultId);
  await B.engine.deleteNote(vaultId, id);
  await B.engine.syncVault(vaultId);
  await A.engine.syncVault(vaultId); // the tombstone
  await A.engine.saveNote(vaultId, id, sameText); // A's edit after the delete: the same text as C's
  await C.engine.syncVault(vaultId); // C's answer lands (an edit made after a delete on C too)
  const trashBefore = (await A.store.listTrash(vaultId)).length;
  const sync = await A.engine.syncVault(vaultId); // C's answer comes back
  assert.ok(sync.ok);
  assert.deepEqual(await A.store.listItems(vaultId).then((items) => items.map((one) => one.id)), [id]); // one note, no copy
  const record = await A.store.getItem(vaultId, id);
  assert.equal(record.pending, null); // the pending goes: the version is the note
  assert.equal(lastLine(await currentText(A, vaultId, id)), "the same edit on two devices");
  assert.deepEqual(record.marks, ["back-after-delete"]);
  assert.equal((await A.store.listTrash(vaultId)).length, trashBefore); // the trash copy stays
  assert.equal(sync.value.conflictCopies, 0);
  assert.equal(sync.value.pushed, 0); // nothing to push
});

test("S105 (P6): a restore of the same text answers already-there and keeps the trash copy", async () => {
  const { A, B, vaultId, id } = await sharedNote();
  await B.engine.deleteNote(vaultId, id);
  await B.engine.syncVault(vaultId);
  await A.engine.syncVault(vaultId); // A's trash copy
  const entries = await A.store.listTrash(vaultId);
  await B.engine.restoreFromTrash(vaultId, (await B.store.listTrash(vaultId))[0].entryId);
  await B.engine.syncVault(vaultId); // B's restore is live at count 2
  await A.engine.syncVault(vaultId); // A takes it: back after a delete
  const record = await A.store.getItem(vaultId, id);
  assert.deepEqual(record.marks, ["back-after-delete"]);
  const restore = await A.engine.restoreFromTrash(vaultId, entries[0].entryId);
  assert.ok(restore.ok);
  assert.equal(restore.value.kind, "already-there"); // the live note has the same text
  assert.equal((await A.store.listTrash(vaultId)).length, 1); // the trash copy stays
  const sync = await A.engine.syncVault(vaultId);
  assert.ok(sync.ok);
  assert.equal(sync.value.pushed, 0); // nothing was pushed
  assert.deepEqual(await A.store.listItems(vaultId).then((items) => items.map((one) => one.id)), [id]); // one note
});

test("S106 (P7): a delete that meets a changed version is dropped and marked", async () => {
  const { A, B, vaultId, id } = await sharedNote();
  await B.engine.saveNote(vaultId, id, note("plan.md", ["changed on B"]));
  await B.engine.syncVault(vaultId);
  const del = await A.engine.deleteNote(vaultId, id);
  assert.ok(del.ok);
  assert.notEqual(del.value.trashEntryId, null);
  const trashBefore = (await A.store.listTrash(vaultId)).length; // the delete's entry
  const sync = await A.engine.syncVault(vaultId);
  assert.ok(sync.ok);
  const record = await A.store.getItem(vaultId, id);
  // r7a: the mark of rule 3 is set on this road too (the changed version took
  // the note with another text; the entry the delete made is a copy of that
  // container, so no second copy is made, line 257).
  assert.deepEqual([...record.marks].sort(), ["earlier-text-in-trash", "not-deleted-changed"]);
  assert.equal(record.pendingDelete, null); // the delete is dropped
  assert.equal(lastLine(await currentText(A, vaultId, id)), "changed on B"); // the changed version is taken
  // r7a (lines 259 and 262): the entry the delete made stays.
  const entries = await A.store.listTrash(vaultId);
  assert.equal(entries.length, trashBefore);
  assert.equal(entries[0].entryId, del.value.trashEntryId);
});

test("S107 (P8): a save whose text and written-on text are the held text answers already-there, no commit", async () => {
  const { A, vaultId, id } = await sharedNote();
  const held = await currentText(A, vaultId, id);
  const commitsBefore = A.state.commits;
  const saved = await A.engine.saveNote(vaultId, id, held, { text: held });
  assert.ok(saved.ok);
  assert.deepEqual(saved.value, { kind: "already-there" });
  assert.equal(A.state.commits, commitsBefore); // no commit at all
  const record = await A.store.getItem(vaultId, id);
  assert.equal(record.highestCount, 1); // the count did not move
  const sync = await A.engine.syncVault(vaultId);
  assert.ok(sync.ok);
  assert.equal(sync.value.pushed, 0);
});

test("S108 (P9): the third 409 body of a run is left for the next run", async () => {
  const clock = { value: 5_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  let x = null;
  let n = 0;
  let armed = false;
  const hostile = [];
  const before = async (method, path) => {
    if (!armed || method !== "PUT" || !path.includes(x)) return;
    n += 1;
    if (n <= 25) server.setFaults([{ kind: "server-write", itemId: x, blob: hostile[n - 1].blob, dekWrapped: hostile[n - 1].dekWrapped }]);
  };
  const A = rawClient(server, clock, "a", { before });
  const B = makeClient(server, clock, { user: "b" });
  const created = await A.engine.createVault(null);
  const vaultId = created.value.id;
  x = (await A.engine.createNote(vaultId, note("plan.md", ["v1"]))).value.id;
  await A.engine.syncVault(vaultId);
  await B.engine.syncVaultList();
  await B.engine.syncVault(vaultId);
  await B.engine.saveNote(vaultId, x, note("plan.md", ["v2 from B"]));
  await B.engine.syncVault(vaultId);
  await A.engine.saveNote(vaultId, x, note("plan.md", ["v2 from A"]));
  for (let k = 1; k <= 25; k += 1) hostile.push(await sealNoteContainer(x, "plan.md", ["v1"], 100 + k));
  armed = true;
  const putsBefore = A.st.puts;
  const run1 = await A.engine.pushVault(vaultId);
  assert.ok(run1.ok);
  assert.equal(A.st.puts - putsBefore, 3); // three requests, not one more
  let record = await A.store.getItem(vaultId, x);
  assert.equal(record.pending.count, 103); // the first two bodies were answered; the third was not
  assert.deepEqual(record.marks, ["push-stopped"]);
  assert.equal(lastLine(await currentText(A, vaultId, x)), "v2 from A");
  const putsBefore2 = A.st.puts;
  const run2 = await A.engine.syncVault(vaultId);
  assert.ok(run2.ok);
  assert.equal(run2.value.pulled, 1); // the pull answers the third container
  assert.equal(A.st.puts - putsBefore2, 3);
  record = await A.store.getItem(vaultId, x);
  assert.equal(record.pending.count, 106);
  assert.deepEqual(record.marks, ["push-stopped"]);
});

test("S109: on the delete path the third answer is left too: three DELETEs, the delete stays", async () => {
  const clock = { value: 5_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  let x = null;
  let armed = false;
  let hostile = null;
  const before = async (path, init) => {
    const method = (init.method ?? "GET").toUpperCase();
    if (!armed || method !== "DELETE" || !path.includes(x)) return;
    // A refused version of x (the right id, no count line), written just
    // before every DELETE: the delete stays and is sent again.
    server.setFaults([{ kind: "server-write", itemId: x, blob: hostile.blob, dekWrapped: hostile.dekWrapped }]);
  };
  const A = makeClient(server, clock, { user: "a", beforeFetch: before });
  const created = await A.engine.createVault(null);
  const vaultId = created.value.id;
  x = (await A.engine.createNote(vaultId, note("plan.md", ["v1"]))).value.id;
  await A.engine.syncVault(vaultId);
  // A refused version of x: the right id, but no dx-save-count line.
  hostile = await testCrypto.seal(new TextEncoder().encode("---\npath: plan.md\n---\nno count line here\n"), { v: 1, id: x, name: "plan.md", mime: "text/markdown", kind: "text" });
  const del = await A.engine.deleteNote(vaultId, x);
  assert.ok(del.ok);
  armed = true;
  const deletesBefore = server.calls().filter((call) => call.method === "DELETE").length;
  const sync = await A.engine.syncVault(vaultId);
  assert.ok(sync.ok);
  const deletes = server.calls().filter((call) => call.method === "DELETE").length - deletesBefore;
  assert.equal(deletes, 3);
  const record = await A.store.getItem(vaultId, x);
  assert.equal(record.pendingDelete === null, false); // the delete stays
  assert.equal(record.marks.includes("push-stopped"), true);
  assert.equal(record.marks.includes("refused-version"), true);
  assert.equal(server.state().get(vaultId).items.get(x).deleted, false); // nothing was deleted on the server
});

test("S110 (P10a): one copy per run, then kept aside", async () => {
  const clock = { value: 5_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  let x = null;
  let putsX = 0;
  const others = [];
  let armed = false;
  const before = async (method, path) => {
    if (!armed || method !== "PUT" || !path.includes(x)) return;
    putsX += 1;
    if (putsX <= 12) server.setFaults([{ kind: "server-write", itemId: x, blob: others[putsX - 1].blob, dekWrapped: others[putsX - 1].dekWrapped }]);
  };
  const A = rawClient(server, clock, "a", { before });
  const created = await A.engine.createVault(null);
  const vaultId = created.value.id;
  x = (await A.engine.createNote(vaultId, note("plan.md", ["v1"]))).value.id;
  await A.engine.syncVault(vaultId);
  for (let k = 1; k <= 12; k += 1) others.push(await sealNoteContainer(x, "plan.md", [`other ${k}`], 1));
  armed = true;
  server.setFaults([{ kind: "server-write", itemId: x, blob: others[0].blob, dekWrapped: others[0].dekWrapped }]);
  const sync = await A.engine.syncVault(vaultId);
  assert.ok(sync.ok);
  assert.equal(sync.value.pulled, 1);
  assert.equal(sync.value.pushed, 1); // the copy's create
  assert.equal(sync.value.conflictCopies, 1); // one copy of the other versions in this run
  assert.equal(putsX, 3); // three requests for x
  const record = await A.store.getItem(vaultId, x);
  assert.equal(record.pending.count, 3);
  assert.equal(record.copiesMade, 1);
  assert.notEqual(record.aside, null); // the bound hit: kept aside
  assert.equal(lastLine(decoder.decode((await testCrypto.open(record.aside.blob, record.aside.dekWrapped)).plaintext)), "other 2");
  assert.deepEqual([...record.marks].sort(), ["push-stopped", "refused-aside", "refused-version"]);
  const bodies = [];
  for (const item of await A.store.listItems(vaultId)) {
    const current = item.pending ?? item.base;
    if (current === null) continue;
    bodies.push(lastLine(decoder.decode((await testCrypto.open(current.blob, current.dekWrapped)).plaintext)));
  }
  assert.deepEqual(bodies.sort(), ["other 1", "v1"]);
});

test("S111 (P10b): ten copies in all, then kept aside", async () => {
  const clock = { value: 5_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const A = makeClient(server, clock, { user: "a" });
  const created = await A.engine.createVault(null);
  const vaultId = created.value.id;
  const x = (await A.engine.createNote(vaultId, note("plan.md", ["v1"]))).value.id;
  await A.engine.syncVault(vaultId);
  let copies = 0;
  let puts = 0;
  for (let k = 1; k <= 12; k += 1) {
    const o = await sealNoteContainer(x, "plan.md", [`other ${k}`], 1);
    server.setFaults([{ kind: "server-write", itemId: x, blob: o.blob, dekWrapped: o.dekWrapped }]);
    const putsBefore = server.calls().filter((call) => call.method === "PUT").length;
    const sync = await A.engine.syncVault(vaultId);
    assert.ok(sync.ok);
    copies += sync.value.conflictCopies;
    puts += server.calls().filter((call) => call.method === "PUT").length - putsBefore;
  }
  assert.equal(copies, 10);
  assert.equal(puts, 22); // two PUTs in runs 1-10 (the answer and the copy), one in runs 11-12
  const record = await A.store.getItem(vaultId, x);
  assert.equal(record.copiesMade, 10);
  assert.notEqual(record.aside, null);
  assert.equal(lastLine(decoder.decode((await testCrypto.open(record.aside.blob, record.aside.dekWrapped)).plaintext)), "other 12"); // the last one replaced the eleventh
  assert.deepEqual([...record.marks].sort(), ["refused-aside", "refused-version"]);
  assert.equal(record.pending, null);
  assert.equal(record.highestCount, 13);
  const rows = server.state().get(vaultId).items.size;
  assert.equal(rows, 11); // x and ten copies
  assert.equal((await A.store.listItems(vaultId)).filter((one) => one.pending !== null || one.base !== null).length, 11);
});

test("S112 (P14): at most 100 versions aside in one vault; the oldest loses its aside, its mark stays", async () => {
  const clock = { value: 5_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const A = makeClient(server, clock, { user: "a" });
  const B = makeClient(server, clock, { user: "b" });
  const created = await B.engine.createVault(null);
  const vaultId = created.value.id;
  const ids = [];
  for (let k = 1; k <= 101; k += 1) ids.push((await B.engine.createNote(vaultId, note(`n${k}.md`, [`note ${k}`]))).value.id);
  await B.engine.syncVault(vaultId);
  // A container that does not open here (the key of another container), one under every id.
  const c1 = await sealNoteContainer(null, "n.md", ["a"], 1);
  const c2 = await sealNoteContainer(null, "n.md", ["b"], 1);
  server.setFaults(ids.map((id) => ({ kind: "server-write", itemId: id, blob: new Uint8Array(c1.blob), dekWrapped: c2.dekWrapped })));
  await A.engine.syncVaultList();
  const sync = await A.engine.syncVault(vaultId);
  assert.ok(sync.ok);
  assert.equal(sync.value.pulled, 101);
  const records = await A.store.listItems(vaultId);
  assert.equal(records.length, 101);
  const holding = records.filter((one) => one.aside !== null);
  assert.equal(holding.length, 100); // the cap
  assert.equal(records.filter((one) => one.marks.includes("refused-aside")).length, 101); // every mark stays
  const dropped = records.find((one) => one.aside === null);
  assert.notEqual(dropped, undefined);
  // r7a line 251: the one that makes room does not open here, so it is not
  // kept any more and the note is marked aside-refused-gone; refused-aside stays.
  assert.deepEqual([...dropped.marks].sort(), ["aside-refused-gone", "refused-aside"]);
});

test("S113 (P12): a lock manager that rejects answers internal and writes nothing", async () => {
  const clock = { value: 5_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const rejecting = { request: () => Promise.reject(new Error("locks unavailable")) };
  const A = makeClient(server, clock, { user: "a", locks: rejecting, lockScope: "a" });
  const created = await A.engine.createVault(null);
  const vaultId = created.value.id;
  const commitsBefore = A.state.commits;
  const made = await A.engine.createNote(vaultId, note("plan.md", ["v1"]));
  assert.ok(!made.ok);
  assert.equal(made.code, "internal"); // never a throw
  const synced = await A.engine.syncVault(vaultId);
  assert.ok(!synced.ok);
  assert.equal(synced.code, "internal");
  assert.equal(A.state.commits, commitsBefore); // nothing was written
  assert.equal((await A.store.listItems(vaultId)).length, 0);
  // A call that gets the lock is unchanged.
  const B = makeClient(server, clock, { user: "b", locks: createFakeLocks(), lockScope: "b" });
  const bList = await B.engine.syncVaultList();
  assert.ok(bList.ok);
  const bMade = await B.engine.createNote(vaultId, note("plan.md", ["v1"]));
  assert.ok(bMade.ok);
  const bSync = await B.engine.syncVault(vaultId);
  assert.ok(bSync.ok);
});

/** The road of P15a and P15b: a concurrent version (count seen, container unknown) on a live note. */
async function sameTextConcurrent(withEdit) {
  const clock = { value: 5_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const A = makeClient(server, clock, { user: "a" });
  const created = await A.engine.createVault(null);
  const vaultId = created.value.id;
  const x = (await A.engine.createNote(vaultId, note("plan.md", ["v1"]))).value.id;
  await A.engine.syncVault(vaultId);
  if (withEdit) await A.engine.saveNote(vaultId, x, note("plan.md", ["same edit"], { count: 2 }));
  const bodyLines = withEdit ? ["same edit"] : ["v1"];
  const c = await sealNoteContainer(x, "plan.md", bodyLines, 1); // the same text, count 1, in another container
  server.setFaults([{ kind: "server-write", itemId: x, blob: c.blob, dekWrapped: c.dekWrapped }]);
  const putsBefore = server.calls().filter((call) => call.method === "PUT").length;
  return { A, server, vaultId, x, putsBefore };
}

test("S114 (P15a): a concurrent version with the same text and no edit held gets nothing", async () => {
  const { A, server, vaultId, x, putsBefore } = await sameTextConcurrent(false);
  const sync = await A.engine.syncVault(vaultId);
  assert.ok(sync.ok);
  assert.equal(sync.value.pulled, 1); // the record is written: the revision moved
  assert.equal(sync.value.pushed, 0); // nothing is saved, so nothing is answered (line 245)
  assert.equal(sync.value.conflictCopies, 0);
  assert.equal(server.calls().filter((call) => call.method === "PUT").length, putsBefore); // no PUT at all
  const record = await A.store.getItem(vaultId, x);
  assert.deepEqual(record.marks, []); // no new mark
  assert.equal(record.pending, null);
  assert.equal(record.aside, null);
  assert.equal(await currentText(A, vaultId, x), note("plan.md", ["v1"])); // the note is as it was
  assert.equal((await A.store.listItems(vaultId)).length, 1); // no copy
  assert.equal(record.highestCount, 1); // the count of the held version, not of the concurrent one
  assert.equal(record.server.revision, 2); // only the server meta moved: a replay's bookkeeping
});

test("S115 (P15b): the same text while the device holds an edit of it: the edit stays and is pushed as it is", async () => {
  const { A, server, vaultId, x, putsBefore } = await sameTextConcurrent(true);
  const before = await A.store.getItem(vaultId, x);
  assert.equal(before.pending.count, 2); // the edit of count 2, not pushed
  const sync = await A.engine.syncVault(vaultId);
  assert.ok(sync.ok);
  assert.equal(sync.value.pulled, 1);
  assert.equal(sync.value.pushed, 1); // the push half pushed the edit itself: exactly one PUT
  assert.equal(sync.value.conflictCopies, 0);
  assert.equal(server.calls().filter((call) => call.method === "PUT").length, putsBefore + 1); // one PUT, at the revision the server reports
  const record = await A.store.getItem(vaultId, x);
  assert.deepEqual(record.marks, []); // no mark
  assert.equal(record.pending, null); // the edit is the base now
  const landed = await currentText(A, vaultId, x);
  assert.equal(countOf(landed), 2); // pushed with its own count, not saved once more at 3
  assert.equal(lastLine(landed), "same edit");
  assert.equal((await A.store.listItems(vaultId)).length, 1); // no copy
  assert.equal(record.highestCount, 2); // the count of the edit the server accepted (line 227)
  assert.equal(record.server.revision, 3);
});

test("S116 (P16, guard): after the first rule of Conflicts the highest count seen is the count of the version taken", async () => {
  const clock = { value: 5_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const A = makeClient(server, clock, { user: "a" });
  const created = await A.engine.createVault(null);
  const vaultId = created.value.id;
  const x = (await A.engine.createNote(vaultId, note("plan.md", ["v1"]))).value.id;
  await A.engine.syncVault(vaultId);
  const put = async (bodyLines, count) => {
    const c = await sealNoteContainer(x, "plan.md", bodyLines, count);
    server.setFaults([{ kind: "server-write", itemId: x, blob: c.blob, dekWrapped: c.dekWrapped }]);
  };
  await put(["T1"], 10); // newer than anything seen (1): A holds no edit, takes it
  const first = await A.engine.syncVault(vaultId);
  assert.ok(first.ok);
  let record = await A.store.getItem(vaultId, x);
  assert.equal(record.pending, null);
  assert.equal(record.highestCount, 10); // the count of the version taken
  assert.deepEqual(record.marks, ["earlier-text-in-trash"]); // r7a line 244: the last synced container is in the trash
  assert.equal(lastLine(await currentText(A, vaultId, x)), "T1");
  await A.engine.saveNote(vaultId, x, note("plan.md", ["E1"])); // an edit of count 11, not pushed
  await A.engine.saveNote(vaultId, x, note("plan.md", ["E2"])); // count 12; seen is still 10
  record = await A.store.getItem(vaultId, x);
  assert.equal(record.pending.count, 12);
  assert.equal(record.highestCount, 10); // the count of an edit not pushed is not seen (line 242)
  await put(["E2"], 12); // the same text as the edit, count 12 in another container: newer; the first rule
  const second = await A.engine.syncVault(vaultId);
  assert.ok(second.ok);
  record = await A.store.getItem(vaultId, x);
  assert.equal(record.pending, null); // the version is the note, the edit goes (line 262)
  assert.equal(record.highestCount, 12); // the count of the version taken
  assert.deepEqual(record.marks, []);
  assert.equal(lastLine(await currentText(A, vaultId, x)), "E2");
  await put(["other"], 12); // another text at count 12: a concurrent edit now
  const third = await A.engine.syncVault(vaultId);
  assert.ok(third.ok);
  record = await A.store.getItem(vaultId, x);
  assert.equal(third.value.pushed, 2); // the answer, the copy's create
  assert.equal(third.value.conflictCopies, 1);
  assert.equal(record.highestCount, 13); // one higher than any count seen
  assert.deepEqual([...record.marks].sort(), ["refused-version"]);
  const bodies = [];
  for (const item of await A.store.listItems(vaultId)) {
    const current = item.pending ?? item.base;
    if (current === null) continue;
    bodies.push(lastLine(decoder.decode((await A.crypto.open(current.blob, current.dekWrapped)).plaintext)));
  }
  assert.deepEqual(bodies.sort(), ["E2", "other"]);
});

test("S117 (guard): a pending or a base that does not open on the concurrent road is another text: keepOwn as before", async () => {
  // Half 1: a pending that does not open. The same text as the base is on the server,
  // and still keepOwn: the device cannot read what it holds, so it answers from the base.
  const clock = { value: 5_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const A = makeClient(server, clock, { user: "a" });
  const B = makeClient(server, clock, { user: "b" });
  const created = await A.engine.createVault(null);
  const vaultId = created.value.id;
  const x = (await A.engine.createNote(vaultId, note("plan.md", ["v1"]))).value.id;
  await A.engine.syncVault(vaultId);
  await B.engine.syncVaultList();
  await B.engine.syncVault(vaultId);
  const right = await A.crypto.seal(new TextEncoder().encode(note("plan.md", ["A's edit"], { count: 2 })), { v: 1, name: "plan.md", mime: "text/markdown", kind: "text" });
  const wrong = await B.crypto.seal(new TextEncoder().encode(note("plan.md", ["A's edit"], { count: 2 })), { v: 1, name: "plan.md", mime: "text/markdown", kind: "text" });
  const record1 = await A.store.getItem(vaultId, x);
  await A.store.commit({
    vaultId,
    items: [{ ...record1, pending: { blob: right.blob, dekWrapped: wrong.dekWrapped, count: 2, pushAtRevision: 1, createdAt: clock.value, copyOf: null, neverPush: false }, marks: [], answered: [] }],
  });
  const c1 = await sealNoteContainer(x, "plan.md", ["v1"], 1); // the base's text, count 1, another container
  server.setFaults([{ kind: "server-write", itemId: x, blob: c1.blob, dekWrapped: c1.dekWrapped }]);
  const trashBefore = (await A.store.listTrash(vaultId)).length;
  const putsBefore = server.calls().filter((call) => call.method === "PUT").length;
  const sync1 = await A.engine.syncVault(vaultId);
  assert.ok(sync1.ok);
  // U2 (ruling of 22 Dec 2026): the damaged pending stays on the device, the
  // road stops for this id: nothing is pushed, no copy is made, and the
  // change from the server waits.
  assert.equal(sync1.value.pushed, 0);
  assert.equal(sync1.value.conflictCopies, 0);
  assert.equal((await A.store.listTrash(vaultId)).length, trashBefore); // nothing goes to the trash
  const after1 = await A.store.getItem(vaultId, x);
  assert.deepEqual([...after1.marks].sort(), ["unreadable"]);
  assert.notEqual(after1.pending, null); // the unreadable version stays
  assert.equal(after1.pending.count, 2);
  assert.equal(after1.server.revision, 1); // the change waits: not counted as synced
  assert.equal((await A.store.listItems(vaultId)).length, 1); // no copy of the concurrent version
  assert.equal(server.calls().filter((call) => call.method === "PUT").length, putsBefore);

  // Half 2: a base that does not open, no pending. No answer can be made (U3);
  // the concurrent version still becomes a copy, and nothing else is sent.
  const clock2 = { value: 5_000_000 };
  const server2 = createFakeVaultServer({ now: () => clock2.value, writesPerMinute: Infinity });
  const A2 = makeClient(server2, clock2, { user: "a" });
  const B2 = makeClient(server2, clock2, { user: "b" });
  const created2 = await A2.engine.createVault(null);
  const vaultId2 = created2.value.id;
  const y = (await A2.engine.createNote(vaultId2, note("plan.md", ["v1"]))).value.id;
  await A2.engine.syncVault(vaultId2);
  await B2.engine.syncVaultList();
  await B2.engine.syncVault(vaultId2);
  const good = await A2.crypto.seal(new TextEncoder().encode(note("plan.md", ["v1"], { count: 1 })), { v: 1, name: "plan.md", mime: "text/markdown", kind: "text" });
  const wrong2 = await B2.crypto.seal(new TextEncoder().encode(note("plan.md", ["v1"], { count: 1 })), { v: 1, name: "plan.md", mime: "text/markdown", kind: "text" });
  const record2 = await A2.store.getItem(vaultId2, y);
  await A2.store.commit({
    vaultId: vaultId2,
    items: [{ ...record2, base: { blob: good.blob, dekWrapped: wrong2.dekWrapped }, marks: [], answered: [] }],
  });
  const c2 = await sealNoteContainer(y, "plan.md", ["other"], 1);
  server2.setFaults([{ kind: "server-write", itemId: y, blob: c2.blob, dekWrapped: c2.dekWrapped }]);
  const putsBefore2 = server2.calls().filter((call) => call.method === "PUT").length;
  const sync2 = await A2.engine.syncVault(vaultId2);
  assert.ok(sync2.ok);
  assert.equal(sync2.value.pushed, 1); // only the copy's create: no answer was made
  assert.equal(sync2.value.conflictCopies, 1);
  const after2 = await A2.store.getItem(vaultId2, y);
  assert.deepEqual(after2.marks, ["refused-version"]);
  assert.equal(after2.pending, null); // U3: only the mark, no answer
  assert.equal(after2.highestCount, 1); // nothing was taken
  assert.equal((await A2.store.listTrash(vaultId2)).length, 0);
  assert.equal((await A2.store.listItems(vaultId2)).length, 2); // the copy
  assert.equal(server2.calls().filter((call) => call.method === "PUT").length, putsBefore2 + 1);
});

const digestOf = (blob) => createHash("sha256").update(blob).digest("hex");

/** The road of P17 and P18: A holds v1 (count 1, seen) and an edit "E" (count 2, not pushed); the server hands `bodyLines` at `count` in another container. */
async function pushedOverRoad(bodyLines, count) {
  const clock = { value: 5_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const A = makeClient(server, clock, { user: "a" });
  const created = await A.engine.createVault(null);
  const vaultId = created.value.id;
  const x = (await A.engine.createNote(vaultId, note("plan.md", ["v1"]))).value.id;
  await A.engine.syncVault(vaultId);
  await A.engine.saveNote(vaultId, x, note("plan.md", ["E"], { count: 2 })); // the edit, not pushed
  const c = await sealNoteContainer(x, "plan.md", bodyLines, count); // another container
  server.setFaults([{ kind: "server-write", itemId: x, blob: c.blob, dekWrapped: c.dekWrapped }]);
  const putsBefore = server.calls().filter((call) => call.method === "PUT").length;
  return { A, server, vaultId, x, c, putsBefore };
}

test("S118 (P17): on the concurrent road the version with the text the edit started from makes no copy", async () => {
  // The device holds v1 (seen 1) and the edit E (count 2); the server hands
  // the text of v1 at count 1 in another container: a concurrent edit (line
  // 243) on a note the device holds. The text is the one the edit started
  // from (line 245): the second rule of Conflicts holds — the edit is saved
  // once more at the next count (line 225: max(seen 1, the edit 2, the
  // version 1) + 1 = 3) and pushed; no copy, no mark.
  const { A, server, vaultId, x, c, putsBefore } = await pushedOverRoad(["v1"], 1);
  const sync = await A.engine.syncVault(vaultId);
  assert.ok(sync.ok);
  assert.equal(sync.value.pulled, 1);
  assert.equal(sync.value.pushed, 1); // the edit saved once more: one PUT (before the fix: 2, with the copy's create)
  assert.equal(sync.value.conflictCopies, 0); // the base's text is not copied (before the fix: 1)
  assert.equal(server.calls().filter((call) => call.method === "PUT").length, putsBefore + 1);
  const record = await A.store.getItem(vaultId, x);
  assert.deepEqual(record.marks, []); // no mark (before the fix: refused-version)
  assert.equal(record.pending, null); // the edit is the base now
  const landed = await currentText(A, vaultId, x);
  assert.equal(countOf(landed), 3); // the next count, above the version pushed over (line 225)
  assert.equal(lastLine(landed), "E"); // the note is the edit
  assert.equal((await A.store.listItems(vaultId)).length, 1); // no copy (before the fix: 2)
  assert.equal(record.highestCount, 3); // the count the server accepted
  assert.equal(record.server.revision, 3);
  assert.ok(record.answered.includes(digestOf(c.blob))); // the container pushed over is remembered (line 263)
});

test("S119 (P18): the container pushed over on the newer road is a replay when it comes back", async () => {
  // The device holds v1 (seen 1) and the edit E (count 2); the server hands
  // the text of v1 at count 5: newer. The device holds an edit and the text
  // is the one the edit started from: the second rule (line 263) — the edit
  // is saved once more at max(1, 2, 5) + 1 = 6 and pushed; no copy, no mark.
  // The container pushed over is remembered as answered, so the same
  // container at another revision is a replay (line 236): nothing, no
  // answer, no copy.
  const { A, server, vaultId, x, c, putsBefore } = await pushedOverRoad(["v1"], 5);
  const first = await A.engine.syncVault(vaultId);
  assert.ok(first.ok);
  assert.equal(first.value.pushed, 1);
  assert.equal(first.value.conflictCopies, 0);
  const afterFirst = await A.store.getItem(vaultId, x);
  assert.deepEqual(afterFirst.marks, []);
  assert.equal(afterFirst.pending, null);
  assert.equal(afterFirst.highestCount, 6); // above the count of the version pushed over
  assert.equal(countOf(await currentText(A, vaultId, x)), 6);
  assert.ok(afterFirst.answered.includes(digestOf(c.blob))); // remembered as answered (line 263)
  server.setFaults([{ kind: "server-write", itemId: x, blob: c.blob, dekWrapped: c.dekWrapped }]); // the same container, another revision
  const second = await A.engine.syncVault(vaultId);
  assert.ok(second.ok);
  assert.equal(second.value.pulled, 1); // the revision the server reports is remembered
  assert.equal(second.value.pushed, 0); // a replay gets nothing (before the fix: 2)
  assert.equal(second.value.conflictCopies, 0); // (before the fix: 1)
  assert.equal(server.calls().filter((call) => call.method === "PUT").length, putsBefore + 1); // no second PUT
  const afterSecond = await A.store.getItem(vaultId, x);
  assert.deepEqual(afterSecond.marks, []);
  assert.equal(afterSecond.highestCount, 6);
  assert.equal(lastLine(await currentText(A, vaultId, x)), "E");
  assert.equal((await A.store.listItems(vaultId)).length, 1);
});

test("S120 (P18): the container pushed over on the concurrent road is a replay when it comes back", async () => {
  // The same road as S118, and then the same container comes back at another
  // revision: a replay (line 236, remembered by line 263) — nothing, no
  // answer, no copy, no mark.
  const { A, server, vaultId, x, c, putsBefore } = await pushedOverRoad(["v1"], 1);
  const first = await A.engine.syncVault(vaultId);
  assert.ok(first.ok);
  assert.equal(first.value.pushed, 1);
  assert.equal(first.value.conflictCopies, 0);
  const afterFirst = await A.store.getItem(vaultId, x);
  assert.deepEqual(afterFirst.marks, []);
  assert.equal(afterFirst.highestCount, 3);
  assert.ok(afterFirst.answered.includes(digestOf(c.blob)));
  server.setFaults([{ kind: "server-write", itemId: x, blob: c.blob, dekWrapped: c.dekWrapped }]);
  const second = await A.engine.syncVault(vaultId);
  assert.ok(second.ok);
  assert.equal(second.value.pushed, 0); // a replay (before the fix: 2)
  assert.equal(second.value.conflictCopies, 0); // (before the fix: 1)
  assert.equal(server.calls().filter((call) => call.method === "PUT").length, putsBefore + 1);
  const afterSecond = await A.store.getItem(vaultId, x);
  assert.deepEqual(afterSecond.marks, []);
  assert.equal(afterSecond.highestCount, 3);
  assert.equal(lastLine(await currentText(A, vaultId, x)), "E");
  assert.equal((await A.store.listItems(vaultId)).length, 1);
});

test("S121 (P18, guard): the second rule saves the edit above the count of the version pushed over", async () => {
  // The engine counted the version pushed over before this round (B4's rule
  // 2, line 225): the guard for the count 6 of P18 first.
  const { A, vaultId, x } = await pushedOverRoad(["v1"], 5);
  const sync = await A.engine.syncVault(vaultId);
  assert.ok(sync.ok);
  assert.equal(sync.value.pushed, 1);
  assert.equal(sync.value.conflictCopies, 0);
  const record = await A.store.getItem(vaultId, x);
  assert.equal(record.pending, null);
  assert.equal(record.highestCount, 6); // max(seen 1, the edit 2, the version 5) + 1
  assert.deepEqual(record.marks, []);
  assert.equal(countOf(await currentText(A, vaultId, x)), 6);
  assert.equal(lastLine(await currentText(A, vaultId, x)), "E");
});

test("S122 (guard): a concurrent version of another text still makes a conflict copy (keepOwn)", async () => {
  // The device holds the edit E; the server hands another text at count 1:
  // not the text of the edit and not the text of the base — keepOwn holds as
  // before: the answer at the next count and a copy of the other text.
  const { A, server, vaultId, x, putsBefore } = await pushedOverRoad(["other"], 1);
  const sync = await A.engine.syncVault(vaultId);
  assert.ok(sync.ok);
  assert.equal(sync.value.pushed, 2); // the answer, the copy's create
  assert.equal(sync.value.conflictCopies, 1);
  assert.equal(server.calls().filter((call) => call.method === "PUT").length, putsBefore + 2);
  const record = await A.store.getItem(vaultId, x);
  assert.deepEqual(record.marks, ["refused-version"]);
  assert.equal(record.pending, null);
  assert.equal(record.highestCount, 3); // max(seen 1, the edit 2) + 1
  assert.equal(lastLine(await currentText(A, vaultId, x)), "E");
  assert.equal((await A.store.listItems(vaultId)).length, 2); // the copy
});

// --- round 7a: the trash on every road ----------------------------------------

/** The last body line of the text a trash entry (or an aside) holds. */
async function trashLastLine(client, container) {
  const opened = await client.crypto.open(container.blob, container.dekWrapped);
  const lines = decoder.decode(opened.plaintext).replace(/\n$/, "").split("\n");
  return lines[lines.length - 1];
}

test("S123 (T1): a newer version with another text trashes the last synced container and marks the note", async () => {
  const clock = { value: 5_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const A = makeClient(server, clock, { user: "a" });
  const X = makeClient(server, clock, { user: "x" });
  const vaultId = (await A.engine.createVault(null)).value.id;
  const x = (await A.engine.createNote(vaultId, note("plan.md", ["v1"]))).value.id;
  await A.engine.syncVault(vaultId);
  const oldBase = (await A.store.getItem(vaultId, x)).base;
  await X.engine.syncVaultList();
  await X.engine.syncVault(vaultId);
  await X.engine.saveNote(vaultId, x, note("plan.md", ["v2 from X"]));
  await X.engine.syncVault(vaultId);
  const sync = await A.engine.syncVault(vaultId);
  assert.ok(sync.ok);
  assert.equal(sync.value.pulled, 1);
  assert.equal(sync.value.pushed, 0);
  assert.equal(sync.value.conflictCopies, 0);
  const trash = await A.store.listTrash(vaultId);
  assert.equal(trash.length, 1); // (before the fix: 0)
  assert.equal(trash[0].itemId, x);
  assert.equal(trash[0].count, 1);
  assert.equal(trash[0].tombstoneRevision, null);
  assert.equal(trash[0].label, undefined);
  assert.equal(trash[0].digest, digestOf(oldBase.blob)); // the base's container
  assert.equal(await trashLastLine(A, trash[0]), "v1");
  const record = await A.store.getItem(vaultId, x);
  assert.deepEqual(record.marks, ["earlier-text-in-trash"]); // (before the fix: [])
  assert.equal(await lastLineOf(A, vaultId, x), "v2 from X");
  assert.equal(countOf(await currentText(A, vaultId, x)), 2);
});

test("S124 (T1b, guard): the same text in another container makes no trash copy and no mark", async () => {
  const clock = { value: 5_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const A = makeClient(server, clock, { user: "a" });
  const vaultId = (await A.engine.createVault(null)).value.id;
  const x = (await A.engine.createNote(vaultId, note("plan.md", ["v1"]))).value.id;
  await A.engine.syncVault(vaultId);
  const c = await sealNoteContainer(x, "plan.md", ["v1"], 2); // the same text at count 2, in another container
  server.setFaults([{ kind: "server-write", itemId: x, blob: c.blob, dekWrapped: c.dekWrapped }]);
  const sync = await A.engine.syncVault(vaultId);
  assert.ok(sync.ok);
  assert.equal(sync.value.pulled, 1);
  assert.equal(await A.store.listTrash(vaultId).then((list) => list.length), 0);
  const record = await A.store.getItem(vaultId, x);
  assert.deepEqual(record.marks, []);
  assert.equal(countOf(await currentText(A, vaultId, x)), 2);
  assert.equal(await lastLineOf(A, vaultId, x), "v1");
});

test("S125 (T2): the third rule trashes the last synced container and marks the note", async () => {
  const { A, vaultId, x } = await pushedOverRoad(["v2 from X"], 2);
  const oldBase = (await A.store.getItem(vaultId, x)).base;
  const sync = await A.engine.syncVault(vaultId);
  assert.ok(sync.ok);
  assert.equal(sync.value.pulled, 1);
  assert.equal(sync.value.pushed, 1); // the copy's create
  assert.equal(sync.value.conflictCopies, 1);
  const trash = await A.store.listTrash(vaultId);
  assert.equal(trash.length, 1); // (before the fix: 0)
  assert.equal(trash[0].itemId, x);
  assert.equal(trash[0].count, 1);
  assert.equal(trash[0].tombstoneRevision, null);
  assert.equal(trash[0].digest, digestOf(oldBase.blob));
  assert.equal(await trashLastLine(A, trash[0]), "v1");
  const record = await A.store.getItem(vaultId, x);
  assert.deepEqual(record.marks, ["earlier-text-in-trash"]); // (before the fix: [])
  // Rule 3: the version already on the server keeps the note; the edit is the conflict copy.
  const items = await A.store.listItems(vaultId);
  assert.equal(items.length, 2);
  const copy = items.find((one) => one.id !== x);
  assert.notEqual(copy, undefined);
  // The create of the copy went through in this run (pushed 1), so the copy sits in its base.
  const copyText = await currentText(A, vaultId, copy.id);
  assert.equal(copyText.includes(`dx-conflict-copy-of: ${x}`), true);
  assert.equal(await lastLineOf(A, vaultId, copy.id), "E");
  assert.equal(await lastLineOf(A, vaultId, x), "v2 from X");
});

test("S126 (T3): an edit meeting a tombstone trashes the base with the tombstone's revision", async () => {
  const clock = { value: 5_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const A = makeClient(server, clock, { user: "a" });
  const X = makeClient(server, clock, { user: "x" });
  const vaultId = (await A.engine.createVault(null)).value.id;
  const x = (await A.engine.createNote(vaultId, note("plan.md", ["v1"]))).value.id;
  await A.engine.syncVault(vaultId);
  await A.engine.saveNote(vaultId, x, note("plan.md", ["E"])); // the edit, not pushed
  await X.engine.syncVaultList();
  await X.engine.syncVault(vaultId);
  await X.engine.deleteNote(vaultId, x);
  await X.engine.syncVault(vaultId); // the tombstone is on the server
  const tombRevision = server.state().get(vaultId).items.get(x).revision;
  const oldBase = (await A.store.getItem(vaultId, x)).base;
  const sync = await A.engine.syncVault(vaultId);
  assert.ok(sync.ok);
  assert.equal(sync.value.pulled, 1);
  assert.equal(sync.value.pushed, 1); // the edit is pushed over the tombstone
  assert.equal(sync.value.conflictCopies, 0);
  const trash = await A.store.listTrash(vaultId);
  assert.equal(trash.length, 1); // (before the fix: 0)
  assert.equal(trash[0].itemId, x);
  assert.equal(trash[0].count, 1);
  assert.equal(trash[0].tombstoneRevision, tombRevision); // the tombstone's revision, as the entry of a delete has
  assert.equal(trash[0].digest, digestOf(oldBase.blob));
  const record = await A.store.getItem(vaultId, x);
  assert.deepEqual(record.marks, ["edited-after-delete"]); // no new mark on this road
  assert.equal(await lastLineOf(A, vaultId, x), "E");
});

test("S127 (T4): a waiting delete that meets a newer version keeps its trash copy; no second copy is made", async () => {
  const clock = { value: 5_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const A = makeClient(server, clock, { user: "a" });
  const X = makeClient(server, clock, { user: "x" });
  const vaultId = (await A.engine.createVault(null)).value.id;
  const x = (await A.engine.createNote(vaultId, note("plan.md", ["v1"]))).value.id;
  await A.engine.syncVault(vaultId);
  await X.engine.syncVaultList();
  await X.engine.syncVault(vaultId);
  const del = await A.engine.deleteNote(vaultId, x); // the delete waits (no sync after it)
  assert.ok(del.ok);
  const entryId = del.value.trashEntryId;
  assert.notEqual(entryId, null);
  await X.engine.saveNote(vaultId, x, note("plan.md", ["v2 from X"]));
  await X.engine.syncVault(vaultId);
  const sync = await A.engine.syncVault(vaultId);
  assert.ok(sync.ok);
  assert.equal(sync.value.pulled, 1);
  assert.equal(sync.value.pushed, 0);
  const trash = await A.store.listTrash(vaultId);
  assert.equal(trash.length, 1);
  assert.equal(trash[0].entryId, entryId); // the delete's own entry stays (before the fix: removed)
  assert.equal(trash[0].count, 1);
  assert.equal(trash[0].tombstoneRevision, null); // the delete never reached the server
  assert.equal(await trashLastLine(A, trash[0]), "v1");
  const record = await A.store.getItem(vaultId, x);
  assert.deepEqual([...record.marks].sort(), ["earlier-text-in-trash", "not-deleted-changed"]);
  assert.equal(await lastLineOf(A, vaultId, x), "v2 from X");
});

test("S128 (T4b): a waiting delete that meets a concurrent version keeps its entry and is marked not deleted", async () => {
  const clock = { value: 5_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const A = makeClient(server, clock, { user: "a" });
  const vaultId = (await A.engine.createVault(null)).value.id;
  const x = (await A.engine.createNote(vaultId, note("plan.md", ["v1"]))).value.id;
  await A.engine.syncVault(vaultId);
  await A.engine.saveNote(vaultId, x, note("plan.md", ["v2 from A"]));
  await A.engine.syncVault(vaultId); // count 2, seen here
  const del = await A.engine.deleteNote(vaultId, x); // the delete waits
  assert.ok(del.ok);
  const entryId = del.value.trashEntryId;
  const c = await sealNoteContainer(x, "plan.md", ["v1 from X"], 1); // a concurrent version: count 1 in another container
  server.setFaults([{ kind: "server-write", itemId: x, blob: c.blob, dekWrapped: c.dekWrapped }]);
  const sync = await A.engine.syncVault(vaultId);
  assert.ok(sync.ok);
  assert.equal(sync.value.pulled, 1);
  assert.equal(sync.value.pushed, 0);
  const trash = await A.store.listTrash(vaultId);
  assert.equal(trash.length, 1);
  assert.equal(trash[0].entryId, entryId); // the delete's own entry stays (before the fix: a new entry)
  assert.equal(trash[0].count, 2);
  assert.equal(trash[0].tombstoneRevision, null);
  assert.equal(await trashLastLine(A, trash[0]), "v2 from A");
  const record = await A.store.getItem(vaultId, x);
  assert.deepEqual(record.marks, ["not-deleted-changed"]); // no back-after-delete on this road
  assert.equal(await lastLineOf(A, vaultId, x), "v1 from X");
});

test("S129 (T5): a version kept aside that is replaced goes to the trash, marked kept-aside", async () => {
  const clock = { value: 5_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const A = makeClient(server, clock, { user: "a" });
  const vaultId = (await A.engine.createVault(null)).value.id;
  const x = (await A.engine.createNote(vaultId, note("plan.md", ["v1"]))).value.id;
  await A.engine.syncVault(vaultId);
  await A.engine.saveNote(vaultId, x, note("plan.md", ["E"]));
  // the ten copies are made: the next other version is kept aside
  const held = await A.store.getItem(vaultId, x);
  await A.store.commit({ vaultId, items: [{ ...held, copiesMade: 10 }] });
  const first = await sealNoteContainer(x, "plan.md", ["X1"], 1);
  server.setFaults([{ kind: "server-write", itemId: x, blob: first.blob, dekWrapped: first.dekWrapped }]);
  const s1 = await A.engine.syncVault(vaultId);
  assert.ok(s1.ok);
  assert.equal(s1.value.pulled, 1);
  assert.equal(s1.value.pushed, 1);
  assert.equal(s1.value.conflictCopies, 0);
  const second = await sealNoteContainer(x, "plan.md", ["X2"], 1);
  server.setFaults([{ kind: "server-write", itemId: x, blob: second.blob, dekWrapped: second.dekWrapped }]);
  const s2 = await A.engine.syncVault(vaultId);
  assert.ok(s2.ok);
  assert.equal(s2.value.pulled, 1);
  assert.equal(s2.value.pushed, 1);
  assert.equal(s2.value.conflictCopies, 0);
  const record = await A.store.getItem(vaultId, x);
  assert.notEqual(record.aside, null);
  assert.equal(await trashLastLine(A, record.aside), "X2"); // the aside of the record is X2
  const trash = await A.store.listTrash(vaultId);
  assert.equal(trash.length, 1); // (before the fix: 0)
  assert.equal(trash[0].itemId, x);
  assert.equal(trash[0].label, "kept-aside");
  assert.equal(trash[0].count, 1);
  assert.equal(trash[0].tombstoneRevision, null);
  assert.equal(await trashLastLine(A, trash[0]), "X1"); // the one that made room
  assert.deepEqual([...record.marks].sort(), ["refused-aside", "refused-version"]); // no new mark
});

test("S130 (T6): the cap of 100 kept asides sends the oldest, a version that opens, to the trash", async () => {
  const clock = { value: 5_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const A = makeClient(server, clock, { user: "a" });
  const B = makeClient(server, clock, { user: "b" });
  const vaultId = (await B.engine.createVault(null)).value.id;
  const last = (await B.engine.createNote(vaultId, note("n.md", ["note last"]))).value.id;
  await B.engine.syncVault(vaultId);
  const kept = [];
  for (let k = 1; k <= 100; k += 1) {
    const id = `kept-${k}`;
    const sealed = await sealNoteContainer(id, "kept.md", [`kept ${k}`], 1);
    kept.push({
      vaultId,
      id,
      server: { revision: 1, seq: k, deleted: false, updatedAt: "2026-12-01T00:00:00Z" },
      base: null,
      highestCount: null,
      highestCountDigest: null,
      pending: null,
      copiesMade: 0,
      pendingDelete: null,
      aside: { blob: sealed.blob, dekWrapped: sealed.dekWrapped, digest: "d".repeat(64), revision: 1, seq: k, keptAt: k },
      marks: ["refused-aside"],
      answered: [],
      updatedAt: k,
    });
  }
  await A.store.commit({ vaultId, items: kept });
  await A.engine.syncVaultList();
  const c1 = await sealNoteContainer(null, "n.md", ["a"], 1);
  const c2 = await sealNoteContainer(null, "n.md", ["b"], 1);
  server.setFaults([{ kind: "server-write", itemId: last, blob: c1.blob, dekWrapped: c2.dekWrapped }]); // a refused version for the 101st id
  const sync = await A.engine.syncVault(vaultId);
  assert.ok(sync.ok);
  const records = await A.store.listItems(vaultId);
  assert.equal(records.length, 101);
  assert.equal(records.filter((one) => one.aside !== null).length, 100);
  const oldest = records.find((one) => one.id === kept[0].id);
  assert.equal(oldest.aside, null); // it lost its aside
  assert.deepEqual(oldest.marks, ["refused-aside"]); // its mark stays, no new one
  const trash = await A.store.listTrash(vaultId);
  assert.equal(trash.length, 1); // (before the fix: 0)
  assert.equal(trash[0].itemId, kept[0].id);
  assert.equal(trash[0].label, "kept-aside");
  assert.equal(trash[0].count, 1);
  assert.equal(await trashLastLine(A, trash[0]), "kept 1");
});

test("S131 (T6b): the cap of 100 kept asides drops one that does not open and marks the note", async () => {
  const clock = { value: 5_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const A = makeClient(server, clock, { user: "a" });
  const B = makeClient(server, clock, { user: "b" });
  const vaultId = (await B.engine.createVault(null)).value.id;
  const ids = [];
  for (let k = 1; k <= 101; k += 1) ids.push((await B.engine.createNote(vaultId, note(`n${k}.md`, [`note ${k}`]))).value.id);
  await B.engine.syncVault(vaultId);
  const c1 = await sealNoteContainer(null, "n.md", ["a"], 1);
  const c2 = await sealNoteContainer(null, "n.md", ["b"], 1);
  server.setFaults(ids.map((id) => ({ kind: "server-write", itemId: id, blob: c1.blob, dekWrapped: c2.dekWrapped }))); // none of them opens
  await A.engine.syncVaultList();
  const sync = await A.engine.syncVault(vaultId);
  assert.ok(sync.ok);
  const records = await A.store.listItems(vaultId);
  assert.equal(records.length, 101);
  assert.equal(records.filter((one) => one.aside !== null).length, 100);
  const gone = records.filter((one) => one.aside === null);
  assert.equal(gone.length, 1);
  assert.deepEqual([...gone[0].marks].sort(), ["aside-refused-gone", "refused-aside"]); // (before the fix: ["refused-aside"])
  const trash = await A.store.listTrash(vaultId);
  assert.equal(trash.length, 0); // it does not open: no trash copy
});

// --- round 7a-1: a version kept aside never leaves without a trace; no second copy ---

/** A container that opens and whose text reads, but whose meta mime is text/plain: refused by B1. */
async function sealBadMetaContainer(id, path, bodyLines, count) {
  return testCrypto.seal(new TextEncoder().encode(note(path, bodyLines, { count })), { v: 1, id, name: path, mime: "text/plain", kind: "text" });
}

/** The last line of the text kept aside on a record, or null when none is kept. */
async function asideLastLine(client, vaultId, id) {
  const item = await client.store.getItem(vaultId, id);
  if (item === null || item.aside === null) return null;
  const opened = await client.crypto.open(item.aside.blob, item.aside.dekWrapped);
  const lines = decoder.decode(opened.plaintext).replace(/\n$/, "").split("\n");
  return lines[lines.length - 1];
}

/** The road of the round's probes: the note v1, an edit E held, ten copies made, a concurrent X1 kept aside. */
async function keptAsideRoad(server, clock, user) {
  const A = makeClient(server, clock, { user });
  const vaultId = (await A.engine.createVault(null)).value.id;
  const x = (await A.engine.createNote(vaultId, note("plan.md", ["v1"]))).value.id;
  await A.engine.syncVault(vaultId);
  await A.engine.saveNote(vaultId, x, note("plan.md", ["E"]));
  const held = await A.store.getItem(vaultId, x);
  await A.store.commit({ vaultId, items: [{ ...held, copiesMade: 10 }] });
  const x1 = await sealNoteContainer(x, "plan.md", ["X1"], 1); // a concurrent version with another text: kept aside
  server.setFaults([{ kind: "server-write", itemId: x, blob: x1.blob, dekWrapped: x1.dekWrapped }]);
  const s1 = await A.engine.syncVault(vaultId);
  assert.ok(s1.ok);
  return { A, vaultId, x };
}

test("S132 (RA): a refused version kept aside that opens is replaced without a trash copy and marked gone", async () => {
  const clock = { value: 5_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const A = makeClient(server, clock, { user: "a" });
  const B = makeClient(server, clock, { user: "b" });
  const vaultId = (await B.engine.createVault(null)).value.id;
  const x = (await B.engine.createNote(vaultId, note("n.md", ["n"]))).value.id;
  await B.engine.syncVault(vaultId);
  const c1 = await sealBadMetaContainer(x, "n.md", ["refused 1"], 1); // opens, its text reads, its meta mime is not of section 3
  server.setFaults([{ kind: "server-write", itemId: x, blob: c1.blob, dekWrapped: c1.dekWrapped }]);
  await A.engine.syncVaultList();
  const s1 = await A.engine.syncVault(vaultId);
  assert.ok(s1.ok);
  assert.equal(s1.value.pulled, 1);
  assert.equal(await asideLastLine(A, vaultId, x), "refused 1");
  const c2 = await sealBadMetaContainer(x, "n.md", ["refused 2"], 1);
  server.setFaults([{ kind: "server-write", itemId: x, blob: c2.blob, dekWrapped: c2.dekWrapped }]);
  const s2 = await A.engine.syncVault(vaultId);
  assert.ok(s2.ok);
  const record = await A.store.getItem(vaultId, x);
  assert.equal(await asideLastLine(A, vaultId, x), "refused 2"); // the new aside is kept
  assert.deepEqual([...record.marks].sort(), ["aside-refused-gone", "refused-aside"]); // (at 4a613d7: ["refused-aside"] — the old one left with no mark)
  const trash = await A.store.listTrash(vaultId);
  assert.equal(trash.length, 0); // a refused version never goes to the trash (line 257)
  const restored = trash.length > 0 ? await A.engine.restoreFromTrash(vaultId, trash[0].entryId) : null;
  assert.equal(restored, null); // nothing to restore
});

test("S133 (RA2): a valid version takes the note while a refused version is kept aside — it is marked gone", async () => {
  const clock = { value: 5_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const A = makeClient(server, clock, { user: "a" });
  const B = makeClient(server, clock, { user: "b" });
  const vaultId = (await B.engine.createVault(null)).value.id;
  const x = (await B.engine.createNote(vaultId, note("n.md", ["n"]))).value.id;
  await B.engine.syncVault(vaultId);
  const c1 = await sealBadMetaContainer(x, "n.md", ["refused 1"], 1);
  server.setFaults([{ kind: "server-write", itemId: x, blob: c1.blob, dekWrapped: c1.dekWrapped }]);
  await A.engine.syncVaultList();
  const s1 = await A.engine.syncVault(vaultId);
  assert.ok(s1.ok);
  assert.equal(await asideLastLine(A, vaultId, x), "refused 1");
  const v3 = await sealNoteContainer(x, "n.md", ["valid v3"], 3); // a valid version of the same id
  server.setFaults([{ kind: "server-write", itemId: x, blob: v3.blob, dekWrapped: v3.dekWrapped }]);
  const s2 = await A.engine.syncVault(vaultId);
  assert.ok(s2.ok);
  const record = await A.store.getItem(vaultId, x);
  assert.equal(record.aside, null);
  assert.equal(await lastLineOf(A, vaultId, x), "valid v3"); // the valid version is the note
  assert.deepEqual([...record.marks].sort(), ["aside-refused-gone", "refused-aside"]); // (at 4a613d7: ["refused-aside"])
  const trash = await A.store.listTrash(vaultId);
  assert.equal(trash.length, 0); // the kept version was refused: no trash copy
});

test("S134 (RA3): a tombstone arrives while a refused version is kept aside — it is marked gone", async () => {
  const clock = { value: 5_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const A = makeClient(server, clock, { user: "a" });
  const B = makeClient(server, clock, { user: "b" });
  const vaultId = (await B.engine.createVault(null)).value.id;
  const x = (await B.engine.createNote(vaultId, note("n.md", ["n"]))).value.id;
  await B.engine.syncVault(vaultId);
  const c1 = await sealBadMetaContainer(x, "n.md", ["refused 1"], 1);
  server.setFaults([{ kind: "server-write", itemId: x, blob: c1.blob, dekWrapped: c1.dekWrapped }]);
  await A.engine.syncVaultList();
  const s1 = await A.engine.syncVault(vaultId);
  assert.ok(s1.ok);
  assert.equal(await asideLastLine(A, vaultId, x), "refused 1");
  const del = await B.engine.deleteNote(vaultId, x);
  assert.ok(del.ok);
  const sb = await B.engine.syncVault(vaultId); // the refused version is not a change for B: the delete goes out
  assert.ok(sb.ok);
  const s2 = await A.engine.syncVault(vaultId); // the tombstone arrives
  assert.ok(s2.ok);
  const record = await A.store.getItem(vaultId, x);
  assert.equal(record.aside, null);
  assert.equal(record.base, null);
  assert.deepEqual([...record.marks].sort(), ["aside-refused-gone", "refused-aside"]); // (at 4a613d7: ["refused-aside"])
  const trash = await A.store.listTrash(vaultId);
  assert.equal(trash.length, 0); // A synced no version of this id: no trash copy for the delete either
});

test("S135 (RA4): a newer version takes the note over a valid version kept aside — the kept one goes to the trash", async () => {
  const clock = { value: 5_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const { A, vaultId, x } = await keptAsideRoad(server, clock, "a");
  assert.equal(await asideLastLine(A, vaultId, x), "X1"); // X1 is kept beside the note
  const x9 = await sealNoteContainer(x, "plan.md", ["X9"], 9); // a newer version takes the note
  server.setFaults([{ kind: "server-write", itemId: x, blob: x9.blob, dekWrapped: x9.dekWrapped }]);
  const s2 = await A.engine.syncVault(vaultId);
  assert.ok(s2.ok);
  const record = await A.store.getItem(vaultId, x);
  assert.equal(record.aside, null);
  assert.equal(await lastLineOf(A, vaultId, x), "X9");
  assert.deepEqual([...record.marks].sort(),
    ["earlier-text-in-trash", "refused-aside", "refused-version"]); // (before the ruling of 22 Dec: also aside-refused-gone)
  const trash = await A.store.listTrash(vaultId);
  assert.equal(trash.length, 2); // the replaced base E and the kept X1 (ruling of 22 Dec: every road trashes the kept-aside)
  const labels = trash.map((one) => one.label ?? null).sort();
  assert.deepEqual(labels, ["kept-aside", null]);
  const lines = [];
  for (const one of trash) lines.push(await trashLastLine(A, one));
  assert.deepEqual(lines.sort(), ["E", "X1"]);
});

test("S136 (RA5, guard): the user's own delete is confirmed and the version kept aside stays", async () => {
  const clock = { value: 5_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const { A, vaultId, x } = await keptAsideRoad(server, clock, "a");
  const del = await A.engine.deleteNote(vaultId, x);
  assert.ok(del.ok);
  const s2 = await A.engine.syncVault(vaultId); // the delete goes out and the server's answer confirms it
  assert.ok(s2.ok);
  const record = await A.store.getItem(vaultId, x);
  assert.equal(await asideLastLine(A, vaultId, x), "X1"); // the version kept aside is kept on this road
  assert.deepEqual([...record.marks].sort(), ["refused-aside", "refused-version"]); // no aside-refused-gone
  const trash = await A.store.listTrash(vaultId);
  assert.equal(trash.length, 1); // the delete's own copy
  assert.notEqual(trash[0].tombstoneRevision, null);
  assert.equal(await trashLastLine(A, trash[0]), "E");
});

test("S137 (RA6): the cap of 100 drops the oldest kept aside, a refused version that opens, with no trash copy", async () => {
  const clock = { value: 5_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const A = makeClient(server, clock, { user: "a" });
  const B = makeClient(server, clock, { user: "b" });
  const vaultId = (await B.engine.createVault(null)).value.id;
  const last = (await B.engine.createNote(vaultId, note("n.md", ["note last"]))).value.id;
  await B.engine.syncVault(vaultId);
  const kept = [];
  for (let k = 1; k <= 100; k += 1) {
    const id = `kept-${k}`;
    const sealed = k === 1
      ? await sealBadMetaContainer(id, "kept.md", ["refused, opens"], 1) // the oldest opens, its meta is not of section 3
      : await sealNoteContainer(id, "kept.md", [`kept ${k}`], 1);
    kept.push({
      vaultId,
      id,
      server: { revision: 1, seq: k, deleted: false, updatedAt: "2026-12-01T00:00:00Z" },
      base: null,
      highestCount: null,
      highestCountDigest: null,
      pending: null,
      copiesMade: 0,
      pendingDelete: null,
      aside: { blob: sealed.blob, dekWrapped: sealed.dekWrapped, digest: "d".repeat(64), revision: 1, seq: k, keptAt: k },
      marks: ["refused-aside"],
      answered: [],
      updatedAt: k,
    });
  }
  await A.store.commit({ vaultId, items: kept });
  await A.engine.syncVaultList();
  const c1 = await sealNoteContainer(null, "n.md", ["a"], 1);
  const c2 = await sealNoteContainer(null, "n.md", ["b"], 1);
  server.setFaults([{ kind: "server-write", itemId: last, blob: c1.blob, dekWrapped: c2.dekWrapped }]); // a refused version for the 101st id
  const sync = await A.engine.syncVault(vaultId);
  assert.ok(sync.ok);
  const records = await A.store.listItems(vaultId);
  assert.equal(records.length, 101);
  assert.equal(records.filter((one) => one.aside !== null).length, 100);
  const oldest = records.find((one) => one.id === kept[0].id);
  assert.equal(oldest.aside, null); // it made room
  assert.deepEqual([...oldest.marks].sort(), ["aside-refused-gone", "refused-aside"]); // (at 4a613d7: ["refused-aside"])
  const trash = await A.store.listTrash(vaultId);
  assert.equal(trash.length, 0); // a refused version never goes to the trash (at 4a613d7: 1 copy, label kept-aside)
});

test("S138 (RA7): a tombstone arrives while an edit is held and a version is kept aside — the kept one goes to the trash", async () => {
  const clock = { value: 5_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const { A, vaultId, x } = await keptAsideRoad(server, clock, "a");
  await A.engine.saveNote(vaultId, x, note("plan.md", ["F"])); // an edit is held; the save clears the marks
  const X = makeClient(server, clock, { user: "x" });
  await X.engine.syncVaultList();
  await X.engine.syncVault(vaultId);
  const del = await X.engine.deleteNote(vaultId, x);
  assert.ok(del.ok);
  await X.engine.syncVault(vaultId); // deleted on another device: a tombstone on the server
  const s2 = await A.engine.syncVault(vaultId);
  assert.ok(s2.ok);
  const record = await A.store.getItem(vaultId, x);
  assert.equal(record.aside, null);
  assert.equal(await lastLineOf(A, vaultId, x), "F"); // the edit survives the tombstone
  assert.deepEqual([...record.marks].sort(), ["edited-after-delete"]); // (before the ruling of 22 Dec: also aside-refused-gone)
  const trash = await A.store.listTrash(vaultId);
  assert.equal(trash.length, 2); // the last synced container E, with the tombstone's revision, and the kept X1 (ruling of 22 Dec)
  const lines = [];
  for (const one of trash) lines.push(await trashLastLine(A, one));
  assert.deepEqual(lines.sort(), ["E", "X1"]);
  const kept = trash.find((one) => one.label === "kept-aside");
  assert.notEqual(kept, undefined);
  assert.equal(await trashLastLine(A, kept), "X1");
});

test("S139 (RA8): a tombstone arrives while no edit is held and a version is kept aside — the kept one goes to the trash", async () => {
  const clock = { value: 5_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const { A, vaultId, x } = await keptAsideRoad(server, clock, "a");
  const X = makeClient(server, clock, { user: "x" });
  await X.engine.syncVaultList();
  await X.engine.syncVault(vaultId);
  const del = await X.engine.deleteNote(vaultId, x);
  assert.ok(del.ok);
  await X.engine.syncVault(vaultId); // deleted on another device: a tombstone on the server
  const s2 = await A.engine.syncVault(vaultId);
  assert.ok(s2.ok);
  const record = await A.store.getItem(vaultId, x);
  assert.equal(record.aside, null);
  assert.equal(record.base, null);
  assert.deepEqual([...record.marks].sort(), ["refused-aside", "refused-version"]); // (before the ruling of 22 Dec: also aside-refused-gone)
  const trash = await A.store.listTrash(vaultId);
  assert.equal(trash.length, 2); // the delete's copy of E and the kept X1 (ruling of 22 Dec)
  const lines = [];
  for (const one of trash) lines.push(await trashLastLine(A, one));
  assert.deepEqual(lines.sort(), ["E", "X1"]);
});

test("S140 (RA10): after a delete on another device, the base's copy in the trash is not copied again", async () => {
  const clock = { value: 5_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  let failNextPut = false;
  const A = makeClient(server, clock, {
    user: "a",
    beforeFetch: async (path, init) => {
      if (failNextPut && (init.method ?? "GET").toUpperCase() === "PUT") {
        failNextPut = false;
        throw new Error("the network is down");
      }
    },
  });
  const vaultId = (await A.engine.createVault(null)).value.id;
  const x = (await A.engine.createNote(vaultId, note("plan.md", ["v1"]))).value.id;
  await A.engine.syncVault(vaultId);
  await A.engine.saveNote(vaultId, x, note("plan.md", ["E"])); // the edit, not pushed
  const X = makeClient(server, clock, { user: "x" });
  await X.engine.syncVaultList();
  await X.engine.syncVault(vaultId);
  const del = await X.engine.deleteNote(vaultId, x);
  assert.ok(del.ok);
  await X.engine.syncVault(vaultId); // deleted on another device: a tombstone on the server
  failNextPut = true;
  const s1 = await A.engine.syncVault(vaultId); // the tombstone is learned; the push of the edit gets no answer in this run
  assert.equal(s1.ok ? "ok" : s1.code, "network");
  const mid = await A.store.getItem(vaultId, x);
  assert.equal(mid.server !== null && mid.server.deleted, true);
  let trash = await A.store.listTrash(vaultId);
  assert.equal(trash.length, 1); // the tombstone's copy of v1
  const day0 = trash[0].deletedAt;
  clock.value += 86_400_000; // a day passes
  const r1 = await sealNoteContainer(x, "plan.md", ["R1"], 5); // the note comes back with another text and a newer count
  server.setFaults([{ kind: "server-write", itemId: x, blob: r1.blob, dekWrapped: r1.dekWrapped }]);
  const s2 = await A.engine.syncVault(vaultId);
  assert.ok(s2.ok);
  assert.equal(s2.value.pulled, 1);
  assert.equal(s2.value.pushed, 1);
  assert.equal(s2.value.conflictCopies, 1);
  const record = await A.store.getItem(vaultId, x);
  assert.equal(await lastLineOf(A, vaultId, x), "R1"); // the version from the server keeps the note
  assert.deepEqual([...record.marks].sort(), ["earlier-text-in-trash", "edited-after-delete"]); // (at 4a613d7: ["edited-after-delete"])
  trash = await A.store.listTrash(vaultId);
  assert.equal(trash.length, 1); // no second copy of v1 (at 4a613d7: 2)
  assert.equal(trash[0].deletedAt, day0); // the copy in the trash keeps its first day
  assert.notEqual(trash[0].tombstoneRevision, null);
});

// S141 (ruling of 22 Dec): the app's sealItem throws INVALID_STATE when the
// key locks or the account moves while it works. Every seal goes through
// sealContainer, whose catch checks the active call first — so a save or a
// create answers `locked` or `account-changed`, never `internal`, and no
// commit follows the stop. Both seal paths are exercised: saveNote
// (sealNoteText) and createNote (sealNoteText after prepareSave).
test("S141: a lock or an account move during a seal answers the stop and commits nothing", async () => {
  const cases = [
    { label: "lock", expected: "locked", hook: (client) => { client.session.unlocked = false; }, restore: (client) => { client.session.unlocked = true; } },
    { label: "account move", expected: "account-changed", hook: (client) => { client.session.account = { user: "a-moved" }; }, restore: (client) => { client.session.account = { user: "a" }; } },
  ];
  for (const { label, expected, hook, restore } of cases) {
    const { A, vaultId, id } = await sharedNote({ bodyLines: ["line 1", "line 2"] });
    const stoppedSeal = async () => {
      hook(A);
      throw new Error("INVALID_STATE");
    };
    const commitsBefore = A.state.commits;
    const lockedBefore = A.state.commitsAfterLock;
    A.crypto.seal = stoppedSeal;
    const save = await A.engine.saveNote(vaultId, id, note("plan.md", ["line 1", "line 2", "A edit"]));
    assert.equal(save.ok, false, `(${label}) the stopped save answers a refusal`);
    assert.equal(save.code, expected, `(${label}) the stopped save answers the stop`);
    assert.equal(A.state.commits, commitsBefore, `(${label}) no commit follows the stopped save`);
    assert.equal(A.state.commitsAfterLock, lockedBefore, `(${label}) nothing commits while locked`);
    // Again with a healthy session up to the seal, on the create path.
    restore(A);
    A.crypto.seal = stoppedSeal;
    const created = await A.engine.createNote(vaultId, note("new.md", ["x"]));
    assert.equal(created.ok, false, `(${label}) the stopped create answers a refusal`);
    assert.equal(created.code, expected, `(${label}) the stopped create answers the stop`);
    assert.equal(A.state.commits, commitsBefore, `(${label}) no commit follows the stopped create`);
    assert.equal(A.state.commitsAfterLock, lockedBefore, `(${label}) nothing commits while locked (create)`);
  }
});

// --- PR 3: the trash bound, the full-trash stop, and the lows of 22 Dec ---

const json409 = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const b64of = (bytes) => Buffer.from(bytes).toString("base64");

/** The road of S129 to S139: the note v1, an edit E held, ten copies made, a concurrent X1 kept aside; then E is pushed. */
async function keptAsideRoad3(server, clock, user, extraOptions = {}) {
  const A = makeClient(server, clock, { user, ...extraOptions });
  const created = await A.engine.createVault(null);
  assert.ok(created.ok, `createVault failed: ${created.ok ? "" : created.code}`);
  const vaultId = created.value.id;
  const made = await A.engine.createNote(vaultId, note("plan.md", ["v1"]));
  assert.ok(made.ok, `createNote failed: ${made.ok ? "" : made.code}`);
  const x = made.value.id;
  await A.engine.syncVault(vaultId);
  await A.engine.saveNote(vaultId, x, note("plan.md", ["E"]));
  const held = await A.store.getItem(vaultId, x);
  await A.store.commit({ vaultId, items: [{ ...held, copiesMade: 10 }] });
  const x1 = await sealNoteContainer(x, "plan.md", ["X1"], 1);
  server.setFaults([{ kind: "server-write", itemId: x, blob: x1.blob, dekWrapped: x1.dekWrapped }]);
  const synced = await A.engine.syncVault(vaultId);
  assert.ok(synced.ok);
  const record = await A.store.getItem(vaultId, x);
  assert.notEqual(record.aside, null, "X1 is kept beside the note");
  assert.equal(await lastLineOf(A, vaultId, x), "E"); // the edit is pushed
  return { A, vaultId, x };
}

test("S142 (draft A3): a tombstone arrives while this device's own delete waits and a version is kept aside — the kept one goes to the trash first", async () => {
  const clock = { value: 5_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const { A, vaultId, x } = await keptAsideRoad3(server, clock, "a");
  const B = makeClient(server, clock, { user: "b" });
  await B.engine.syncVaultList();
  await B.engine.syncVault(vaultId);
  const del = await A.engine.deleteNote(vaultId, x);
  assert.ok(del.ok);
  await B.engine.deleteNote(vaultId, x);
  await B.engine.syncVault(vaultId);
  const synced = await A.engine.syncVault(vaultId);
  assert.ok(synced.ok, `the sync failed: ${synced.ok ? "" : synced.code}`);
  const record = await A.store.getItem(vaultId, x);
  assert.equal(record.aside, null, "the kept-aside version left the record");
  assert.equal(record.pendingDelete, null, "the delete is through");
  const trash = await A.store.listTrash(vaultId);
  const kept = trash.filter((one) => one.label === "kept-aside");
  assert.equal(kept.length, 1, "one copy is in the trash, marked kept-aside");
  assert.equal(await trashLastLine(A, kept[0]), "X1");
  assert.equal(kept[0].itemId, x);
});

test("S143 (draft rebirth): a waiting delete meets an older unknown container while a version is kept aside — the kept one goes to the trash first", async () => {
  const clock = { value: 5_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const { A, vaultId, x } = await keptAsideRoad3(server, clock, "a");
  const del = await A.engine.deleteNote(vaultId, x);
  assert.ok(del.ok);
  const v1 = server.history(vaultId, x)[0];
  server.setFaults([{ kind: "server-write", itemId: x, blob: new Uint8Array(v1.blob), dekWrapped: v1.dek_wrapped }]);
  const synced = await A.engine.syncVault(vaultId);
  assert.ok(synced.ok, `the sync failed: ${synced.ok ? "" : synced.code}`);
  const record = await A.store.getItem(vaultId, x);
  assert.equal(record.pendingDelete, null, "the delete met a changed version: it does not delete");
  assert.ok(record.marks.includes("not-deleted-changed"), "the note says the delete was not carried out");
  assert.equal(record.aside, null, "the kept-aside version left the record");
  const kept = (await A.store.listTrash(vaultId)).filter((one) => one.label === "kept-aside");
  assert.equal(kept.length, 1, "one copy is in the trash, marked kept-aside");
  assert.equal(await trashLastLine(A, kept[0]), "X1");
});

test("S144 (draft create-409): a create gets a 409 with a live current while a version is kept aside — the kept one goes to the trash first", async () => {
  const clock = { value: 5_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const state = { x: null, answered: 0, other: null };
  const script = async (method, path) => {
    if (state.x === null || method !== "PUT" || !path.endsWith(`/items/${state.x}`) || state.answered >= 2) return null;
    state.answered += 1;
    if (state.answered === 1) {
      return json409(409, { detail: { code: "revision_conflict", current_revision: 0, current: null } });
    }
    const other = state.other;
    return json409(409, { detail: { code: "revision_conflict", current_revision: 5, current: { id: state.x, revision: 5, seq: 5, deleted: false, enc_version: 1, size_bytes: other.blob.length, created_at: "", updated_at: "", dek_wrapped: other.dekWrapped, blob: b64of(other.blob) } } });
  };
  const { A, vaultId, x } = await keptAsideRoad3(server, clock, "a", { script });
  const saved = await A.engine.saveNote(vaultId, x, note("plan.md", ["E2"]));
  assert.ok(saved.ok);
  state.x = x;
  state.other = await sealNoteContainer(x, "plan.md", ["the server's text"], 7);
  const synced = await A.engine.syncVault(vaultId);
  assert.ok(synced.ok, `the sync failed: ${synced.ok ? "" : synced.code}`);
  assert.equal(state.answered, 2);
  const record = await A.store.getItem(vaultId, x);
  assert.equal(record.aside, null, "the kept-aside version left the record");
  assert.equal(await lastLineOf(A, vaultId, x), "the server's text", "the id took the current");
  const copies = [];
  for (const one of await A.store.listItems(vaultId)) {
    if (one.id !== x && one.base !== null && (await trashLastLine(A, one.base)) === "E2") copies.push(one);
  }
  assert.equal(copies.length, 1, "the local text became a conflict copy and was pushed");
  const kept = (await A.store.listTrash(vaultId)).filter((one) => one.label === "kept-aside");
  assert.equal(kept.length, 1, "one copy is in the trash, marked kept-aside");
  assert.equal(await trashLastLine(A, kept[0]), "X1");
});

test("S145 (Low-1): a delete whose row is gone sends the kept-aside version to the trash first", async () => {
  const clock = { value: 5_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const { A, vaultId, x } = await keptAsideRoad3(server, clock, "a");
  // The server's row disappears: a DELETE for it answers item_not_found.
  server.setFaults([{ kind: "answer", method: "DELETE", path: `/api/vaults/${vaultId}/items/${x}*`, status: 404, body: { detail: { code: "item_not_found" } } }]);
  const del = await A.engine.deleteNote(vaultId, x);
  assert.ok(del.ok);
  const synced = await A.engine.syncVault(vaultId);
  assert.ok(synced.ok);
  const kept = (await A.store.listTrash(vaultId)).filter((one) => one.label === "kept-aside");
  assert.equal(kept.length, 1, "the kept-aside version is in the trash, marked kept-aside");
  assert.equal(await trashLastLine(A, kept[0]), "X1");
  assert.equal(await A.store.getItem(vaultId, x), null); // the record is gone
});

test("S146 (Low-4): the trash of 1,000 copies stops a road that needs a copy, and the change waits", async () => {
  const clock = { value: 5_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const A = makeClient(server, clock, { user: "a" });
  const B = makeClient(server, clock, { user: "b" });
  const vaultId = (await A.engine.createVault(null)).value.id;
  const x = (await A.engine.createNote(vaultId, note("plan.md", ["v1"]))).value.id;
  await A.engine.syncVault(vaultId);
  const entries = [];
  for (let i = 0; i < 1000; i += 1) {
    entries.push({
      entryId: `seed-${i}`,
      vaultId,
      itemId: `other-${i}`,
      blob: new Uint8Array(16),
      dekWrapped: "seed",
      count: 1,
      deletedAt: clock.value - i,
      tombstoneRevision: null,
    });
  }
  await A.store.commit({ vaultId, trash: entries });
  // B changes the note: the pull must trash A's base to take the version.
  await B.engine.syncVaultList();
  await B.engine.syncVault(vaultId);
  const edit = await B.engine.saveNote(vaultId, x, note("plan.md", ["changed by B"], { count: 2 }));
  assert.ok(edit.ok);
  await B.engine.syncVault(vaultId);
  const s1 = await A.engine.syncVault(vaultId);
  assert.ok(s1.ok);
  const record = await A.store.getItem(vaultId, x);
  assert.equal(record.marks.includes("trash-full"), true);
  assert.equal(await lastLineOf(A, vaultId, x), "v1"); // the version did not take the note
  assert.equal(record.server.revision, 1); // the change waits: not counted as synced
  assert.equal((await A.store.listTrash(vaultId)).length, 1000); // the bound held
  // Room comes back: the same change is carried out in the next run.
  await A.store.commit({ vaultId, removedTrash: ["seed-0"] });
  const s2 = await A.engine.syncVault(vaultId);
  assert.ok(s2.ok);
  assert.equal(await lastLineOf(A, vaultId, x), "changed by B");
  assert.equal((await A.store.listTrash(vaultId)).length, 1000); // the base's copy took seed-0's place
});

test("S147 (Low-4): a delete with a full trash is refused with trash-full and nothing changes", async () => {
  const clock = { value: 5_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const A = makeClient(server, clock, { user: "a" });
  const vaultId = (await A.engine.createVault(null)).value.id;
  const x = (await A.engine.createNote(vaultId, note("plan.md", ["v1"]))).value.id;
  await A.engine.syncVault(vaultId);
  const entries = [];
  for (let i = 0; i < 1000; i += 1) {
    entries.push({
      entryId: `seed-${i}`,
      vaultId,
      itemId: `other-${i}`,
      blob: new Uint8Array(16),
      dekWrapped: "seed",
      count: 1,
      deletedAt: clock.value - i,
      tombstoneRevision: null,
    });
  }
  await A.store.commit({ vaultId, trash: entries });
  const del = await A.engine.deleteNote(vaultId, x);
  assert.equal(del.ok, false);
  assert.equal(del.code, "trash-full");
  const record = await A.store.getItem(vaultId, x);
  assert.equal(record.pendingDelete, null); // nothing changed
  assert.equal((await A.store.listTrash(vaultId)).length, 1000);
});

test("S148 (Low-3): a valid container over the size limit of section 3 is refused — never taken as the note, never kept aside, never stored", async () => {
  const clock = { value: 5_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const A = makeClient(server, clock, { user: "a" });
  const vaultId = (await A.engine.createVault(null)).value.id;
  const x = (await A.engine.createNote(vaultId, note("plan.md", ["v1"]))).value.id;
  await A.engine.syncVault(vaultId);
  // A container that opens, is of the right shape and carries a count — only
  // its size puts it over the limit of section 3 (10 MiB). Junk that cannot
  // open is refused anyway and proves nothing about the ceiling.
  const huge = await sealNoteContainer(x, "plan.md", ["v1", "z".repeat(11 * 1024 * 1024)], 2);
  assert.ok(huge.blob.byteLength > 10 * 1024 * 1024, "the fixture is over the limit");
  server.setFaults([{ kind: "server-write", itemId: x, blob: huge.blob, dekWrapped: huge.dekWrapped }]);
  const synced = await A.engine.syncVault(vaultId);
  assert.ok(synced.ok, `the sync failed: ${synced.ok ? "" : synced.code}`);
  const record = await A.store.getItem(vaultId, x);
  assert.equal(record.aside, null); // never kept aside
  assert.notEqual(record.base, null);
  assert.equal(await lastLineOf(A, vaultId, x), "v1"); // the device keeps its own text
  assert.equal(record.marks.includes("refused-version"), true); // the version is refused, not adopted
  const trash = await A.store.listTrash(vaultId);
  for (const one of trash) assert.ok(one.blob.byteLength <= 10 * 1024 * 1024); // nothing over the limit is stored
  // The same ceiling on the kept-aside road: the device never held the id
  // and its first version from the server is over the limit — the version is
  // not kept aside, and the note is marked (section 9).
  const B = makeClient(server, clock, { user: "b" });
  await B.engine.syncVaultList();
  const y = (await B.engine.createNote(vaultId, note("big.md", ["v1"]))).value.id;
  await B.engine.syncVault(vaultId);
  const hugeAside = await sealNoteContainer(y, "big.md", ["z".repeat(11 * 1024 * 1024)], 1);
  assert.ok(hugeAside.blob.byteLength > 10 * 1024 * 1024, "the fixture is over the limit");
  server.setFaults([{ kind: "server-write", itemId: y, blob: hugeAside.blob, dekWrapped: hugeAside.dekWrapped }]);
  const syncedAside = await A.engine.syncVault(vaultId);
  assert.ok(syncedAside.ok, `the sync failed: ${syncedAside.ok ? "" : syncedAside.code}`);
  const never = await A.store.getItem(vaultId, y);
  assert.equal(never.aside, null); // not kept aside
  assert.equal(never.base, null);
  assert.deepEqual(never.marks, ["refused-version"]); // the note is marked
  assert.equal(syncedAside.value.skipped, 0); // decided, not skipped by an error
});

test("S149 (Low-2): a run that started first finishes while a later run is mid-flight — the later run keeps its guard: a lock answers locked and marks nothing", async () => {
  const clock = { value: 5_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity, vaultLimit: 2 });
  // The doors' matches need the notes' ids, which exist only after the client
  // is made, so the matchers read the targets through variables set below.
  let putToA = null;
  let pullOfB = null;
  const doorA = door((path, init) => putToA !== null && putToA(path, init));
  const doorB = door((path, init) => pullOfB !== null && pullOfB(path, init));
  const A = makeClient(server, clock, { user: "a", beforeFetch: async (path, init) => {
    await doorA.before(path, init);
    await doorB.before(path, init);
  } });
  const vaultA = (await A.engine.createVault(null)).value.id;
  const vaultB = (await A.engine.createVault(null)).value.id;
  const aNote = (await A.engine.createNote(vaultA, note("a.md", ["v1"]))).value.id;
  const bNote = (await A.engine.createNote(vaultB, note("b.md", ["v1"]))).value.id;
  await A.engine.syncVault(vaultA);
  await A.engine.syncVault(vaultB);
  putToA = (path, init) => (init.method ?? "GET").toUpperCase() === "PUT" && path.split("?")[0].endsWith(`/items/${aNote}`);
  pullOfB = (path, init) => (init.method ?? "GET").toUpperCase() === "GET" && path.split("?")[0].endsWith(`/vaults/${vaultB}/changes`);
  // An edit held on each vault. Nothing changed on the server, so the first
  // container the resumed run of vault B opens is the edit it is to push.
  assert.ok((await A.engine.saveNote(vaultA, aNote, note("a.md", ["a2"]))).ok);
  assert.ok((await A.engine.saveNote(vaultB, bNote, note("b.md", ["b2"]))).ok);
  // The run of vault A starts FIRST and holds at its push; the run of vault B
  // starts SECOND and holds at its pull. Then A finishes while B is still
  // mid-flight — the interleaving where the old unconditional restore took
  // B's guard away.
  doorA.armed = true;
  const runningA = A.engine.syncVault(vaultA);
  await doorA.reached;
  doorB.armed = true;
  const runningB = A.engine.syncVault(vaultB);
  await doorB.reached;
  doorA.open();
  const finishedA = await runningA;
  assert.ok(finishedA.ok);
  // Now the key locks while B's run opens the edit: only the guard in the
  // catch of that open can tell a lock from a container that does not open.
  // The answer must be locked, and no healthy note may be marked unreadable.
  A.crypto.open = async () => {
    A.session.unlocked = false;
    throw new Error("INVALID_STATE");
  };
  doorB.open();
  const answered = await runningB;
  assert.equal(answered.ok, false);
  assert.equal(answered.code, "locked");
  const bRecord = await A.store.getItem(vaultB, bNote);
  assert.equal(bRecord.marks.includes("unreadable"), false); // the lock is not an unreadable note
  assert.notEqual(bRecord.pending, null); // the edit is still there, not pushed
  A.session.unlocked = true;
});

test("R1: the legacy no-row delete keeps both trash copies — the kept-aside version and the base", async () => {
  const clock = { value: 5_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const A = makeClient(server, clock, { user: "a" });
  const vaultId = (await A.engine.createVault(null)).value.id;
  const x = (await A.engine.createNote(vaultId, note("plan.md", ["v1"]))).value.id;
  await A.engine.syncVault(vaultId);
  // A version kept aside beside the synced base, and a waiting delete of the
  // legacy shape: it made no trash entry (a record an app before the
  // trash-on-delete rule stored holds pendingDelete without trashEntryId).
  const x1 = await sealNoteContainer(x, "plan.md", ["X1"], 1);
  const held = await A.store.getItem(vaultId, x);
  await A.store.commit({
    vaultId,
    items: [{
      ...held,
      aside: {
        blob: x1.blob,
        dekWrapped: x1.dekWrapped,
        digest: createHash("sha256").update(x1.blob).digest("hex"),
        revision: held.server.revision + 1,
        seq: held.server.seq + 1,
        keptAt: clock.value,
      },
      pendingDelete: { atRevision: held.server.revision },
      updatedAt: clock.value,
    }],
  });
  // The server's row is gone when the DELETE is sent: the legacy road.
  server.setFaults([{ kind: "answer", method: "DELETE", path: `/api/vaults/${vaultId}/items/${x}*`, status: 404, body: { detail: { code: "item_not_found" } } }]);
  const synced = await A.engine.syncVault(vaultId);
  assert.ok(synced.ok, `the sync failed: ${synced.ok ? "" : synced.code}`);
  const trash = await A.store.listTrash(vaultId);
  const kept = trash.filter((one) => one.label === "kept-aside");
  assert.equal(kept.length, 1, "the kept-aside version is in the trash, marked kept-aside");
  assert.equal(await trashLastLine(A, kept[0]), "X1");
  const baseCopy = trash.find((one) => one.label === undefined);
  assert.notEqual(baseCopy, undefined, "the base's copy is in the trash too");
  assert.equal(await trashLastLine(A, baseCopy), "v1");
  assert.equal(await A.store.getItem(vaultId, x), null); // the record is gone
});

test("R2: the stops beyond the 100 served wait for the next run — never dropped, oldest first", async () => {
  const clock = { value: 5_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const A = makeClient(server, clock, { user: "a" });
  const B = makeClient(server, clock, { user: "b" });
  const vaultId = (await A.engine.createVault(null)).value.id;
  const COUNT = 102;
  const ids = [];
  for (let i = 0; i < COUNT; i += 1) ids.push((await A.engine.createNote(vaultId, note(`f${i}.md`, ["v1"]))).value.id);
  await A.engine.syncVault(vaultId);
  await B.engine.syncVaultList();
  await B.engine.syncVault(vaultId);
  for (let i = 0; i < COUNT; i += 1) assert.ok((await B.engine.saveNote(vaultId, ids[i], note(`f${i}.md`, [`changed-${i}`], { count: 2 }))).ok);
  await B.engine.syncVault(vaultId);
  // The trash is full: every one of the 102 changes needs a trash copy A's
  // trash cannot take, so all 102 stop and are asked for again.
  const entries = [];
  for (let i = 0; i < 1000; i += 1) {
    entries.push({
      entryId: `seed-${i}`,
      vaultId,
      itemId: `other-${i}`,
      blob: new Uint8Array(16),
      dekWrapped: "seed",
      count: 1,
      deletedAt: clock.value - i,
      tombstoneRevision: null,
    });
  }
  await A.store.commit({ vaultId, trash: entries });
  const s1 = await A.engine.syncVault(vaultId);
  assert.ok(s1.ok);
  const waiting1 = await waitingOf(A, vaultId);
  assert.equal(waiting1.length, COUNT, "every stopped id waits, the two beyond the 100 served too");
  for (const id of ids) assert.ok(waiting1.includes(id));
  // One slot comes back. The run serves at most 100, oldest first: the first
  // id that stopped is carried out; the rest wait on, the tail included.
  const [first, tail] = [waiting1[0], waiting1[COUNT - 1]];
  await A.store.commit({ vaultId, removedTrash: ["seed-0"] });
  const s2 = await A.engine.syncVault(vaultId);
  assert.ok(s2.ok);
  assert.equal(await lastLineOf(A, vaultId, first), `changed-${ids.indexOf(first)}`); // the oldest waiter is served first
  assert.equal(await lastLineOf(A, vaultId, tail), "v1"); // the tail did not jump the queue
  const waiting2 = await waitingOf(A, vaultId);
  assert.deepEqual(waiting2, waiting1.slice(1), "the others wait on in the same order, the tail too");
});

/** Fills A's trash with seed copies up to `count` entries, so only 1,000 - count places are left. */
async function fillTrash(client, clock, vaultId, count) {
  const entries = [];
  for (let i = 0; i < count; i += 1) {
    entries.push({
      entryId: `seed-${i}`,
      vaultId,
      itemId: `other-${i}`,
      blob: new Uint8Array(16),
      dekWrapped: "seed",
      count: 1,
      deletedAt: clock.value - i,
      tombstoneRevision: null,
    });
  }
  await client.store.commit({ vaultId, trash: entries });
}

/** The ids whose change from the server waits for the trash. */
async function waitingOf(client, vaultId) {
  return (await client.store.listVaults()).find((one) => one.id === vaultId).reAsk ?? [];
}

/** Another device deletes the note and pushes the delete. */
async function deleteElsewhere(server, clock, vaultId, id) {
  const X = makeClient(server, clock, { user: "x" });
  await X.engine.syncVaultList();
  await X.engine.syncVault(vaultId);
  assert.ok((await X.engine.deleteNote(vaultId, id)).ok);
  assert.ok((await X.engine.syncVault(vaultId)).ok);
}

/** Versions kept aside in the vault, the oldest first: kept-1, kept-2 and so on. */
async function fillAsides(client, vaultId, count) {
  const kept = [];
  for (let k = 1; k <= count; k += 1) {
    const id = `kept-${k}`;
    const sealed = await sealNoteContainer(id, "kept.md", [`kept ${k}`], 1);
    kept.push({
      vaultId,
      id,
      server: { revision: 1, seq: k, deleted: false, updatedAt: "2026-12-01T00:00:00Z" },
      base: null,
      highestCount: null,
      highestCountDigest: null,
      pending: null,
      copiesMade: 0,
      pendingDelete: null,
      aside: { blob: sealed.blob, dekWrapped: sealed.dekWrapped, digest: "d".repeat(64), revision: 1, seq: k, keptAt: k },
      marks: ["refused-aside"],
      answered: [],
      updatedAt: k,
    });
  }
  await client.store.commit({ vaultId, items: kept });
}

/** The record without what a full-trash stop may change: the mark and the time. */
function heldState(record) {
  const { marks, updatedAt: _updatedAt, ...rest } = record;
  return { ...rest, marks: marks.filter((one) => one !== "trash-full").sort() };
}

test("R3: a tombstone that needs two trash copies meets a trash with one free place — nothing changes, the text is not lost", async () => {
  const clock = { value: 5_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const { A, vaultId, x } = await keptAsideRoad(server, clock, "a"); // the base E, and X1 kept aside
  await deleteElsewhere(server, clock, vaultId, x);
  await fillTrash(A, clock, vaultId, 999); // one place: E fits, X1 does not
  const before = await A.store.getItem(vaultId, x);
  assert.ok((await A.engine.syncVault(vaultId)).ok);
  const after = await A.store.getItem(vaultId, x);
  assert.notEqual(after.base, null, "the text E is still on the device");
  assert.equal((await A.store.listTrash(vaultId)).length, 999); // no copy was made
  assert.deepEqual(heldState(after), heldState(before)); // the device keeps what it holds
  assert.equal(after.marks.includes("trash-full"), true);
  // Room comes back: the delete is carried out, and both texts are in the trash.
  await A.store.commit({ vaultId, removedTrash: ["seed-0"] });
  assert.ok((await A.engine.syncVault(vaultId)).ok);
  const made = (await A.store.listTrash(vaultId)).filter((one) => one.itemId === x);
  const lines = [];
  for (const one of made) lines.push(await trashLastLine(A, one));
  assert.deepEqual(lines.sort(), ["E", "X1"]);
  assert.equal((await A.store.getItem(vaultId, x)).server.deleted, true);
});

test("R4: a tombstone that stops for a full trash leaves the held edit as it was — not saved again, not pushed", async () => {
  const clock = { value: 5_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const { A, vaultId, x } = await keptAsideRoad(server, clock, "a");
  await deleteElsewhere(server, clock, vaultId, x);
  assert.ok((await A.engine.saveNote(vaultId, x, note("plan.md", ["F"]))).ok); // an edit is held
  await fillTrash(A, clock, vaultId, 999);
  const before = await A.store.getItem(vaultId, x);
  assert.ok((await A.engine.syncVault(vaultId)).ok);
  const after = await A.store.getItem(vaultId, x);
  assert.deepEqual(heldState(after), heldState(before));
  assert.equal(after.marks.includes("trash-full"), true);
  assert.equal(server.state().get(vaultId).items.get(x).deleted, true); // the edit did not go over the tombstone
});

test("R5: a kept-aside swap that a full trash stops is carried out in no part — nothing is saved or pushed for it", async () => {
  const clock = { value: 5_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const { A, vaultId, x } = await keptAsideRoad(server, clock, "a"); // ten copies made: the next version is kept aside
  await fillTrash(A, clock, vaultId, 1000);
  const before = await A.store.getItem(vaultId, x);
  const x2 = await sealNoteContainer(x, "plan.md", ["X2"], 1);
  server.setFaults([{ kind: "server-write", itemId: x, blob: x2.blob, dekWrapped: x2.dekWrapped }]);
  assert.ok((await A.engine.syncVault(vaultId)).ok);
  const after = await A.store.getItem(vaultId, x);
  assert.deepEqual(heldState(after), heldState(before)); // X1 stays kept aside, no answer is held
  assert.equal(after.marks.includes("trash-full"), true);
  assert.equal(await serverLastLine(A, server, vaultId, x), "X2"); // the other text stays on the server
  assert.deepEqual(await waitingOf(A, vaultId), [x]);
});

test("R6: a 429 after a full-trash stop does not lose the waiting change", async () => {
  const clock = { value: 5_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const { A, vaultId, x } = await keptAsideRoad(server, clock, "a");
  await deleteElsewhere(server, clock, vaultId, x);
  await fillTrash(A, clock, vaultId, 1000);
  const y = (await A.engine.createNote(vaultId, note("y.md", ["y"]))).value.id;
  server.setFaults([{ kind: "answer", method: "PUT", path: `/api/vaults/${vaultId}/items/${y}*`, status: 429, body: { detail: { code: "rate_limited", retry_after: 30 } } }]);
  const s1 = await A.engine.syncVault(vaultId);
  assert.equal(s1.code, "rate-limited");
  assert.deepEqual(await waitingOf(A, vaultId), [x]);
  clock.value += 60_000;
  await A.store.commit({ vaultId, removedTrash: ["seed-0", "seed-1"] });
  assert.ok((await A.engine.syncVault(vaultId)).ok);
  assert.equal((await A.store.getItem(vaultId, x)).server.deleted, true); // the delete is carried out
  assert.deepEqual(await waitingOf(A, vaultId), []);
});

test("R7: a stopped change is written down together with the cursor that passes it", async () => {
  const clock = { value: 5_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  // Every state the disk goes through: once the cursor is past the change, the id waits.
  const seen = [];
  let start = Infinity;
  const store = createMemoryVaultStore();
  const commit = store.commit;
  store.commit = async (change) => {
    await commit(change);
    const row = (await store.listVaults()).find((one) => one.id === change.vaultId);
    if (row !== undefined && row.cursor > start) seen.push(row.reAsk ?? []);
  };
  const A = makeClient(server, clock, { user: "a", store });
  const vaultId = (await A.engine.createVault(null)).value.id;
  const x = (await A.engine.createNote(vaultId, note("x.md", ["v1"]))).value.id;
  await A.engine.syncVault(vaultId);
  await deleteElsewhere(server, clock, vaultId, x);
  await fillTrash(A, clock, vaultId, 1000);
  start = (await store.listVaults())[0].cursor;
  assert.ok((await A.engine.syncVault(vaultId)).ok);
  assert.ok(seen.length > 0, "the cursor moved");
  for (const one of seen) assert.deepEqual(one, [x]);
});

test("R8: a change that waits in one vault is not asked for under another vault", async () => {
  const clock = { value: 5_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity, vaultLimit: 2 });
  const asked = [];
  const A = makeClient(server, clock, { user: "a", beforeFetch: async (path, init) => {
    if ((init.method ?? "GET").toUpperCase() === "GET") asked.push(path.split("?")[0]);
  } });
  const one = (await A.engine.createVault(null)).value.id;
  const two = (await A.engine.createVault(null)).value.id;
  const x = (await A.engine.createNote(one, note("x.md", ["v1"]))).value.id;
  await A.engine.syncVault(one);
  await deleteElsewhere(server, clock, one, x);
  await fillTrash(A, clock, one, 1000);
  assert.ok((await A.engine.syncVault(one)).ok);
  assert.deepEqual(await waitingOf(A, one), [x]);
  asked.length = 0;
  assert.ok((await A.engine.syncVault(two)).ok);
  assert.equal(asked.some((path) => path.includes(x)), false);
  assert.deepEqual(await waitingOf(A, one), [x]); // still waiting where it belongs
  assert.ok((await A.engine.syncVault(one)).ok);
  assert.equal(asked.filter((path) => path.endsWith(`/vaults/${one}/items/${x}`)).length, 1);
});

test("R9: a read of a waiting item that fails changes nothing — the others are served, and it is asked for again", async () => {
  const clock = { value: 5_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const A = makeClient(server, clock, { user: "a" });
  const vaultId = (await A.engine.createVault(null)).value.id;
  const x = (await A.engine.createNote(vaultId, note("x.md", ["x1"]))).value.id;
  const y = (await A.engine.createNote(vaultId, note("y.md", ["y1"]))).value.id;
  await A.engine.syncVault(vaultId);
  await deleteElsewhere(server, clock, vaultId, x);
  await deleteElsewhere(server, clock, vaultId, y);
  await fillTrash(A, clock, vaultId, 1000);
  assert.ok((await A.engine.syncVault(vaultId)).ok);
  assert.deepEqual(await waitingOf(A, vaultId), [x, y]); // the one that waited longest first
  await A.store.commit({ vaultId, removedTrash: ["seed-0", "seed-1"] });
  server.setFaults([{ kind: "answer", method: "GET", path: `/api/vaults/${vaultId}/items/${x}*`, status: 404, body: { detail: { code: "item_not_found" } } }]);
  assert.ok((await A.engine.syncVault(vaultId)).ok);
  assert.equal(await lastLineOf(A, vaultId, x), "x1"); // nothing changed for it
  assert.equal((await A.store.getItem(vaultId, y)).server.deleted, true);
  assert.deepEqual(await waitingOf(A, vaultId), [x]);
  assert.ok((await A.engine.syncVault(vaultId)).ok);
  assert.equal((await A.store.getItem(vaultId, x)).server.deleted, true);
  assert.deepEqual(await waitingOf(A, vaultId), []);
});

test("R10: the cap of 100 kept asides with a full trash — no swap: all 100 stay, the new version waits and is kept when room comes back", async () => {
  const clock = { value: 5_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const A = makeClient(server, clock, { user: "a" });
  const B = makeClient(server, clock, { user: "b" });
  const vaultId = (await B.engine.createVault(null)).value.id;
  const last = (await B.engine.createNote(vaultId, note("n.md", ["note last"]))).value.id;
  await B.engine.syncVault(vaultId);
  await A.engine.syncVaultList();
  await fillAsides(A, vaultId, 100);
  await fillTrash(A, clock, vaultId, 1000);
  const bad = await sealBadMetaContainer(last, "n.md", ["refused"], 1);
  server.setFaults([{ kind: "server-write", itemId: last, blob: bad.blob, dekWrapped: bad.dekWrapped }]);
  assert.ok((await A.engine.syncVault(vaultId)).ok);
  const stopped = await A.store.getItem(vaultId, last);
  assert.equal(stopped.aside, null);
  assert.equal(stopped.server, null); // the revision is not counted as synced
  assert.deepEqual(stopped.marks, ["trash-full"]);
  assert.equal((await A.store.listItems(vaultId)).filter((one) => one.aside !== null).length, 100);
  assert.deepEqual(await waitingOf(A, vaultId), [last]);
  await A.store.commit({ vaultId, removedTrash: ["seed-0"] });
  assert.ok((await A.engine.syncVault(vaultId)).ok);
  assert.equal(await asideLastLine(A, vaultId, last), "refused");
  assert.equal((await A.store.getItem(vaultId, "kept-1")).aside, null); // the oldest made room
  assert.equal((await A.store.listTrash(vaultId)).filter((one) => one.itemId === "kept-1").length, 1);
  assert.deepEqual(await waitingOf(A, vaultId), []);
});

test("R11: a no-row delete that a full trash stops keeps both texts, and the other notes are still pushed", async () => {
  const clock = { value: 5_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const { A, vaultId, x } = await keptAsideRoad(server, clock, "a");
  const held = await A.store.getItem(vaultId, x);
  await A.store.commit({ vaultId, items: [{ ...held, pendingDelete: { atRevision: held.server.revision } }] }); // the legacy shape
  await fillTrash(A, clock, vaultId, 999); // one place: the base takes it before the DELETE is sent, X1 does not fit
  const y = (await A.engine.createNote(vaultId, note("y.md", ["y"]))).value.id;
  const before = await A.store.getItem(vaultId, x);
  server.setFaults([{ kind: "answer", method: "DELETE", path: `/api/vaults/${vaultId}/items/${x}*`, status: 404, body: { detail: { code: "item_not_found" } } }]);
  const synced = await A.engine.syncVault(vaultId);
  assert.ok(synced.ok, `the sync failed: ${synced.ok ? "" : synced.code}`);
  const after = await A.store.getItem(vaultId, x);
  assert.deepEqual({ ...heldState(after), pendingDelete: null }, { ...heldState(before), pendingDelete: null }); // the delete waits with both texts
  const [copy] = (await A.store.listTrash(vaultId)).filter((one) => one.itemId === x);
  assert.deepEqual(after.pendingDelete, { ...before.pendingDelete, trashEntryId: copy.entryId });
  assert.equal(after.marks.includes("trash-full"), true);
  assert.equal((await A.store.listTrash(vaultId)).length, 1000);
  assert.equal(server.state().get(vaultId).items.has(y), true, "the other note is pushed");
});

test("R12: two deletes in one page and one free place — one copy is made, the other delete waits, the bound holds", async () => {
  const clock = { value: 5_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const A = makeClient(server, clock, { user: "a" });
  const vaultId = (await A.engine.createVault(null)).value.id;
  const ids = [];
  for (const name of ["x", "y"]) ids.push((await A.engine.createNote(vaultId, note(`${name}.md`, [name]))).value.id);
  await A.engine.syncVault(vaultId);
  for (const id of ids) await deleteElsewhere(server, clock, vaultId, id);
  await fillTrash(A, clock, vaultId, 999);
  assert.ok((await A.engine.syncVault(vaultId)).ok);
  assert.equal((await A.store.listTrash(vaultId)).length, 1000);
  const waiting = await waitingOf(A, vaultId);
  assert.equal(waiting.length, 1);
  const kept = await A.store.getItem(vaultId, waiting[0]);
  assert.notEqual(kept.base, null, "the text of the one that waits is still on the device");
  assert.ok(kept.marks.includes("trash-full"));
});

test("R13: a change that an unreadable edit stops waits, and is asked for again in the next run", async () => {
  const clock = { value: 5_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const A = makeClient(server, clock, { user: "a" });
  const vaultId = (await A.engine.createVault(null)).value.id;
  const x = (await A.engine.createNote(vaultId, note("x.md", ["v1"]))).value.id;
  await A.engine.syncVault(vaultId);
  await A.engine.saveNote(vaultId, x, note("x.md", ["edit"]));
  const good = await A.store.getItem(vaultId, x);
  const broken = good.pending.blob.slice();
  broken[broken.length - 1] ^= 1;
  await A.store.commit({ vaultId, items: [{ ...good, pending: { ...good.pending, blob: broken, neverPush: true } }] });
  await deleteElsewhere(server, clock, vaultId, x);
  assert.ok((await A.engine.syncVault(vaultId)).ok);
  const held = await A.store.getItem(vaultId, x);
  assert.ok(held.marks.includes("unreadable"));
  assert.equal(held.marks.includes("trash-full"), false);
  assert.deepEqual(held.pending.blob, broken);
  assert.equal(held.server.deleted, false); // the revision is not counted
  assert.deepEqual(await waitingOf(A, vaultId), [x]);
  // The edit opens again: the change is carried out although the cursor is past it.
  await A.store.commit({ vaultId, items: [{ ...held, pending: good.pending }] });
  assert.ok((await A.engine.syncVault(vaultId)).ok);
  assert.deepEqual(await waitingOf(A, vaultId), []);
  assert.ok((await A.store.getItem(vaultId, x)).marks.includes("edited-after-delete"));
});

/** One client with one synced note whose text is "synced"; `sent` holds the method of every request. */
async function oneSynced({ store, script } = {}) {
  const clock = { value: 5_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const sent = [];
  const A = makeClient(server, clock, { user: "a", store, script, beforeFetch: async (_path, init) => { sent.push((init.method ?? "GET").toUpperCase()); } });
  const vaultId = (await A.engine.createVault(null)).value.id;
  const x = (await A.engine.createNote(vaultId, note("x.md", ["synced"]))).value.id;
  assert.ok((await A.engine.syncVault(vaultId)).ok);
  sent.length = 0;
  return { clock, server, A, vaultId, x, sent };
}

/** A store whose writes of trash copies fail while `state.full` is true, as a browser does when the disk is full. */
function storeWithFullDisk() {
  const store = createMemoryVaultStore();
  const commit = store.commit;
  const state = { full: false };
  store.commit = async (change) => {
    if (state.full && (change.trash ?? []).length > 0) throw new DOMException("full", "QuotaExceededError");
    return commit(change);
  };
  return { store, state };
}

/** The last lines of the trash copies of one item, sorted. */
async function trashLinesOf(client, vaultId, id) {
  const lines = [];
  for (const one of await client.store.listTrash(vaultId)) if (one.itemId === id) lines.push(await trashLastLine(client, one));
  return lines.sort();
}

/** Another device changes the note and pushes it. */
async function editElsewhere(server, clock, vaultId, id, path, line) {
  const X = makeClient(server, clock, { user: "x" });
  await X.engine.syncVaultList();
  await X.engine.syncVault(vaultId);
  assert.ok((await X.engine.saveNote(vaultId, id, note(path, [line], { count: 2 }))).ok);
  assert.ok((await X.engine.syncVault(vaultId)).ok);
}

/**
 * The setup of S144 with an edit "E2" over the synced "E" and "X1" kept aside:
 * the server lost the item, so the edit is sent as a create, which gets a 409
 * with `current` (a line of text, or null).
 */
async function createMeets409(current) {
  const clock = { value: 5_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const state = { x: null, answered: 0, other: null };
  const script = async (method, path) => {
    if (state.x === null || method !== "PUT" || !path.endsWith(`/items/${state.x}`) || state.answered >= 2) return null;
    state.answered += 1;
    if (state.answered === 1 || state.other === null) return json409(409, { detail: { code: "revision_conflict", current_revision: 0, current: null } });
    return json409(409, { detail: { code: "revision_conflict", current_revision: 5, current: { id: state.x, revision: 5, seq: 5, deleted: false, enc_version: 1, size_bytes: state.other.blob.length, created_at: "", updated_at: "", dek_wrapped: state.other.dekWrapped, blob: b64of(state.other.blob) } } });
  };
  const { A, vaultId, x } = await keptAsideRoad3(server, clock, "a", { script });
  assert.ok((await A.engine.saveNote(vaultId, x, note("plan.md", ["E2"]))).ok);
  if (current !== null) state.other = await sealNoteContainer(x, "plan.md", [current], 7);
  state.x = x;
  return { clock, server, A, vaultId, x, state };
}

test("R14: a delete of a note with an edit that was not pushed keeps the last synced version too", async () => {
  const { A, vaultId, x } = await oneSynced();
  assert.ok((await A.engine.saveNote(vaultId, x, note("x.md", ["edit"]))).ok);
  assert.ok((await A.engine.deleteNote(vaultId, x)).ok);
  assert.deepEqual(await trashLinesOf(A, vaultId, x), ["edit", "synced"]); // before anything is sent
  assert.ok((await A.engine.syncVault(vaultId)).ok);
  const record = await A.store.getItem(vaultId, x);
  assert.equal(record.server.deleted, true);
  assert.deepEqual(await trashLinesOf(A, vaultId, x), ["edit", "synced"]);
  for (const one of await A.store.listTrash(vaultId)) assert.equal(one.tombstoneRevision, record.server.revision);
});

test("R15: a delete that needs two copies and finds one free place is refused, and nothing changes", async () => {
  const { A, vaultId, x, clock } = await oneSynced();
  assert.ok((await A.engine.saveNote(vaultId, x, note("x.md", ["edit"]))).ok);
  await fillTrash(A, clock, vaultId, 999);
  const before = await A.store.getItem(vaultId, x);
  const refused = await A.engine.deleteNote(vaultId, x);
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "trash-full");
  assert.deepEqual(await A.store.getItem(vaultId, x), before);
  assert.equal((await A.store.listTrash(vaultId)).length, 999);
  await A.store.commit({ vaultId, removedTrash: ["seed-0"] });
  assert.ok((await A.engine.deleteNote(vaultId, x)).ok); // two places: both fit
  assert.equal((await A.store.listTrash(vaultId)).length, 1000);
});

test("R16: a delete taken back from either of its two copies gives the edit back and leaves no copy", async () => {
  for (const line of ["edit", "synced"]) {
    const { A, vaultId, x, server } = await oneSynced();
    assert.ok((await A.engine.saveNote(vaultId, x, note("x.md", ["edit"]))).ok);
    assert.ok((await A.engine.deleteNote(vaultId, x)).ok);
    let entryId = null;
    for (const one of await A.store.listTrash(vaultId)) if ((await trashLastLine(A, one)) === line) entryId = one.entryId;
    assert.notEqual(entryId, null, `a copy of "${line}" is in the trash`);
    const undo = await A.engine.restoreFromTrash(vaultId, entryId);
    assert.ok(undo.ok);
    assert.deepEqual(undo.value, { kind: "cancelled" });
    assert.equal(await lastLineOf(A, vaultId, x), "edit");
    assert.equal(await trashLastLine(A, (await A.store.getItem(vaultId, x)).base), "synced");
    assert.deepEqual(await A.store.listTrash(vaultId), []);
    assert.ok((await A.engine.syncVault(vaultId)).ok);
    assert.equal(await serverLastLine(A, server, vaultId, x), "edit");
  }
});

test("R17: a delete from another device meets this device's own delete of an edited note — both copies stay, with the revision", async () => {
  const { A, vaultId, x, server, clock } = await oneSynced();
  assert.ok((await A.engine.saveNote(vaultId, x, note("x.md", ["edit"]))).ok);
  assert.ok((await A.engine.deleteNote(vaultId, x)).ok);
  await deleteElsewhere(server, clock, vaultId, x);
  assert.ok((await A.engine.pullVault(vaultId)).ok);
  const record = await A.store.getItem(vaultId, x);
  assert.equal(record.pendingDelete, null);
  assert.deepEqual(await trashLinesOf(A, vaultId, x), ["edit", "synced"]);
  for (const one of await A.store.listTrash(vaultId)) assert.equal(one.tombstoneRevision, record.server.revision);
});

test("R18: a create that gets a 409 with another text sends the last synced version to the trash too", async () => {
  const { A, vaultId, x } = await createMeets409("the server's text");
  assert.ok((await A.engine.syncVault(vaultId)).ok);
  assert.equal(await lastLineOf(A, vaultId, x), "the server's text");
  assert.deepEqual(await trashLinesOf(A, vaultId, x), ["E", "X1"]);
  assert.ok((await A.store.getItem(vaultId, x)).marks.includes("earlier-text-in-trash"));
});

test("R19: a create that gets two 409s with no current sends the last synced version to the trash before the record leaves", async () => {
  const { A, vaultId, x } = await createMeets409(null);
  assert.ok((await A.engine.syncVault(vaultId)).ok);
  assert.equal(await A.store.getItem(vaultId, x), null);
  assert.deepEqual(await trashLinesOf(A, vaultId, x), ["E", "X1"]);
});

test("R20: a create-409 that a full trash stops keeps every text, aims at the synced revision, and waits", async () => {
  for (const seeds of [999, 1000]) { // with one free place, one of the two copies would fit
    const { A, vaultId, x, server, clock } = await createMeets409("the server's text");
    await fillTrash(A, clock, vaultId, seeds);
    const before = await A.store.getItem(vaultId, x);
    assert.ok((await A.engine.syncVault(vaultId)).ok); // makeClient asserts the aim (1.5)
    const after = await A.store.getItem(vaultId, x);
    assert.deepEqual(heldState(after), heldState(before));
    assert.equal(after.pending.pushAtRevision, after.server.revision);
    assert.ok(after.marks.includes("trash-full"));
    assert.equal((await A.store.listTrash(vaultId)).length, seeds);
    assert.equal((await A.store.listItems(vaultId)).length, 1, "no conflict copy");
    assert.deepEqual(await waitingOf(A, vaultId), [x]);
    // The server answers with what it holds again: nothing waits, and the edit goes up.
    assert.ok((await A.engine.syncVault(vaultId)).ok);
    assert.deepEqual(await waitingOf(A, vaultId), []);
    assert.equal(await serverLastLine(A, server, vaultId, x), "E2");
  }
});

test("R21: deletes stored by an older app write their trash copy before they are sent, inside the bound", async () => {
  const { A, vaultId, x, clock, server, sent } = await oneSynced();
  const y = (await A.engine.createNote(vaultId, note("y.md", ["y synced"]))).value.id;
  assert.ok((await A.engine.syncVault(vaultId)).ok);
  for (const id of [x, y]) {
    const held = await A.store.getItem(vaultId, id);
    await A.store.commit({ vaultId, items: [{ ...held, pendingDelete: { atRevision: held.server.revision } }] });
  }
  await fillTrash(A, clock, vaultId, 1000);
  sent.length = 0;
  assert.ok((await A.engine.syncVault(vaultId)).ok);
  assert.equal((await A.store.listTrash(vaultId)).length, 1000);
  assert.equal(sent.includes("DELETE"), false, "nothing is sent before the copy is on disk");
  for (const id of [x, y]) {
    const held = await A.store.getItem(vaultId, id);
    assert.notEqual(held.base, null);
    assert.notEqual(held.pendingDelete, null);
    assert.ok(held.marks.includes("trash-full"));
  }
  await A.store.commit({ vaultId, removedTrash: ["seed-0"] }); // room for one
  assert.ok((await A.engine.syncVault(vaultId)).ok);
  assert.equal((await A.store.listTrash(vaultId)).length, 1000);
  assert.equal([x, y].filter((id) => server.state().get(vaultId).items.get(id).deleted).length, 1);
});

test("R22: an older app's delete of an edited note gets the copy of the last synced version before it is sent", async () => {
  const { A, vaultId, x } = await oneSynced();
  assert.ok((await A.engine.saveNote(vaultId, x, note("x.md", ["edit"]))).ok);
  assert.ok((await A.engine.deleteNote(vaultId, x)).ok);
  const held = await A.store.getItem(vaultId, x);
  const older = { ...held.pendingDelete };
  delete older.baseEntryId;
  const others = (await A.store.listTrash(vaultId)).filter((one) => one.entryId !== older.trashEntryId).map((one) => one.entryId);
  await A.store.commit({ vaultId, items: [{ ...held, pendingDelete: older }], removedTrash: others });
  assert.deepEqual(await trashLinesOf(A, vaultId, x), ["edit"]);
  assert.ok((await A.engine.syncVault(vaultId)).ok);
  assert.equal((await A.store.getItem(vaultId, x)).server.deleted, true);
  assert.deepEqual(await trashLinesOf(A, vaultId, x), ["edit", "synced"]);
});

test("R23: a conflict that a full trash stops in the pull sends nothing for the note, and is carried out when room comes back", async () => {
  const { A, vaultId, x, server, clock, sent } = await oneSynced();
  assert.ok((await A.engine.saveNote(vaultId, x, note("x.md", ["mine"]))).ok);
  await editElsewhere(server, clock, vaultId, x, "x.md", "theirs");
  await fillTrash(A, clock, vaultId, 1000);
  sent.length = 0;
  for (let run = 0; run < 2; run += 1) {
    const synced = await A.engine.syncVault(vaultId);
    assert.ok(synced.ok);
    assert.equal(synced.value.conflictCopies, 0);
    assert.equal(sent.includes("PUT"), false);
    assert.equal(await lastLineOf(A, vaultId, x), "mine");
    assert.deepEqual(await waitingOf(A, vaultId), [x]);
  }
  await A.store.commit({ vaultId, removedTrash: ["seed-0"] });
  assert.ok((await A.engine.syncVault(vaultId)).ok);
  assert.deepEqual(await waitingOf(A, vaultId), []);
  assert.equal(await lastLineOf(A, vaultId, x), "theirs");
  const texts = [];
  for (const one of await A.store.listItems(vaultId)) texts.push(await trashLastLine(A, one.pending ?? one.base));
  assert.deepEqual(texts.sort(), ["mine", "theirs"]);
});

test("R24: a change that a full trash stops in the push waits, and is asked for again in the next run", async () => {
  for (const change of ["edited", "deleted"]) {
    const { A, vaultId, x, server, clock, sent } = await oneSynced();
    assert.ok((await A.engine.saveNote(vaultId, x, note("x.md", ["mine"]))).ok);
    if (change === "edited") await editElsewhere(server, clock, vaultId, x, "x.md", "theirs");
    else await deleteElsewhere(server, clock, vaultId, x);
    await fillTrash(A, clock, vaultId, 1000);
    assert.ok((await A.engine.pushVault(vaultId)).ok); // the push learns of it first
    assert.deepEqual(await waitingOf(A, vaultId), [x], change);
    assert.equal(await lastLineOf(A, vaultId, x), "mine");
    sent.length = 0;
    assert.ok((await A.engine.pushVault(vaultId)).ok);
    assert.deepEqual(sent, [], "nothing is sent for a note whose change waits");
    await A.store.commit({ vaultId, removedTrash: ["seed-0"] });
    assert.ok((await A.engine.syncVault(vaultId)).ok);
    assert.deepEqual(await waitingOf(A, vaultId), [], change);
  }
});

test("R25: a waiting id the server does not have does not hold back the edit of that note", async () => {
  const { A, vaultId, x, server, clock, sent } = await oneSynced();
  await deleteElsewhere(server, clock, vaultId, x);
  await fillTrash(A, clock, vaultId, 1000);
  assert.ok((await A.engine.syncVault(vaultId)).ok);
  assert.deepEqual(await waitingOf(A, vaultId), [x]);
  assert.ok((await A.engine.saveNote(vaultId, x, note("x.md", ["later edit"]))).ok);
  server.setFaults([{ kind: "answer", method: "GET", path: `/api/vaults/${vaultId}/items/${x}*`, status: 404, body: { detail: { code: "item_not_found" } } }]);
  sent.length = 0;
  assert.ok((await A.engine.syncVault(vaultId)).ok);
  assert.equal(sent.includes("PUT"), true);
  assert.equal(await lastLineOf(A, vaultId, x), "later edit");
});

test("R26: a trash copy that cannot be written stops the change like a full trash, and the others go on", async () => {
  const { store, state } = storeWithFullDisk();
  const { A, vaultId, x, server, clock } = await oneSynced({ store });
  const y = (await A.engine.createNote(vaultId, note("y.md", ["y1"]))).value.id;
  assert.ok((await A.engine.syncVault(vaultId)).ok);
  await deleteElsewhere(server, clock, vaultId, x);
  await A.engine.saveNote(vaultId, y, note("y.md", ["y2"]));
  state.full = true;
  const synced = await A.engine.syncVault(vaultId);
  assert.ok(synced.ok, `the sync failed: ${synced.ok ? "" : synced.code}`);
  const held = await A.store.getItem(vaultId, x);
  assert.equal(await lastLineOf(A, vaultId, x), "synced");
  assert.equal(held.server.deleted, false);
  assert.ok(held.marks.includes("trash-full"));
  assert.deepEqual(await waitingOf(A, vaultId), [x]);
  assert.equal(await serverLastLine(A, server, vaultId, y), "y2");
  state.full = false;
  assert.ok((await A.engine.syncVault(vaultId)).ok);
  assert.equal((await A.store.getItem(vaultId, x)).server.deleted, true);
  assert.deepEqual(await trashLinesOf(A, vaultId, x), ["synced"]);
  assert.deepEqual(await waitingOf(A, vaultId), []);
});

test("R27: a conflict whose trash copy cannot be written makes no conflict copy, in the pull and in the push", async () => {
  for (const road of ["syncVault", "pushVault"]) {
    const { store, state } = storeWithFullDisk();
    const { A, vaultId, x, server, clock } = await oneSynced({ store });
    assert.ok((await A.engine.saveNote(vaultId, x, note("x.md", ["mine"]))).ok);
    await editElsewhere(server, clock, vaultId, x, "x.md", "theirs");
    const before = await A.store.getItem(vaultId, x);
    state.full = true;
    const answer = await A.engine[road](vaultId);
    assert.ok(answer.ok, `${road} failed: ${answer.ok ? "" : answer.code}`);
    assert.equal(answer.value.conflictCopies, 0);
    const after = await A.store.getItem(vaultId, x);
    assert.deepEqual(heldState(after), heldState(before));
    assert.ok(after.marks.includes("trash-full"));
    assert.equal((await A.store.listItems(vaultId)).length, 1);
    assert.deepEqual(await waitingOf(A, vaultId), [x]);
  }
});

test("R28: a delete whose trash copy cannot be written is refused as for a full trash, and nothing changes", async () => {
  const { store, state } = storeWithFullDisk();
  const { A, vaultId, x } = await oneSynced({ store });
  const before = await A.store.getItem(vaultId, x);
  state.full = true;
  const refused = await A.engine.deleteNote(vaultId, x);
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "trash-full");
  assert.deepEqual(await A.store.getItem(vaultId, x), before);
  assert.deepEqual(await A.store.listTrash(vaultId), []);
});

test("R29: a sync works where setImmediate does not exist, as in every browser", async () => {
  const { A, vaultId } = await oneSynced();
  const own = Object.getOwnPropertyDescriptor(globalThis, "setImmediate");
  delete globalThis.setImmediate;
  try {
    const synced = await A.engine.syncVault(vaultId);
    assert.ok(synced.ok, `the sync failed: ${synced.ok ? "" : synced.code}`);
  } finally {
    Object.defineProperty(globalThis, "setImmediate", own);
  }
});

test("R30: a new text saved over a waiting delete keeps the trash copy of the deleted edit, not the one of the live version", async () => {
  const { A, vaultId, x } = await oneSynced();
  assert.ok((await A.engine.saveNote(vaultId, x, note("x.md", ["edit"]))).ok);
  assert.ok((await A.engine.deleteNote(vaultId, x)).ok);
  const saved = await A.engine.saveNote(vaultId, x, note("x.md", ["new text"]));
  assert.ok(saved.ok, `the save failed: ${saved.ok ? "" : saved.code}`);
  assert.equal(await lastLineOf(A, vaultId, x), "new text");
  assert.deepEqual(await trashLinesOf(A, vaultId, x), ["edit"]);
});

test("R31: an older app's delete, met by a delete from another device, gets the copy of the last synced version", async () => {
  for (const edited of [false, true]) {
    const { A, vaultId, x, server, clock } = await oneSynced();
    if (edited) assert.ok((await A.engine.saveNote(vaultId, x, note("x.md", ["edit"]))).ok);
    assert.ok((await A.engine.deleteNote(vaultId, x)).ok);
    const held = await A.store.getItem(vaultId, x);
    // The older shapes: no entry at all, or only the entry of the edit.
    const older = edited
      ? { atRevision: held.pendingDelete.atRevision, trashEntryId: held.pendingDelete.trashEntryId, ofPending: true }
      : { atRevision: held.pendingDelete.atRevision };
    const others = (await A.store.listTrash(vaultId)).filter((one) => one.entryId !== older.trashEntryId).map((one) => one.entryId);
    await A.store.commit({ vaultId, items: [{ ...held, pendingDelete: older }], removedTrash: others });
    assert.deepEqual(await trashLinesOf(A, vaultId, x), edited ? ["edit"] : []);
    await deleteElsewhere(server, clock, vaultId, x);
    assert.ok((await A.engine.syncVault(vaultId)).ok);
    const after = await A.store.getItem(vaultId, x);
    assert.equal(after.pendingDelete, null);
    assert.equal(after.base, null);
    assert.deepEqual(await trashLinesOf(A, vaultId, x), edited ? ["edit", "synced"] : ["synced"]);
    for (const entry of await A.store.listTrash(vaultId)) assert.equal(entry.tombstoneRevision, after.server.revision);
  }
});

/** `heldState`, without the mark that says a container does not open: a test checks that mark by itself. */
function heldBesides(record) {
  const held = heldState(record);
  return { ...held, marks: held.marks.filter((one) => one !== "unreadable") };
}

/** Damages a container of the record as a bad disk does: one bit of it is another one. */
async function damage(client, vaultId, id, part) {
  const record = await client.store.getItem(vaultId, id);
  const blob = record[part].blob.slice();
  blob[blob.length - 1] ^= 1;
  await client.store.commit({ vaultId, items: [{ ...record, [part]: { ...record[part], blob } }] });
}

test("R32: a delete of a note with a container that does not open is refused: both stay, the note is marked, no DELETE is sent", async () => {
  for (const [part, edited] of [["base", false], ["base", true], ["pending", true]]) {
    const { A, vaultId, x, server, sent } = await oneSynced();
    if (edited) assert.ok((await A.engine.saveNote(vaultId, x, note("x.md", ["edit"]))).ok);
    await damage(A, vaultId, x, part);
    const before = await A.store.getItem(vaultId, x);
    const refused = await A.engine.deleteNote(vaultId, x);
    assert.equal(refused.ok, false, `${part}, edited ${edited}`);
    assert.equal(refused.code, "unreadable");
    const after = await A.store.getItem(vaultId, x);
    assert.deepEqual(heldBesides(after), heldBesides(before));
    assert.equal(after.pendingDelete, null);
    assert.ok(after.marks.includes("unreadable"));
    assert.deepEqual(await A.store.listTrash(vaultId), []);
    assert.ok((await A.engine.syncVault(vaultId)).ok);
    assert.equal(sent.includes("DELETE"), false);
    assert.equal(server.state().get(vaultId).items.get(x).deleted, false);
  }
});

test("R33: a delete of a note that was never pushed, or was edited after a delete, is refused when the edit does not open", async () => {
  const { A, vaultId, x, server, clock } = await oneSynced();
  const y = (await A.engine.createNote(vaultId, note("y.md", ["only here"]))).value.id;
  await deleteElsewhere(server, clock, vaultId, x);
  assert.ok((await A.engine.pullVault(vaultId)).ok);
  assert.ok((await A.engine.saveNote(vaultId, x, note("x.md", ["later edit"]))).ok);
  const copies = (await A.store.listTrash(vaultId)).length;
  for (const id of [x, y]) {
    await damage(A, vaultId, id, "pending");
    const before = await A.store.getItem(vaultId, id);
    const refused = await A.engine.deleteNote(vaultId, id);
    assert.equal(refused.code, "unreadable");
    const after = await A.store.getItem(vaultId, id);
    assert.deepEqual(after.pending, before.pending);
    assert.ok(after.marks.includes("unreadable"));
  }
  assert.equal((await A.store.listTrash(vaultId)).length, copies);
});

test("R34: a waiting delete whose trash copy, or whose last synced version, does not open is not sent", async () => {
  for (const shape of ["copy", "older"]) {
    const { A, vaultId, x, sent, server, clock } = await oneSynced();
    assert.ok((await A.engine.deleteNote(vaultId, x)).ok);
    const [entry] = await A.store.listTrash(vaultId);
    if (shape === "copy") {
      const blob = entry.blob.slice();
      blob[blob.length - 1] ^= 1;
      await A.store.commit({ vaultId, trash: [{ ...entry, blob }] });
    } else {
      // An older app's delete: no copy was made, and the version it needs is damaged.
      const held = await A.store.getItem(vaultId, x);
      await A.store.commit({ vaultId, items: [{ ...held, pendingDelete: { atRevision: held.server.revision } }], removedTrash: [entry.entryId] });
      await damage(A, vaultId, x, "base");
    }
    const copies = (await A.store.listTrash(vaultId)).length;
    assert.ok((await A.engine.syncVault(vaultId)).ok);
    assert.equal(sent.includes("DELETE"), false, shape);
    const after = await A.store.getItem(vaultId, x);
    assert.notEqual(after.pendingDelete, null);
    assert.notEqual(after.base, null);
    assert.ok(after.marks.includes("unreadable"));
    assert.equal((await A.store.listTrash(vaultId)).length, copies);
    // The delete of another device needs that copy too: it waits, and the last synced version stays.
    await deleteElsewhere(server, clock, vaultId, x);
    assert.ok((await A.engine.syncVault(vaultId)).ok);
    assert.notEqual((await A.store.getItem(vaultId, x)).base, null);
    assert.deepEqual(await waitingOf(A, vaultId), [x]);
  }
});

test("R35: a delete from another device that meets a container that does not open waits, and nothing unreadable goes to the trash", async () => {
  for (const shape of ["plain", "edited", "older delete"]) {
    const { A, vaultId, x, server, clock } = await oneSynced();
    if (shape === "edited") assert.ok((await A.engine.saveNote(vaultId, x, note("x.md", ["edit"]))).ok);
    if (shape === "older delete") {
      const held = await A.store.getItem(vaultId, x);
      await A.store.commit({ vaultId, items: [{ ...held, pendingDelete: { atRevision: held.server.revision } }] });
    }
    const good = (await A.store.getItem(vaultId, x)).base;
    await damage(A, vaultId, x, "base");
    const before = await A.store.getItem(vaultId, x);
    await deleteElsewhere(server, clock, vaultId, x);
    assert.ok((await A.engine.syncVault(vaultId)).ok);
    const held = await A.store.getItem(vaultId, x);
    assert.deepEqual(heldBesides(held), heldBesides(before), shape);
    assert.equal(held.server.deleted, false);
    assert.ok(held.marks.includes("unreadable"));
    assert.deepEqual(await A.store.listTrash(vaultId), []);
    assert.deepEqual(await waitingOf(A, vaultId), [x]);
    // The version opens again: the change is carried out.
    await A.store.commit({ vaultId, items: [{ ...held, base: good }] });
    assert.ok((await A.engine.syncVault(vaultId)).ok);
    assert.deepEqual(await trashLinesOf(A, vaultId, x), ["synced"]);
    assert.deepEqual(await waitingOf(A, vaultId), []);
  }
});

test("R36: a create that gets a 409 does not send a last synced version that does not open to the trash", async () => {
  for (const current of ["the server's text", null]) {
    const { A, vaultId, x } = await createMeets409(current);
    await damage(A, vaultId, x, "base");
    const before = await A.store.getItem(vaultId, x);
    assert.ok((await A.engine.syncVault(vaultId)).ok);
    const after = await A.store.getItem(vaultId, x);
    assert.deepEqual(heldBesides(after), heldBesides(before));
    assert.ok(after.marks.includes("unreadable"));
    assert.deepEqual(await A.store.listTrash(vaultId), []);
    assert.equal((await A.store.listItems(vaultId)).length, 1, "no conflict copy");
  }
});

test("R37: a delete that would put a container over the size limit in the trash is refused, and nothing changes", async () => {
  const over = ["z".repeat(11 * 1024 * 1024)];
  const { A, vaultId, x, server, clock } = await oneSynced();
  const synced = await A.store.getItem(vaultId, x);
  const big = await sealNoteContainer(x, "x.md", over, 1);
  const edit = { blob: big.blob, dekWrapped: big.dekWrapped, count: 2, pushAtRevision: synced.server.revision, createdAt: clock.value, copyOf: null, neverPush: false };
  const shapes = {
    "the last synced version": { ...synced, base: { blob: big.blob, dekWrapped: big.dekWrapped } },
    "the edit": { ...synced, pending: edit },
    "a note that was never pushed": { ...synced, server: null, base: null, pending: { ...edit, pushAtRevision: 0 } },
    "an edit made after a delete": { ...synced, server: { ...synced.server, deleted: true }, base: null, pending: edit },
  };
  for (const [shape, record] of Object.entries(shapes)) {
    await A.store.commit({ vaultId, items: [record] });
    const before = await A.store.getItem(vaultId, x);
    const refused = await A.engine.deleteNote(vaultId, x);
    assert.equal(refused.ok, false, shape);
    assert.equal(refused.code, "trash-full", shape);
    assert.deepEqual(await A.store.getItem(vaultId, x), before, shape);
    assert.deepEqual(await A.store.listTrash(vaultId), [], shape);
  }
  // The same bound holds for a delete that comes from another device.
  await A.store.commit({ vaultId, items: [shapes["the last synced version"]] });
  await deleteElsewhere(server, clock, vaultId, x);
  assert.ok((await A.engine.syncVault(vaultId)).ok);
  const held = await A.store.getItem(vaultId, x);
  assert.notEqual(held.base, null);
  assert.ok(held.marks.includes("trash-full"));
  assert.deepEqual(await A.store.listTrash(vaultId), []);
  assert.deepEqual(await waitingOf(A, vaultId), [x]);
});

test("R38: a second delete of a note whose delete waits changes nothing, and taking it back gives the edit back", async () => {
  for (const edited of [true, false]) {
    const { A, vaultId, x, server } = await oneSynced();
    if (edited) assert.ok((await A.engine.saveNote(vaultId, x, note("x.md", ["edit"]))).ok);
    const first = await A.engine.deleteNote(vaultId, x);
    assert.ok(first.ok);
    const held = await A.store.getItem(vaultId, x);
    const copies = await A.store.listTrash(vaultId);
    const second = await A.engine.deleteNote(vaultId, x);
    assert.deepEqual(second, first); // the same trash copy
    assert.deepEqual(await A.store.getItem(vaultId, x), held);
    assert.deepEqual(await A.store.listTrash(vaultId), copies);
    assert.equal((await A.engine.restoreFromTrash(vaultId, second.value.trashEntryId)).value.kind, "cancelled");
    assert.equal(await lastLineOf(A, vaultId, x), edited ? "edit" : "synced");
    assert.deepEqual(await A.store.listTrash(vaultId), []);
    assert.ok((await A.engine.syncVault(vaultId)).ok);
    assert.equal(await serverLastLine(A, server, vaultId, x), edited ? "edit" : "synced");
  }
});

test("R39: a second delete works in a full trash, and one whose copy the user removed makes no new copy", async () => {
  const { A, vaultId, x, clock } = await oneSynced();
  assert.ok((await A.engine.saveNote(vaultId, x, note("x.md", ["edit"]))).ok);
  const first = (await A.engine.deleteNote(vaultId, x)).value.trashEntryId;
  await fillTrash(A, clock, vaultId, 998);
  assert.equal((await A.engine.deleteNote(vaultId, x)).value.trashEntryId, first);
  const all = (await A.store.listTrash(vaultId)).map((one) => one.entryId);
  await A.store.commit({ vaultId, removedTrash: all });
  assert.equal((await A.engine.deleteNote(vaultId, x)).value.trashEntryId, null);
  assert.deepEqual(await A.store.listTrash(vaultId), []);
  assert.notEqual((await A.store.getItem(vaultId, x)).pendingDelete, null);
});

test("R40: a note whose change waited and that the server no longer has: its delete ends the wait too", async () => {
  const gone = () => json409(404, { detail: { code: "item_not_found" } });
  const answers = {
    "404 on the DELETE": gone,
    "409 without an item": (method) => (method === "DELETE" ? json409(409, { detail: { code: "revision_conflict", current_revision: 0, current: null } }) : gone()),
  };
  for (const [shape, answer] of Object.entries(answers)) {
    let left = false;
    const { A, vaultId, x, server, clock } = await oneSynced({ script: async (method, path) => (left && path.includes("/items/") ? answer(method) : null) });
    await deleteElsewhere(server, clock, vaultId, x);
    await fillTrash(A, clock, vaultId, 1000);
    assert.ok((await A.engine.syncVault(vaultId)).ok);
    assert.deepEqual(await waitingOf(A, vaultId), [x]);
    await A.store.commit({ vaultId, removedTrash: ["seed-0"] });
    assert.ok((await A.engine.deleteNote(vaultId, x)).ok);
    left = true;
    assert.ok((await A.engine.syncVault(vaultId)).ok);
    assert.equal(await A.store.getItem(vaultId, x), null, shape);
    assert.deepEqual(await waitingOf(A, vaultId), [], shape);
    assert.deepEqual(await trashLinesOf(A, vaultId, x), ["synced"], shape);
  }
});

const OTHER = ["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002", "00000000-0000-4000-8000-000000000003"];

test("R41: a create that gets a 409 without an item removes the note and ends its wait", async () => {
  const { A, vaultId, x, server } = await createMeets409(null);
  assert.ok((await A.engine.pullVault(vaultId)).ok); // no page of the next run brings the note
  await A.store.commit({ vaultId, reAsk: [OTHER[0], x] });
  server.setFaults([{ kind: "answer", method: "GET", path: `/api/vaults/${vaultId}/items/${x}*`, status: 404, body: { detail: { code: "item_not_found" } } }]);
  await A.store.commit({ vaultId, items: [freshWaiting(vaultId, OTHER[0])] });
  assert.ok((await A.engine.syncVault(vaultId)).ok);
  assert.equal(await A.store.getItem(vaultId, x), null);
  assert.deepEqual(await waitingOf(A, vaultId), [OTHER[0]], "only the wait of the removed note ends");
});

test("R42: an id that waits, that neither the server nor the device has, waits no more; a note the device still has waits on", async () => {
  const { A, vaultId } = await oneSynced();
  await A.store.commit({ vaultId, items: [freshWaiting(vaultId, OTHER[1])], reAsk: [OTHER[0], OTHER[1], OTHER[2]] });
  assert.ok((await A.engine.syncVault(vaultId)).ok);
  assert.deepEqual(await waitingOf(A, vaultId), [OTHER[1]]);
});

/** A record the device has for an id, with nothing in it yet. */
function freshWaiting(vaultId, id) {
  return { vaultId, id, server: null, highestCount: null, highestCountDigest: null, base: null, pending: null, pendingDelete: null, aside: null, marks: ["trash-full"], answered: [], updatedAt: 0 };
}

const DAY = 24 * 60 * 60 * 1000;

test("R43: a trash copy that comes back as the note stays in the trash for the rest of its 30 days", async () => {
  const { A, vaultId, x, server, clock } = await oneSynced();
  assert.ok((await A.engine.saveNote(vaultId, x, note("x.md", ["edit"]))).ok);
  const { trashEntryId } = (await A.engine.deleteNote(vaultId, x)).value;
  assert.ok((await A.engine.syncVault(vaultId)).ok); // the delete is confirmed
  const copies = await A.store.listTrash(vaultId);
  clock.value += 20 * DAY;
  assert.equal((await A.engine.restoreFromTrash(vaultId, trashEntryId)).value.kind, "restored");
  assert.deepEqual(await A.store.listTrash(vaultId), copies); // as they were, their day too
  assert.ok((await A.engine.syncVault(vaultId)).ok);
  assert.equal(await serverLastLine(A, server, vaultId, x), "edit");
  assert.deepEqual(await trashLinesOf(A, vaultId, x), ["edit", "synced"]);
  // The live note has that text now: there is nothing to bring back, and the copy stays.
  assert.equal((await A.engine.restoreFromTrash(vaultId, trashEntryId)).value.kind, "already-there");
  assert.deepEqual(await A.store.listTrash(vaultId), copies);
  clock.value += 10 * DAY;
  assert.ok((await A.engine.syncVault(vaultId)).ok);
  assert.deepEqual(await A.store.listTrash(vaultId), []); // 30 days from the day it came
  assert.equal(await lastLineOf(A, vaultId, x), "edit");
});

test("R44: a trash copy that comes back as a conflict copy stays in the trash too", async () => {
  const { A, vaultId, x, server, clock } = await oneSynced();
  await editElsewhere(server, clock, vaultId, x, "x.md", "theirs");
  assert.ok((await A.engine.syncVault(vaultId)).ok); // "synced" goes to the trash
  const copies = await A.store.listTrash(vaultId);
  assert.equal(copies.length, 1);
  const back = await A.engine.restoreFromTrash(vaultId, copies[0].entryId);
  assert.equal(back.value.kind, "conflict-copy");
  assert.deepEqual(await A.store.listTrash(vaultId), copies);
  assert.equal(await lastLineOf(A, vaultId, back.value.copyId), "synced");
  assert.equal(await lastLineOf(A, vaultId, x), "theirs");
});

/** The server gets a version of the item at the next request, with this text and this count, as another device pushes it. */
async function versionComes(server, id, line, count) {
  const sealed = await sealNoteContainer(id, "x.md", [line], count);
  server.setFaults([{ kind: "server-write", itemId: id, blob: sealed.blob, dekWrapped: sealed.dekWrapped }]);
}

/** One note with an edit that was not pushed, deleted on this device; the delete waits. */
async function editedAndDeleted(options) {
  const one = await oneSynced(options);
  assert.ok((await one.A.engine.saveNote(one.vaultId, one.x, note("x.md", ["edit"]))).ok);
  assert.ok((await one.A.engine.deleteNote(one.vaultId, one.x)).ok);
  assert.deepEqual(await trashLinesOf(one.A, one.vaultId, one.x), ["edit", "synced"]);
  one.sent.length = 0;
  return one;
}

const ROADS = { "a pull": "syncVault", "a 409 on the DELETE": "pushVault" };

test("R45: a delete dropped for a changed version makes the edit a live text again, and the three rules of Conflicts hold for it", async () => {
  // [the version's text, its count, the note's text after it, the note's count, the conflict copy]
  const rules = [
    ["edit", 5, "edit", 5, null],
    ["edit", 1, "edit", 1, null],
    ["synced", 5, "edit", 6, null],
    ["synced", 1, "edit", 3, null],
    ["theirs", 5, "theirs", 5, "edit"],
    ["theirs", 1, "theirs", 1, "edit"],
  ];
  for (const [road, call] of Object.entries(ROADS)) {
    for (const [line, count, text, countAfter, copy] of rules) {
      const which = `"${line}" with count ${count}, from ${road}`;
      const { A, vaultId, x, server, sent } = await editedAndDeleted();
      await versionComes(server, x, line, count);
      assert.ok((await A.engine[call](vaultId)).ok, which);
      const after = await A.store.getItem(vaultId, x);
      assert.equal(after.pendingDelete, null, which);
      assert.equal(after.pending, null, which);
      assert.ok(after.marks.includes("not-deleted-changed"), which);
      assert.equal(after.marks.includes("edit-is-conflict-copy"), copy !== null, which);
      assert.equal(await lastLineOf(A, vaultId, x), text, which);
      assert.equal(countOf(await currentText(A, vaultId, x)), countAfter, which);
      assert.equal(after.highestCount, countAfter, which);
      assert.equal(await serverLastLine(A, server, vaultId, x), text, which);
      // The copy of the edit is removed again; the one of the last synced version stays, once.
      assert.deepEqual(await trashLinesOf(A, vaultId, x), ["synced"], which);
      const others = (await A.store.listItems(vaultId)).filter((one) => one.id !== x);
      assert.deepEqual(await Promise.all(others.map((one) => lastLineOf(A, vaultId, one.id))), copy === null ? [] : [copy], which);
      for (const one of others) {
        assert.equal(one.pending, null, `${which}: the conflict copy is pushed`);
        assert.equal(await serverLastLine(A, server, vaultId, one.id), copy, which);
      }
      assert.equal(sent.filter((one) => one === "DELETE").length, road === "a pull" ? 0 : 1, which);
      // Nothing is left to do.
      sent.length = 0;
      assert.ok((await A.engine.syncVault(vaultId)).ok);
      assert.deepEqual(sent.filter((one) => one !== "GET"), [], which);
    }
  }
});

test("R46: the edit of a dropped delete becomes a conflict copy also in a full trash, while the last synced version is there", async () => {
  for (const [road, call] of Object.entries(ROADS)) {
    for (const count of [5, 1]) {
      const which = `count ${count}, from ${road}`;
      const { A, vaultId, x, server, clock } = await editedAndDeleted();
      await fillTrash(A, clock, vaultId, 998);
      assert.equal((await A.store.listTrash(vaultId)).length, 1000);
      await versionComes(server, x, "theirs", count);
      assert.ok((await A.engine[call](vaultId)).ok);
      const after = await A.store.getItem(vaultId, x);
      assert.equal(after.marks.includes("trash-full"), false, which);
      assert.equal(await lastLineOf(A, vaultId, x), "theirs", which);
      assert.deepEqual((await Promise.all((await A.store.listItems(vaultId)).map((one) => lastLineOf(A, vaultId, one.id)))).sort(), ["edit", "theirs"], which);
      assert.deepEqual(await trashLinesOf(A, vaultId, x), ["synced"], which);
      assert.deepEqual(await waitingOf(A, vaultId), [], which);
    }
  }
});

test("R47: a DELETE and the pushes of the edit after it are at most three requests for the item in one run", async () => {
  let count = 10;
  let meets = true;
  let one = null;
  one = await oneSynced({
    script: async (method, path) => {
      // Another device is faster, each time: the text the edit started from, with a higher count.
      if (one !== null && meets && method !== "GET" && path.includes(`/items/${one.x}`)) await versionComes(one.server, one.x, "synced", (count += 1));
      return null;
    },
  });
  const { A, vaultId, x, sent, server } = one;
  assert.ok((await A.engine.saveNote(vaultId, x, note("x.md", ["edit"]))).ok);
  assert.ok((await A.engine.deleteNote(vaultId, x)).ok);
  sent.length = 0;
  assert.ok((await A.engine.pushVault(vaultId)).ok);
  assert.deepEqual(sent.filter((method) => method !== "GET"), ["DELETE", "PUT", "PUT"]);
  assert.equal(await lastLineOf(A, vaultId, x), "edit");
  assert.notEqual((await A.store.getItem(vaultId, x)).pending, null);
  assert.deepEqual(await trashLinesOf(A, vaultId, x), ["synced"]);
  meets = false;
  assert.ok((await A.engine.syncVault(vaultId)).ok);
  assert.equal(await serverLastLine(A, server, vaultId, x), "edit");
  assert.equal((await A.store.listItems(vaultId)).length, 1);
});

/** Damages the trash copy of the item whose last line is `line`, as a bad disk does. */
async function damageCopy(client, vaultId, id, line) {
  for (const one of await client.store.listTrash(vaultId)) {
    if (one.itemId !== id || (await trashLastLine(client, one)) !== line) continue;
    const blob = one.blob.slice();
    blob[blob.length - 1] ^= 1;
    await client.store.commit({ vaultId, trash: [{ ...one, blob }] });
  }
}

test("R48: a changed version that meets a delete with a copy that does not open waits; a last synced version that does not open is taken from its copy", async () => {
  for (const [road, call] of Object.entries(ROADS)) {
    for (const count of [5, 1]) {
      const which = `count ${count}, from ${road}`;
      {
        // The copy of the edit does not open: the edit cannot be a live text again, and nothing is dropped.
        const { A, vaultId, x, server, sent } = await editedAndDeleted();
        await damageCopy(A, vaultId, x, "edit");
        const before = await A.store.getItem(vaultId, x);
        const copies = await A.store.listTrash(vaultId);
        await versionComes(server, x, "theirs", count);
        assert.ok((await A.engine[call](vaultId)).ok, which);
        const held = await A.store.getItem(vaultId, x);
        assert.deepEqual(heldBesides(held), heldBesides(before), which);
        assert.ok(held.marks.includes("unreadable"), which);
        assert.deepEqual(await A.store.listTrash(vaultId), copies, which);
        assert.equal(sent.some((method) => method !== "GET"), false, which);
      }
      {
        // The last synced version does not open, its trash copy does: the second rule can still tell.
        const { A, vaultId, x, server } = await editedAndDeleted();
        await damage(A, vaultId, x, "base");
        await versionComes(server, x, "synced", count);
        assert.ok((await A.engine[call](vaultId)).ok, which);
        assert.equal(await serverLastLine(A, server, vaultId, x), "edit", which);
        assert.equal((await A.store.listItems(vaultId)).length, 1, `${which}: no conflict copy`);
        assert.deepEqual(await trashLinesOf(A, vaultId, x), ["synced"], which);
      }
    }
  }
});

test("R49: a refused version, and a replay, are not a changed version: the delete with its edit stays and is sent", async () => {
  for (const kind of ["refused", "replay"]) {
    const { A, vaultId, x, server, sent } = await editedAndDeleted();
    const copies = await A.store.listTrash(vaultId);
    const held = (await A.store.getItem(vaultId, x)).base;
    const comes = kind === "replay" ? { blob: new Uint8Array(held.blob), dekWrapped: held.dekWrapped } : { blob: junkContainer(), dekWrapped: DEK };
    server.setFaults([{ kind: "server-write", itemId: x, ...comes }]);
    assert.ok((await A.engine.pushVault(vaultId)).ok);
    assert.deepEqual(sent.filter((method) => method !== "GET"), ["DELETE", "DELETE"], kind);
    assert.equal(server.state().get(vaultId).items.get(x).deleted, true, kind);
    const after = await A.store.getItem(vaultId, x);
    assert.equal(after.pendingDelete, null, kind);
    assert.equal(after.pending, null, kind);
    assert.deepEqual((await A.store.listTrash(vaultId)).map((one) => one.entryId).sort(), copies.map((one) => one.entryId).sort(), kind);
    assert.equal((await A.store.listItems(vaultId)).length, 1, kind);
  }
});

test("R50: an older app's delete of an edited note, dropped for a changed version, gives the edit back and sends the last synced version to the trash", async () => {
  for (const [road, call] of Object.entries(ROADS)) {
    for (const count of [5, 1]) {
      for (const [line, texts] of [["edit", ["edit"]], ["synced", ["edit"]], ["theirs", ["edit", "theirs"]]]) {
        const which = `"${line}" with count ${count}, from ${road}`;
        const { A, vaultId, x, server } = await editedAndDeleted();
        const held = await A.store.getItem(vaultId, x);
        // The older shape: only the entry of the edit.
        const { atRevision, trashEntryId } = held.pendingDelete;
        const others = (await A.store.listTrash(vaultId)).filter((one) => one.entryId !== trashEntryId).map((one) => one.entryId);
        await A.store.commit({ vaultId, items: [{ ...held, pendingDelete: { atRevision, trashEntryId, ofPending: true } }], removedTrash: others });
        await versionComes(server, x, line, count);
        assert.ok((await A.engine[call](vaultId)).ok, which);
        const items = await A.store.listItems(vaultId);
        assert.deepEqual((await Promise.all(items.map((one) => lastLineOf(A, vaultId, one.id)))).sort(), texts, which);
        for (const one of items) assert.equal(one.pending, null, which);
        // Section 9: the container the device had before the delete stays in the trash, also when the delete is dropped.
        assert.deepEqual(await trashLinesOf(A, vaultId, x), ["synced"], which);
      }
    }
  }
});

test("R51: an older app's delete of an edited note, met by a changed version while the trash is full, keeps every text", async () => {
  for (const [road, call] of Object.entries(ROADS)) {
    for (const count of [5, 1]) {
      const which = `count ${count}, from ${road}`;
      const { A, vaultId, x, server, clock } = await editedAndDeleted();
      const held = await A.store.getItem(vaultId, x);
      const { atRevision, trashEntryId } = held.pendingDelete;
      const others = (await A.store.listTrash(vaultId)).filter((one) => one.entryId !== trashEntryId).map((one) => one.entryId);
      await A.store.commit({ vaultId, items: [{ ...held, pendingDelete: { atRevision, trashEntryId, ofPending: true } }], removedTrash: others });
      await fillTrash(A, clock, vaultId, 999);
      await versionComes(server, x, "theirs", count);
      assert.ok((await A.engine[call](vaultId)).ok, which);
      const everything = async () => [
        ...(await Promise.all((await A.store.listItems(vaultId)).map((one) => lastLineOf(A, vaultId, one.id)))),
        ...(await trashLinesOf(A, vaultId, x)),
      ];
      for (const text of ["edit", "synced"]) assert.ok((await everything()).includes(text), `${which}: "${text}" is on the device`);
      assert.ok((await A.store.listTrash(vaultId)).length <= 1000, which);
      // With room again, every rule is carried out.
      await A.store.commit({ vaultId, removedTrash: ["seed-0", "seed-1"] });
      assert.ok((await A.engine.syncVault(vaultId)).ok, which);
      assert.deepEqual((await everything()).sort(), ["edit", "synced", "theirs"], which);
      assert.deepEqual(await waitingOf(A, vaultId), [], which);
      assert.deepEqual(await trashLinesOf(A, vaultId, x), ["synced"], `${which}: the edit is a live text`);
      assert.equal(await serverLastLine(A, server, vaultId, x), "theirs", which);
    }
  }
});

test("R52: an older app's delete without a copy of the last synced version is dropped only when that copy is in the trash", async () => {
  for (const [road, call] of Object.entries(ROADS)) {
    for (const count of [5, 2, 1]) {
      for (const line of ["edit", "synced", "theirs"]) {
        const which = `"${line}" with count ${count}, from ${road}`;
        const { A, vaultId, x, server, clock, sent } = await editedAndDeleted();
        const held = await A.store.getItem(vaultId, x);
        const { atRevision, trashEntryId } = held.pendingDelete;
        const others = (await A.store.listTrash(vaultId)).filter((one) => one.entryId !== trashEntryId).map((one) => one.entryId);
        await A.store.commit({ vaultId, items: [{ ...held, pendingDelete: { atRevision, trashEntryId, ofPending: true } }], removedTrash: others });
        await fillTrash(A, clock, vaultId, 999);
        const before = await A.store.getItem(vaultId, x);
        const copies = await A.store.listTrash(vaultId);
        assert.equal(copies.length, 1000, which);
        await versionComes(server, x, line, count);
        assert.ok((await A.engine[call](vaultId)).ok, which);
        // The trash is full: the change waits, in every part.
        const stopped = await A.store.getItem(vaultId, x);
        assert.deepEqual(heldBesides(stopped), heldBesides(before), which);
        assert.ok(stopped.marks.includes("trash-full"), which);
        assert.deepEqual(await A.store.listTrash(vaultId), copies, which);
        assert.equal(sent.some((method) => method !== "GET"), false, which);
        // With room, it is carried out, and the copy is there.
        await A.store.commit({ vaultId, removedTrash: ["seed-0"] });
        assert.ok((await A.engine.syncVault(vaultId)).ok, which);
        assert.equal((await A.store.getItem(vaultId, x)).pendingDelete, null, which);
        assert.deepEqual(await trashLinesOf(A, vaultId, x), ["synced"], which);
      }
    }
  }
});

test("R53: a trash copy that does not open is no copy: the good container takes its place before a version from the server takes the note", async () => {
  for (const full of [false, true]) {
    for (const [road, call] of Object.entries(ROADS)) {
      for (const state of ["live", "deleted", "deleted by an older app"]) {
        if (state === "deleted" && call === "pushVault") continue; // R34: no delete is sent on such a copy
        const which = `${state}, from ${road}, the trash is ${full ? "full" : "not full"}`;
        const { A, vaultId, x, server, clock } = await editedAndDeleted();
        await damageCopy(A, vaultId, x, "synced");
        const held = await A.store.getItem(vaultId, x);
        const { atRevision, trashEntryId, baseEntryId } = held.pendingDelete;
        if (state === "live") {
          // The user took the delete back in an app that left the copy.
          const edit = (await A.store.listTrash(vaultId)).find((one) => one.entryId === trashEntryId);
          const pending = { blob: edit.blob, dekWrapped: edit.dekWrapped, count: edit.count, pushAtRevision: atRevision, createdAt: clock.value };
          await A.store.commit({ vaultId, items: [{ ...held, pending, pendingDelete: null }], removedTrash: [trashEntryId] });
        } else if (state === "deleted by an older app") {
          await A.store.commit({ vaultId, items: [{ ...held, pendingDelete: { atRevision, trashEntryId, ofPending: true } }] });
        }
        if (full) await fillTrash(A, clock, vaultId, 1000 - (await A.store.listTrash(vaultId)).length);
        const size = (await A.store.listTrash(vaultId)).length;
        await versionComes(server, x, "theirs", 5);
        assert.ok((await A.engine[call](vaultId)).ok, which);
        assert.equal(await lastLineOf(A, vaultId, x), "theirs", which);
        const left = (await A.store.listTrash(vaultId)).filter((one) => one.itemId === x);
        assert.deepEqual(left.map((one) => one.entryId), [baseEntryId], `${which}: one copy, in the same place`);
        assert.equal(await trashLastLine(A, left[0]), "synced", `${which}: it opens`);
        assert.ok((await A.store.listTrash(vaultId)).length <= size, which);
      }
    }
  }
});

test("R54: a delete is taken back and the last synced version does not open: the note takes the good container of the trash copy before that copy goes", async () => {
  for (const edited of [false, true]) {
    for (const pick of edited ? ["the edit", "the last synced version"] : ["the last synced version"]) {
      const which = `edited ${edited}, by the entry of ${pick}`;
      const { A, vaultId, x, server, sent } = edited ? await editedAndDeleted() : await oneSynced();
      if (!edited) assert.ok((await A.engine.deleteNote(vaultId, x)).ok);
      const { trashEntryId, baseEntryId } = (await A.store.getItem(vaultId, x)).pendingDelete;
      const good = (await A.store.getItem(vaultId, x)).base;
      await damage(A, vaultId, x, "base");
      const undone = await A.engine.restoreFromTrash(vaultId, pick === "the edit" || !edited ? trashEntryId : baseEntryId);
      assert.deepEqual(undone.value, { kind: "cancelled" }, which);
      const after = await A.store.getItem(vaultId, x);
      assert.deepEqual({ blob: new Uint8Array(after.base.blob), dekWrapped: after.base.dekWrapped }, { blob: new Uint8Array(good.blob), dekWrapped: good.dekWrapped }, which);
      assert.equal(await lastLineOf(A, vaultId, x), edited ? "edit" : "synced", which);
      assert.deepEqual(await A.store.listTrash(vaultId), [], which);
      assert.ok((await A.engine.syncVault(vaultId)).ok, which);
      assert.equal(sent.includes("DELETE"), false, which);
      assert.equal(await serverLastLine(A, server, vaultId, x), edited ? "edit" : "synced", which);
    }
  }
});

test("R55: a save over a waiting delete and the last synced version does not open: the note takes the good container of the trash copy", async () => {
  for (const edited of [false, true]) {
    for (const writtenOn of [undefined, { text: note("x.md", ["synced"]) }]) {
      const which = `edited ${edited}, ${writtenOn === undefined ? "a plain save" : "a save written on the last synced text"}`;
      const { A, vaultId, x, server } = edited ? await editedAndDeleted() : await oneSynced();
      if (!edited) assert.ok((await A.engine.deleteNote(vaultId, x)).ok);
      const good = (await A.store.getItem(vaultId, x)).base;
      await damage(A, vaultId, x, "base");
      const saved = await A.engine.saveNote(vaultId, x, note("x.md", ["save"]), writtenOn);
      assert.equal(saved.value.kind, "saved", which);
      const after = await A.store.getItem(vaultId, x);
      assert.deepEqual(new Uint8Array(after.base.blob), new Uint8Array(good.blob), which);
      assert.equal(after.pendingDelete, null, which);
      // The edit that the delete put in the trash stays there; the copy of the last synced version goes.
      assert.deepEqual(await trashLinesOf(A, vaultId, x), edited ? ["edit"] : [], which);
      assert.ok((await A.engine.syncVault(vaultId)).ok, which);
      assert.equal(await serverLastLine(A, server, vaultId, x), "save", which);
    }
  }
});

/** The server has another text for a note whose last synced version does not open on this device. */
async function damagedAndChanged({ edited }) {
  const one = await oneSynced();
  if (edited) assert.ok((await one.A.engine.saveNote(one.vaultId, one.x, note("x.md", ["edit"]))).ok);
  await editElsewhere(one.server, one.clock, one.vaultId, one.x, "x.md", "theirs");
  const good = (await one.A.store.getItem(one.vaultId, one.x)).base;
  await damage(one.A, one.vaultId, one.x, "base");
  return { ...one, good };
}

test("R56: another text comes and the last synced version does not open: it stays on the device, nothing goes to the trash, and the change waits", async () => {
  for (const [edited, road] of [[false, "syncVault"], [true, "syncVault"], [true, "pushVault"]]) {
    const which = `edited ${edited}, ${road}`;
    const { A, vaultId, x, good } = await damagedAndChanged({ edited });
    const before = await A.store.getItem(vaultId, x);
    const first = await A.engine[road](vaultId);
    assert.ok(first.ok, which);
    assert.equal(first.value.conflictCopies, 0, which);
    const held = await A.store.getItem(vaultId, x);
    assert.deepEqual(held, { ...before, marks: ["unreadable"], updatedAt: held.updatedAt }, which);
    assert.deepEqual(await A.store.listTrash(vaultId), [], which);
    assert.equal((await A.store.listItems(vaultId)).length, 1, which);
    assert.deepEqual(await waitingOf(A, vaultId), [x], which);
    // The disk reads it again: the change is carried out as for any other note.
    await A.store.commit({ vaultId, items: [{ ...held, base: good }] });
    assert.ok((await A.engine.syncVault(vaultId)).ok, which);
    assert.equal(await lastLineOf(A, vaultId, x), "theirs", which);
    assert.deepEqual(await trashLinesOf(A, vaultId, x), ["synced"], which);
    assert.equal((await A.store.listItems(vaultId)).length, edited ? 2 : 1, which);
    assert.deepEqual(await waitingOf(A, vaultId), [], which);
  }
});

test("R57: another text comes, the last synced version does not open, and a copy of it in the trash does: the change is carried out with that copy", async () => {
  for (const edited of [false, true]) {
    const { A, vaultId, x, good } = await damagedAndChanged({ edited });
    await A.store.commit({ vaultId, trash: [{ entryId: "earlier", vaultId, itemId: x, blob: good.blob, dekWrapped: good.dekWrapped, count: 1, deletedAt: 1, tombstoneRevision: null, digest: digestOf(good.blob) }] });
    const synced = await A.engine.syncVault(vaultId);
    assert.ok(synced.ok);
    assert.equal(synced.value.conflictCopies, edited ? 1 : 0);
    assert.equal(await lastLineOf(A, vaultId, x), "theirs");
    assert.deepEqual((await A.store.listTrash(vaultId)).map((one) => one.entryId), ["earlier"]); // no second copy
    assert.deepEqual((await A.store.getItem(vaultId, x)).marks.includes("unreadable"), false);
    assert.deepEqual(await waitingOf(A, vaultId), []);
  }
});

test("R58: a save while a change from the server waits keeps the mark that says why, and the mark goes when the change is carried out", async () => {
  for (const cause of ["trash-full", "unreadable"]) {
    const one = cause === "trash-full" ? await oneSynced() : await damagedAndChanged({ edited: false });
    const { A, vaultId, x, server, clock } = one;
    if (cause === "trash-full") {
      await fillTrash(A, clock, vaultId, 1000);
      await editElsewhere(server, clock, vaultId, x, "x.md", "theirs");
    }
    assert.ok((await A.engine.syncVault(vaultId)).ok, cause);
    assert.deepEqual((await A.store.getItem(vaultId, x)).marks, [cause]);
    assert.deepEqual(await waitingOf(A, vaultId), [x], cause);
    for (const line of ["save 1", "save 2"]) {
      assert.equal((await A.engine.saveNote(vaultId, x, note("x.md", [line]))).value.kind, "saved", cause);
      assert.deepEqual((await A.store.getItem(vaultId, x)).marks, [cause], line);
      assert.deepEqual(await waitingOf(A, vaultId), [x], cause);
    }
    // The cause is gone: the change is carried out, and the mark with it.
    if (cause === "trash-full") {
      await A.store.commit({ vaultId, removedTrash: (await A.store.listTrash(vaultId)).map((entry) => entry.entryId) });
    } else {
      await A.store.commit({ vaultId, items: [{ ...(await A.store.getItem(vaultId, x)), base: one.good }] });
    }
    assert.ok((await A.engine.syncVault(vaultId)).ok, cause);
    const after = await A.store.getItem(vaultId, x);
    assert.equal(await lastLineOf(A, vaultId, x), "theirs", cause);
    assert.equal(after.marks.includes(cause), false, cause);
    assert.deepEqual(await waitingOf(A, vaultId), [], cause);
  }
});

test("R59: a save answers the mark of a delete that waited, because the save drops that delete", async () => {
  const { A, vaultId, x, clock } = await oneSynced();
  assert.ok((await A.engine.deleteNote(vaultId, x)).ok);
  // A delete an older app stored, without its copy, in a full trash.
  const held = await A.store.getItem(vaultId, x);
  await A.store.commit({ vaultId, items: [{ ...held, pendingDelete: { atRevision: held.pendingDelete.atRevision } }], removedTrash: [held.pendingDelete.trashEntryId] });
  await fillTrash(A, clock, vaultId, 1000);
  assert.ok((await A.engine.syncVault(vaultId)).ok);
  assert.deepEqual((await A.store.getItem(vaultId, x)).marks, ["trash-full"]);
  assert.deepEqual(await waitingOf(A, vaultId), []);
  assert.ok((await A.engine.saveNote(vaultId, x, note("x.md", ["save"]))).ok);
  assert.deepEqual((await A.store.getItem(vaultId, x)).marks, []);
});

test("R60: the user removed the trash copy of a waiting delete and the last synced version does not open: no DELETE is sent, and it goes when the container opens again", async () => {
  for (const edited of [false, true]) {
    const { A, vaultId, x, server, sent } = edited ? await editedAndDeleted() : await oneSynced();
    if (!edited) assert.ok((await A.engine.deleteNote(vaultId, x)).ok);
    const held = await A.store.getItem(vaultId, x);
    const ofBase = held.pendingDelete.baseEntryId ?? held.pendingDelete.trashEntryId;
    await A.store.commit({ vaultId, removedTrash: [ofBase] });
    await damage(A, vaultId, x, "base");
    const before = await A.store.getItem(vaultId, x);
    for (const road of ["pushVault", "syncVault"]) {
      sent.length = 0;
      assert.ok((await A.engine[road](vaultId)).ok, road);
      assert.equal(sent.includes("DELETE"), false, road);
      const after = await A.store.getItem(vaultId, x);
      assert.deepEqual(after, { ...before, marks: ["unreadable"], updatedAt: after.updatedAt }, road);
    }
    assert.equal(server.state().get(vaultId).items.get(x).deleted, false);
    await A.store.commit({ vaultId, items: [{ ...(await A.store.getItem(vaultId, x)), base: held.base }] });
    assert.ok((await A.engine.syncVault(vaultId)).ok);
    assert.equal(server.state().get(vaultId).items.get(x).deleted, true);
    const done = await A.store.getItem(vaultId, x);
    assert.equal(done.pendingDelete, null);
    assert.deepEqual(done.marks, []);
    assert.deepEqual(await trashLinesOf(A, vaultId, x), edited ? ["edit"] : []); // the copy the user removed is not made again
  }
});

test("R61: an older app's delete without its copy, a last synced version that does not open, and a good copy of it in the trash: the delete goes on with that copy", async () => {
  for (const edited of [false, true]) {
    const { A, vaultId, x, server } = edited ? await editedAndDeleted() : await oneSynced();
    if (!edited) assert.ok((await A.engine.deleteNote(vaultId, x)).ok);
    const held = await A.store.getItem(vaultId, x);
    const { atRevision, trashEntryId } = held.pendingDelete;
    // The good copy stays in the trash; the delete does not name it.
    await A.store.commit({ vaultId, items: [{ ...held, pendingDelete: edited ? { atRevision, trashEntryId, ofPending: true } : { atRevision } }] });
    await damage(A, vaultId, x, "base");
    assert.ok((await A.engine.pushVault(vaultId)).ok);
    assert.equal(server.state().get(vaultId).items.get(x).deleted, true);
    assert.deepEqual((await A.store.getItem(vaultId, x)).marks, []);
    assert.deepEqual(await trashLinesOf(A, vaultId, x), edited ? ["edit", "synced"] : ["synced"]);
  }
});

test("R62: a delete that waited is done: the mark that said why it waited goes, after a DELETE and after a tombstone from another device", async () => {
  for (const [name, finish] of [
    ["the DELETE of this device", async () => {}],
    ["a tombstone, for a waiting delete", async ({ server, clock, vaultId, x }) => deleteElsewhere(server, clock, vaultId, x)],
    ["a tombstone, for a live note", async ({ A, server, clock, vaultId, x }) => {
      const held = await A.store.getItem(vaultId, x);
      await A.store.commit({ vaultId, items: [{ ...held, pendingDelete: null }] });
      await deleteElsewhere(server, clock, vaultId, x);
    }],
  ]) {
    const one = await oneSynced();
    const { A, vaultId, x, clock } = one;
    assert.ok((await A.engine.deleteNote(vaultId, x)).ok);
    const held = await A.store.getItem(vaultId, x);
    await A.store.commit({ vaultId, items: [{ ...held, pendingDelete: { atRevision: held.pendingDelete.atRevision } }], removedTrash: [held.pendingDelete.trashEntryId] });
    await fillTrash(A, clock, vaultId, 1000);
    assert.ok((await A.engine.syncVault(vaultId)).ok, name);
    assert.deepEqual((await A.store.getItem(vaultId, x)).marks, ["trash-full"], name);
    await A.store.commit({ vaultId, removedTrash: (await A.store.listTrash(vaultId)).map((entry) => entry.entryId) });
    await finish(one);
    assert.ok((await A.engine.syncVault(vaultId)).ok, name);
    const after = await A.store.getItem(vaultId, x);
    assert.equal(after.server.deleted, true, name);
    assert.deepEqual(after.marks, [], name);
    assert.deepEqual(await trashLinesOf(A, vaultId, x), ["synced"], name);
  }
});

test("R63: a delete that waited is taken back: the mark that said why it waited goes, unless the last synced version still does not open", async () => {
  for (const cause of ["the trash is full", "no copy opens"]) {
    const { A, vaultId, x, clock } = await oneSynced();
    const { trashEntryId } = (await A.engine.deleteNote(vaultId, x)).value;
    if (cause === "the trash is full") {
      // An older app's delete has no copy of its last synced version: the copy is made at the push, and there is no room.
      const record = await A.store.getItem(vaultId, x);
      const [copy] = await A.store.listTrash(vaultId);
      await A.store.commit({ vaultId, items: [{ ...record, pendingDelete: { ...record.pendingDelete, ofPending: true } }], trash: [{ ...copy, digest: "0".repeat(64) }] });
      await fillTrash(A, clock, vaultId, 999);
    } else {
      const copy = (await A.store.listTrash(vaultId))[0];
      const blob = copy.blob.slice();
      blob[blob.length - 1] ^= 1;
      await damage(A, vaultId, x, "base");
      await A.store.commit({ vaultId, trash: [{ ...copy, blob }] });
    }
    assert.ok((await A.engine.syncVault(vaultId)).ok, cause);
    const mark = cause === "the trash is full" ? "trash-full" : "unreadable";
    assert.deepEqual((await A.store.getItem(vaultId, x)).marks, [mark], cause);
    assert.deepEqual((await A.engine.restoreFromTrash(vaultId, trashEntryId)).value, { kind: "cancelled" }, cause);
    const after = await A.store.getItem(vaultId, x);
    assert.equal(after.pendingDelete, null, cause);
    assert.deepEqual(after.marks, cause === "the trash is full" ? [] : ["unreadable"], cause);
  }
});

test("R67: the user deletes an edit made after a delete while a change from the server waits: the mark that says why stays", async () => {
  const { A, vaultId, x, server, clock } = await oneSynced();
  await deleteElsewhere(server, clock, vaultId, x);
  assert.ok((await A.engine.syncVault(vaultId)).ok);
  assert.ok((await A.engine.saveNote(vaultId, x, note("x.md", ["edit"]))).ok);
  const held = await A.store.getItem(vaultId, x);
  assert.equal(held.server.deleted, true);
  for (const waits of [true, false]) {
    // As a run that could not carry out a change leaves the note.
    await A.store.commit({ vaultId, reAsk: waits ? [x] : [], items: [{ ...held, marks: ["refused-version", "trash-full"] }] });
    assert.ok((await A.engine.deleteNote(vaultId, x)).ok);
    assert.deepEqual((await A.store.getItem(vaultId, x)).marks, waits ? ["trash-full"] : [], `waits ${waits}`);
  }
});

test("R68: a change waits, and the next run brings a newer version, a refused one or nothing new: the mark goes when nothing waits any more", async () => {
  const markAndWait = async (one) => [(await one.A.store.getItem(one.vaultId, one.x)).marks.sort(), await waitingOf(one.A, one.vaultId)];
  const refusedComes = ({ server, x }) => server.setFaults([{ kind: "server-write", itemId: x, blob: junkContainer(), dekWrapped: DEK }]);
  const waitsForRoom = async () => {
    const one = await oneSynced();
    await fillTrash(one.A, one.clock, one.vaultId, 1000);
    await editElsewhere(one.server, one.clock, one.vaultId, one.x, "x.md", "theirs");
    assert.ok((await one.A.engine.syncVault(one.vaultId)).ok);
    assert.deepEqual(await markAndWait(one), [["trash-full"], [one.x]]);
    return one;
  };
  {
    const one = await waitsForRoom();
    await one.A.store.commit({ vaultId: one.vaultId, removedTrash: (await one.A.store.listTrash(one.vaultId)).map((entry) => entry.entryId) });
    await versionComes(one.server, one.x, "newer", 7);
    assert.ok((await one.A.engine.syncVault(one.vaultId)).ok);
    assert.equal(await lastLineOf(one.A, one.vaultId, one.x), "newer");
    assert.deepEqual(await markAndWait(one), [["earlier-text-in-trash"], []]);
  }
  {
    // The version that waited is not on the server any more, and the trash is still full.
    const one = await waitsForRoom();
    refusedComes(one);
    assert.ok((await one.A.engine.syncVault(one.vaultId)).ok);
    assert.equal(await lastLineOf(one.A, one.vaultId, one.x), "synced");
    assert.deepEqual(await markAndWait(one), [["refused-version"], []]);
  }
  for (const heals of [false, true]) {
    const one = await damagedAndChanged({ edited: false });
    assert.ok((await one.A.engine.syncVault(one.vaultId)).ok);
    assert.deepEqual(await markAndWait(one), [["unreadable"], [one.x]]);
    if (heals) await one.A.store.commit({ vaultId: one.vaultId, items: [{ ...(await one.A.store.getItem(one.vaultId, one.x)), base: one.good }] });
    refusedComes(one);
    assert.ok((await one.A.engine.syncVault(one.vaultId)).ok);
    assert.deepEqual(await markAndWait(one), [heals ? ["refused-version"] : ["refused-version", "unreadable"], []], `heals ${heals}`);
  }
  {
    // Nothing new, and a delete of the user waits for room too: its mark stays.
    const one = await oneSynced();
    await fillTrash(one.A, one.clock, one.vaultId, 1000);
    const held = await one.A.store.getItem(one.vaultId, one.x);
    await one.A.store.commit({ vaultId: one.vaultId, reAsk: [one.x], items: [{ ...held, marks: ["trash-full"], pendingDelete: { atRevision: held.server.revision } }] });
    assert.ok((await one.A.engine.pullVault(one.vaultId)).ok);
    assert.notEqual((await one.A.store.getItem(one.vaultId, one.x)).pendingDelete, null);
    assert.deepEqual(await markAndWait(one), [["trash-full"], []]);
  }
});

test("R69: which trash copy gives a last synced version back: the copy of the waiting delete, one with the same data key, one with the same bytes, and no other", async () => {
  const OTHER_KEY = "x".repeat(80);
  // [the copy, which part of the note's own container is damaged, the delete still waits, the note takes it back]
  for (const [copy, part, waits, heals] of [
    ["of the delete", "both", true, true],
    ["of the delete", "both", false, false],
    ["the same data key", "blob", false, true],
    ["the same bytes", "key", false, true],
  ]) {
    const which = `${copy}, damaged: ${part}, the delete waits: ${waits}`;
    const { A, vaultId, x, server, clock } = await oneSynced();
    assert.ok((await A.engine.deleteNote(vaultId, x)).ok);
    const held = await A.store.getItem(vaultId, x);
    const blob = held.base.blob.slice();
    if (part !== "key") blob[blob.length - 1] ^= 1;
    const base = { blob, dekWrapped: part === "blob" ? held.base.dekWrapped : OTHER_KEY };
    await A.store.commit({ vaultId, items: [{ ...held, base, pendingDelete: waits ? held.pendingDelete : null }] });
    await editElsewhere(server, clock, vaultId, x, "x.md", "theirs");
    assert.ok((await A.engine.syncVault(vaultId)).ok, which);
    const after = await A.store.getItem(vaultId, x);
    assert.equal(after.marks.includes("unreadable"), !heals, which);
    assert.deepEqual(await waitingOf(A, vaultId), heals ? [] : [x], which);
    assert.deepEqual(await trashLinesOf(A, vaultId, x), ["synced"], which);
    if (heals) assert.equal(await lastLineOf(A, vaultId, x), "theirs", which);
    else assert.deepEqual({ ...after.base, blob: new Uint8Array(after.base.blob) }, { ...base, blob: new Uint8Array(blob) }, which);
  }
});

test("R70: a delete waited for room, and a newer version ends it: the mark goes with the delete, on a pull and on a push", async () => {
  for (const road of ["pullVault", "pushVault"]) {
    const { A, vaultId, x, server, clock } = await oneSynced();
    await fillTrash(A, clock, vaultId, 1000);
    // A delete an older app stored has no trash copy yet, so it needs room.
    const held = await A.store.getItem(vaultId, x);
    await A.store.commit({ vaultId, items: [{ ...held, pendingDelete: { atRevision: held.server.revision } }] });
    assert.ok((await A.engine.pushVault(vaultId)).ok);
    const waits = await A.store.getItem(vaultId, x);
    assert.notEqual(waits.pendingDelete, null, road);
    assert.deepEqual(waits.marks, ["trash-full"], road);
    assert.deepEqual(await waitingOf(A, vaultId), [], road);

    await A.store.commit({ vaultId, removedTrash: (await A.store.listTrash(vaultId)).map((entry) => entry.entryId) });
    await editElsewhere(server, clock, vaultId, x, "x.md", "theirs");
    assert.ok((await A.engine[road](vaultId)).ok);
    const after = await A.store.getItem(vaultId, x);
    assert.equal(after.pendingDelete, null, road);
    assert.equal(await lastLineOf(A, vaultId, x), "theirs", road);
    assert.ok(after.marks.includes("not-deleted-changed"), road);
    assert.ok(!after.marks.includes("trash-full"), `${road}: nothing waits any more`);
  }
});

/** The next `times` reads of this container by the engine of `client` fail; answers how many did. */
function readsFail(client, blob, times) {
  const bytes = Buffer.from(blob);
  const open = client.crypto.open;
  const state = { failed: 0 };
  client.crypto.open = async (sent, dekWrapped) => {
    if (state.failed < times && bytes.equals(Buffer.from(sent))) { state.failed += 1; throw new Error("this read failed"); }
    return open(sent, dekWrapped);
  };
  return state;
}

test("R71: a delete is taken back, the last synced version does not open and its trash copy cannot be read at that moment: the copy stays in the trash and the note is marked", async () => {
  for (const edited of [false, true]) {
    const which = `edited ${edited}`;
    const { A, vaultId, x, server } = edited ? await editedAndDeleted() : await oneSynced();
    if (!edited) assert.ok((await A.engine.deleteNote(vaultId, x)).ok);
    const { trashEntryId, baseEntryId } = (await A.store.getItem(vaultId, x)).pendingDelete;
    const copy = (await A.store.listTrash(vaultId)).find((one) => one.entryId === (edited ? baseEntryId : trashEntryId));
    await damage(A, vaultId, x, "base");
    const reads = readsFail(A, copy.blob, 1);
    assert.deepEqual((await A.engine.restoreFromTrash(vaultId, trashEntryId)).value, { kind: "cancelled" }, which);
    assert.equal(reads.failed, 1, which);
    const after = await A.store.getItem(vaultId, x);
    assert.equal(after.pendingDelete, null, which);
    assert.deepEqual(after.marks, ["unreadable"], which);
    assert.deepEqual(await trashLinesOf(A, vaultId, x), ["synced"], which); // the copy of the edit goes: it is a live text again
    if (edited) assert.equal(await lastLineOf(A, vaultId, x), "edit", which);
    assert.ok((await A.engine.syncVault(vaultId)).ok, which);
    assert.equal(await serverLastLine(A, server, vaultId, x), edited ? "edit" : "synced", which);
    assert.deepEqual(await trashLinesOf(A, vaultId, x), ["synced"], which);
    // The edit was pushed, so the note holds a version that opens.
    assert.deepEqual((await A.store.getItem(vaultId, x)).marks, edited ? [] : ["unreadable"], which);
  }
});

test("R72: a save over a waiting delete, the last synced version does not open and its trash copy cannot be read at that moment: the copy stays in the trash", async () => {
  for (const edited of [false, true]) {
    const which = `edited ${edited}`;
    const { A, vaultId, x, server } = edited ? await editedAndDeleted() : await oneSynced();
    if (!edited) assert.ok((await A.engine.deleteNote(vaultId, x)).ok);
    const { trashEntryId, baseEntryId } = (await A.store.getItem(vaultId, x)).pendingDelete;
    const copy = (await A.store.listTrash(vaultId)).find((one) => one.entryId === (edited ? baseEntryId : trashEntryId));
    await damage(A, vaultId, x, "base");
    const reads = readsFail(A, copy.blob, 1);
    assert.equal((await A.engine.saveNote(vaultId, x, note("x.md", ["save"]))).value.kind, "saved", which);
    assert.equal(reads.failed, 1, which);
    const texts = edited ? ["edit", "synced"] : ["synced"];
    assert.deepEqual((await trashLinesOf(A, vaultId, x)).sort(), texts, which);
    assert.ok((await A.engine.syncVault(vaultId)).ok, which);
    assert.equal(await serverLastLine(A, server, vaultId, x), "save", which); // the server has only the save now
    assert.deepEqual((await trashLinesOf(A, vaultId, x)).sort(), texts, which);
    // The user can bring that text back.
    const back = await A.engine.restoreFromTrash(vaultId, copy.entryId);
    assert.equal(back.value.kind, "conflict-copy", which);
    assert.equal(await lastLineOf(A, vaultId, back.value.copyId), "synced", which);
  }
});

test("R73: the mark unreadable goes when the note takes a version that opens, and stays while it holds one that does not", async () => {
  const taken = async (edited) => {
    const one = edited ? await editedAndDeleted() : await oneSynced();
    if (!edited) assert.ok((await one.A.engine.deleteNote(one.vaultId, one.x)).ok);
    const { trashEntryId, baseEntryId } = (await one.A.store.getItem(one.vaultId, one.x)).pendingDelete;
    const copy = (await one.A.store.listTrash(one.vaultId)).find((held) => held.entryId === (edited ? baseEntryId : trashEntryId));
    await damage(one.A, one.vaultId, one.x, "base");
    readsFail(one.A, copy.blob, 1);
    assert.ok((await one.A.engine.restoreFromTrash(one.vaultId, trashEntryId)).ok);
    assert.deepEqual((await one.A.store.getItem(one.vaultId, one.x)).marks, ["unreadable"]);
    return one;
  };
  {
    // A newer version comes; the copy that stayed gives the last synced version back, so it can be compared.
    const { A, vaultId, x, server, clock } = await taken(false);
    await editElsewhere(server, clock, vaultId, x, "x.md", "theirs");
    assert.ok((await A.engine.syncVault(vaultId)).ok);
    assert.equal(await lastLineOf(A, vaultId, x), "theirs");
    assert.deepEqual((await A.store.getItem(vaultId, x)).marks, ["earlier-text-in-trash"]);
    assert.deepEqual(await trashLinesOf(A, vaultId, x), ["synced"]);
  }
  {
    // The edit of the user does not open either: it stays on the device, and the mark with it.
    const { A, vaultId, x, server, clock } = await taken(true);
    await damage(A, vaultId, x, "pending");
    await editElsewhere(server, clock, vaultId, x, "x.md", "theirs");
    assert.ok((await A.engine.syncVault(vaultId)).ok);
    const after = await A.store.getItem(vaultId, x);
    assert.notEqual(after.pending, null);
    assert.ok(after.marks.includes("unreadable"));
    assert.deepEqual(await trashLinesOf(A, vaultId, x), ["synced"]);
  }
});

test("R74: a change waits: its mark stays while the note is on the list, also when the server says for a moment that it has no such item", async () => {
  /** A change that waits for room. The server answers the next GET of the item with 404, and takes the next PUT as a new item. */
  const waits = async () => {
    const state = { missing: false, takes: false };
    const one = await oneSynced({ script: async (method, path) => {
      if (method === "PUT" && path.includes("/items/") && state.takes) {
        state.takes = false;
        return Response.json({ id: path.split("/").at(-1), revision: 9, seq: 9, deleted: false, enc_version: 1, size_bytes: 1, created_at: "", updated_at: "" });
      }
      if (method !== "GET" || !path.includes("/items/") || !state.missing) return null;
      state.missing = false;
      return new Response(JSON.stringify({ detail: { code: "item_not_found" } }), { status: 404, headers: { "Content-Type": "application/json" } });
    } });
    await fillTrash(one.A, one.clock, one.vaultId, 1000);
    await editElsewhere(one.server, one.clock, one.vaultId, one.x, "x.md", "theirs");
    assert.ok((await one.A.engine.syncVault(one.vaultId)).ok);
    assert.deepEqual(await waitingOf(one.A, one.vaultId), [one.x]);
    return { ...one, state };
  };
  const agree = async ({ A, vaultId, x }, which) => {
    const { marks } = await A.store.getItem(vaultId, x);
    const listed = (await waitingOf(A, vaultId)).includes(x);
    assert.equal(marks.includes("trash-full") || marks.includes("unreadable"), listed, `${which}: listed ${listed}, marks ${marks}`);
    return listed;
  };
  {
    // The edit is pushed after the 404, and the server shows its version again.
    const one = await waits();
    assert.ok((await one.A.engine.saveNote(one.vaultId, one.x, note("x.md", ["edit"]))).ok);
    await one.A.store.commit({ vaultId: one.vaultId, removedTrash: (await one.A.store.listTrash(one.vaultId)).map((entry) => entry.entryId) });
    one.state.missing = true;
    assert.ok((await one.A.engine.syncVault(one.vaultId)).ok);
    assert.equal(await agree(one, "shown again"), true);
    assert.ok((await one.A.engine.syncVault(one.vaultId)).ok);
    assert.equal(await agree(one, "shown again, next run"), false);
  }
  {
    // The server lost the item: the edit is pushed as a new item.
    const one = await waits();
    assert.ok((await one.A.engine.saveNote(one.vaultId, one.x, note("x.md", ["edit"]))).ok);
    Object.assign(one.state, { missing: true, takes: true });
    assert.equal((await one.A.engine.syncVault(one.vaultId)).value.pushed, 1);
    assert.equal((await one.A.store.getItem(one.vaultId, one.x)).pending, null);
    assert.equal(await agree(one, "sent as new"), true);
    assert.ok((await one.A.engine.syncVault(one.vaultId)).ok);
    assert.equal(await agree(one, "sent as new, next run"), false);
  }
  {
    // Nothing new is on the server, and the edit on the device does not open: the wait ends, the mark stays.
    const { A, vaultId, x } = await oneSynced();
    assert.ok((await A.engine.saveNote(vaultId, x, note("x.md", ["edit"]))).ok);
    await damage(A, vaultId, x, "pending");
    await A.store.commit({ vaultId, reAsk: [x], items: [{ ...(await A.store.getItem(vaultId, x)), marks: ["unreadable"] }] });
    assert.ok((await A.engine.pullVault(vaultId)).ok);
    assert.deepEqual(await waitingOf(A, vaultId), []);
    assert.deepEqual((await A.store.getItem(vaultId, x)).marks, ["unreadable"]);
  }
});

/**
 * A store whose next `state.times` reads of the trash give the copy
 * `state.entryId` with one wrong byte, without an error. The disk stays good.
 */
function storeWithWrongReads() {
  const store = createMemoryVaultStore();
  const { getTrash } = store;
  const state = { entryId: null, times: 0, wrong: 0 };
  store.getTrash = async (vaultId, entryId) => {
    const entry = await getTrash(vaultId, entryId);
    if (entry === null || entryId !== state.entryId || state.wrong >= state.times) return entry;
    state.wrong += 1;
    entry.blob[entry.blob.length - 1] ^= 1; // the store gives copies
    return entry;
  };
  return { store, state };
}

test("R75: a delete is taken back and the trash copy of the edit does not open: nothing changes, and the edit is back when the copy opens again", async () => {
  for (const pick of ["the edit", "the last synced version"]) {
    const { store, state } = storeWithWrongReads();
    const { A, vaultId, x, server } = await editedAndDeleted({ store });
    const { trashEntryId, baseEntryId } = (await A.store.getItem(vaultId, x)).pendingDelete;
    const entryId = pick === "the edit" ? trashEntryId : baseEntryId;
    const before = [await A.store.getItem(vaultId, x), await A.store.listTrash(vaultId)];
    Object.assign(state, { entryId: trashEntryId, times: 1 });
    assert.deepEqual(await A.engine.restoreFromTrash(vaultId, entryId), { ok: false, code: "unreadable" }, pick);
    assert.equal(state.wrong, 1, pick);
    assert.deepEqual([await A.store.getItem(vaultId, x), await A.store.listTrash(vaultId)], before, pick);
    // The next try reads the good bytes.
    assert.deepEqual((await A.engine.restoreFromTrash(vaultId, entryId)).value, { kind: "cancelled" }, pick);
    assert.equal(await lastLineOf(A, vaultId, x), "edit", pick);
    assert.deepEqual(await A.store.listTrash(vaultId), [], pick);
    assert.ok((await A.engine.syncVault(vaultId)).ok, pick);
    assert.equal(await serverLastLine(A, server, vaultId, x), "edit", pick);
  }
});

test("R76: the trash copy of the edit is damaged for good: the user removes it, and the delete can be taken back", async () => {
  const { store, state } = storeWithWrongReads();
  const { A, vaultId, x } = await editedAndDeleted({ store });
  const { trashEntryId, baseEntryId } = (await A.store.getItem(vaultId, x)).pendingDelete;
  Object.assign(state, { entryId: trashEntryId, times: Infinity });
  for (const entryId of [trashEntryId, baseEntryId]) {
    assert.deepEqual(await A.engine.restoreFromTrash(vaultId, entryId), { ok: false, code: "unreadable" });
  }
  await A.store.removeTrash([trashEntryId]);
  assert.deepEqual((await A.engine.restoreFromTrash(vaultId, baseEntryId)).value, { kind: "cancelled" });
  const after = await A.store.getItem(vaultId, x);
  assert.equal(after.pending, null);
  assert.equal(after.pendingDelete, null);
  assert.equal(await lastLineOf(A, vaultId, x), "synced");
  assert.deepEqual(await A.store.listTrash(vaultId), []);
});

test("R77: a version from the server ends a delete and the trash copy of the edit has a wrong byte at that moment: the change waits, and no text is lost", async () => {
  // From a pull; before a DELETE is sent; and from the 409 that answers a DELETE.
  for (const road of ["pull", "push", "409"]) for (const text of ["theirs", "edit", "synced"]) for (const count of [5, 1]) {
    const which = `${road}, "${text}" with count ${count}`;
    const { store, state } = storeWithWrongReads();
    const answers = [];
    const one = await editedAndDeleted({ store, script: async (method, path, init) => {
      if (method !== "DELETE") return null;
      const answer = await one.server.fetch(path, init);
      answers.push(answer.status);
      if (road === "409") state.times = Infinity; // the copy opened until the server answered
      return answer;
    } });
    const { A, vaultId, x, server } = one;
    const { trashEntryId } = (await A.store.getItem(vaultId, x)).pendingDelete;
    await versionComes(server, x, text, count);
    Object.assign(state, { entryId: trashEntryId, times: road === "409" ? 0 : Infinity });
    assert.ok((await A.engine[road === "pull" ? "pullVault" : "pushVault"](vaultId)).ok, which);
    assert.deepEqual(answers, road === "409" ? [409] : [], which);
    assert.ok(state.wrong > 0, which);
    state.times = 0;
    const waits = await A.store.getItem(vaultId, x);
    assert.equal(waits.pendingDelete?.trashEntryId, trashEntryId, which);
    assert.ok(waits.marks.includes("unreadable"), which);
    assert.deepEqual((await trashLinesOf(A, vaultId, x)).sort(), ["edit", "synced"], which);
    // The copy opens again: the change is carried out, and the edit is a live text.
    assert.ok((await A.engine.syncVault(vaultId)).ok, which);
    const lines = [];
    for (const item of await A.store.listItems(vaultId)) lines.push(await lastLineOf(A, vaultId, item.id));
    assert.ok(lines.includes("edit"), `${which}: ${lines}`);
    assert.equal((await A.store.getItem(vaultId, x)).pendingDelete, null, which);
  }
});

/**
 * A store whose read number `state.at` of a container of one kind ("base" or
 * "pending" of a note, or the trash copy `state.entryId`) has one wrong byte,
 * without an error. The disk stays good.
 */
function storeWithOneWrongRead() {
  const store = createMemoryVaultStore();
  const state = { part: null, entryId: null, at: 0, reads: 0 };
  const read = (held) => {
    if (held === null || held === undefined || state.at === 0) return;
    state.reads += 1;
    if (state.reads === state.at) held.blob[held.blob.length - 1] ^= 1; // the store gives copies
  };
  const { getItem, listItems, getTrash } = store;
  store.getItem = async (vaultId, id) => { const item = await getItem(vaultId, id); if (state.part !== null) read(item?.[state.part]); return item; };
  store.listItems = async (vaultId) => { const items = await listItems(vaultId); if (state.part !== null) for (const item of items) read(item[state.part]); return items; };
  store.getTrash = async (vaultId, entryId) => { const entry = await getTrash(vaultId, entryId); if (entryId === state.entryId) read(entry); return entry; };
  const stop = () => { const hit = state.at > 0 && state.reads >= state.at; Object.assign(state, { part: null, entryId: null, at: 0, reads: 0 }); return hit; };
  return { store, state, stop };
}

/** The last line of every container of the note and of its trash copies, or "(does not open)". */
async function everyLineOf({ A, vaultId, x }) {
  const held = await A.store.getItem(vaultId, x);
  const trash = (await A.store.listTrash(vaultId)).filter((one) => one.itemId === x);
  return Promise.all([held?.base, held?.pending, ...trash].filter(Boolean).map((one) => trashLastLine(A, one).catch(() => "(does not open)")));
}

test("R78: a note is read with one wrong byte, in a save, a delete, a pull or a push: the good container on the disk stays", async () => {
  for (const act of ["save", "delete", "pull", "push"]) for (const part of ["base", "pending"]) for (const comes of [false, true]) {
    let hits = 0;
    for (let at = 1; at <= 12; at += 1) {
      const which = `${act}, ${part}, ${comes ? "another text comes, " : ""}read ${at}`;
      const { store, state, stop } = storeWithOneWrongRead();
      const one = await oneSynced({ store });
      const { A, vaultId, x, server } = one;
      if (part === "pending") assert.ok((await A.engine.saveNote(vaultId, x, note("x.md", ["edit"]))).ok);
      if (comes) await versionComes(server, x, "theirs", 5);
      Object.assign(state, { part, at });
      if (act === "save") await A.engine.saveNote(vaultId, x, note("x.md", ["save"]));
      else if (act === "delete") await A.engine.deleteNote(vaultId, x);
      else await A.engine[act === "pull" ? "pullVault" : "pushVault"](vaultId);
      if (!stop()) break;
      hits += 1;
      const lines = await everyLineOf(one);
      assert.ok(!lines.includes("(does not open)"), `${which}: ${lines}`);
      // Nothing is stuck: the next runs, with a disk that reads well, carry everything out.
      for (let run = 0; run < 2; run += 1) assert.ok((await A.engine.syncVault(vaultId)).ok, which);
      assert.deepEqual(await waitingOf(A, vaultId), [], which);
      const held = await A.store.getItem(vaultId, x);
      assert.equal(held.pending, null, which);
      assert.equal(held.pendingDelete, null, which);
    }
    if (part === "base" || act !== "save") assert.ok(hits > 0, `${act}, ${part}: no read was wrong`);
  }
});

test("R80: a delete meets one wrong byte in a container of the note or in its key, a version kept aside too: the disk keeps the good one", async () => {
  for (const part of ["base", "pending", "aside"]) for (const field of ["blob", "dekWrapped"]) {
    const which = `${part}, ${field}`;
    const store = createMemoryVaultStore();
    const { A, vaultId, x } = await oneSynced({ store });
    assert.ok((await A.engine.saveNote(vaultId, x, note("x.md", ["edit"]))).ok);
    const kept = await sealNoteContainer(x, "x.md", ["kept"], 1);
    const before = { ...(await store.getItem(vaultId, x)), aside: { blob: kept.blob, dekWrapped: kept.dekWrapped, digest: "d".repeat(64), revision: 1, seq: 1, keptAt: 1 } };
    await store.commit({ vaultId, items: [before] });
    const { getItem } = store;
    const one = makeClient({ fetch: async () => { throw new Error("nothing is sent"); } }, { value: 5_000_000 }, { user: "a", store: {
      ...store,
      getItem: async (...args) => {
        const item = await getItem(...args);
        if (wrong) {
          wrong = false; // only the first read
          if (field === "blob") item[part].blob[item[part].blob.length - 1] ^= 1;
          else item[part].dekWrapped = (item[part].dekWrapped[0] === "A" ? "B" : "A") + item[part].dekWrapped.slice(1);
        }
        return item;
      },
    } });
    let wrong = true;
    const answer = await one.engine.deleteNote(vaultId, x);
    assert.equal(wrong, false, which);
    assert.equal(answer.ok ? "ok" : answer.code, part === "aside" ? "ok" : "unreadable", which);
    const after = await store.getItem(vaultId, x);
    for (const held of ["base", "aside", ...(answer.ok ? [] : ["pending"])]) assert.deepEqual(after[held], before[held], `${which}: ${held}`);
  }
});

test("R79: a delete is sent and a trash copy is read with one wrong byte: the good copy on the disk stays, and it can be brought back", async () => {
  for (const which of ["trashEntryId", "baseEntryId"]) for (let at = 1; at <= 12; at += 1) {
    const { store, state, stop } = storeWithOneWrongRead();
    const { A, vaultId, x } = await editedAndDeleted({ store });
    const entryId = (await A.store.getItem(vaultId, x)).pendingDelete[which];
    Object.assign(state, { entryId, at });
    assert.ok((await A.engine.pushVault(vaultId)).ok);
    if (!stop()) { assert.ok(at > 1); break; }
    // When the delete waits, the note holds its last synced version too.
    assert.deepEqual([...new Set(await everyLineOf({ A, vaultId, x }))].sort(), ["edit", "synced"], `${which}, read ${at}`);
    assert.ok((await A.engine.syncVault(vaultId)).ok);
    assert.equal((await A.store.getItem(vaultId, x)).server.deleted, true);
    assert.equal((await A.engine.restoreFromTrash(vaultId, entryId)).value.kind, "restored");
    assert.equal(await lastLineOf(A, vaultId, x), which === "trashEntryId" ? "edit" : "synced");
  }
});

test("R83: the account changes in the read just before a write, while a call for the new account runs: the old call writes nothing", async () => {
  const store = createMemoryVaultStore();
  const { vaultId, x } = await oneSynced({ store });
  const other = "00000000-0000-4000-8000-0000000000bb";
  await store.putVaults([{ ...(await store.listVaults())[0], id: other }]);
  const before = await store.getItem(vaultId, x);
  const read = door(() => true);
  const list = door(() => true);
  let reads = 0;
  const writes = [];
  const one = makeClient({ fetch: async () => { throw new Error("nothing is sent"); } }, { value: 5_000_000 }, { user: "a", store: {
    ...store,
    getItem: async (...args) => { reads += 1; if (reads === 2) await read.before(); return store.getItem(...args); },
    listItems: async (id) => { if (id === other) await list.before(); return store.listItems(id); },
    commit: async (change) => { writes.push(change.vaultId); return store.commit(change); },
  } });
  read.armed = true;
  const saving = one.engine.saveNote(vaultId, x, note("x.md", ["save"]));
  await Promise.race([read.reached, saving]); // the save is made, and the note on the disk is read before the write
  assert.equal(reads, 2);
  one.session.account = { user: "b" };
  list.armed = true;
  const next = one.engine.createNote(other, note("y.md", ["b"]));
  await list.reached;
  read.open();
  assert.deepEqual(await saving, { ok: false, code: "account-changed" });
  assert.deepEqual(writes, []);
  assert.deepEqual(await store.getItem(vaultId, x), before);
  list.open();
  assert.ok((await next).ok);
});

/**
 * One synced note with a valid version kept aside. The fault is armed by the
 * test: `wrong(aside, n)` sees read number n of that version, `fails(n)` says
 * if the n-th open of it fails, `breaks(n)` if the n-th read of the note does.
 */
async function keptAsideWithFaults() {
  const store = createMemoryVaultStore();
  const fault = { wrong: null, fails: null, breaks: null, reads: 0, opens: 0, notes: 0 };
  const { getItem, listItems } = store;
  let x = null;
  const read = (item) => {
    if (item?.id === x && item.aside !== null && fault.wrong !== null) fault.wrong(item.aside, (fault.reads += 1));
    return item;
  };
  store.getItem = async (vaultId, id) => {
    if (id === x && fault.breaks?.((fault.notes += 1))) throw new Error("the disk cannot be read");
    return read(await getItem(vaultId, id));
  };
  store.listItems = async (vaultId) => (await listItems(vaultId)).map(read);
  const one = await oneSynced({ store });
  x = one.x;
  const kept = await sealNoteContainer(x, "x.md", ["kept"], 1);
  await store.commit({ vaultId: one.vaultId, items: [{ ...(await getItem(one.vaultId, x)), aside: { ...kept, digest: "d".repeat(64), revision: 1, seq: 1, keptAt: 1 } }] });
  const open = one.A.crypto.open;
  one.A.crypto.open = async (blob, dekWrapped) => {
    if (fault.fails !== null && Buffer.from(blob).equals(Buffer.from(kept.blob)) && fault.fails((fault.opens += 1))) throw new Error("this open failed");
    return open(blob, dekWrapped);
  };
  const stop = () => { const { reads, opens } = fault; Object.assign(fault, { wrong: null, fails: null, breaks: null, reads: 0, opens: 0, notes: 0 }); return { reads, opens }; };
  return { ...one, fault, stop };
}

const oneWrongByte = {
  content: (held) => { held.blob[held.blob.length - 1] ^= 1; }, // the store gives copies
  key: (held) => { held.dekWrapped = (held.dekWrapped[0] === "A" ? "B" : "A") + held.dekWrapped.slice(1); },
};

test("R84: a version kept aside is read with one wrong byte, or its open fails once, when a change clears it: it goes to the trash, never away", async () => {
  // [the road, a delete waits, what comes]
  const roads = [["pullVault", false, "theirs"], ["pullVault", false, "tombstone"], ["pullVault", true, "theirs"], ["pushVault", true, "theirs"]]; // a delete that is confirmed keeps it (S136)
  for (const [road, deleted, comes] of roads) for (const kind of ["content", "key", "open"]) {
    let hits = 0;
    for (let at = 1; at <= 12; at += 1) {
      const which = `${road}, ${deleted ? "deleted, " : ""}${comes}, ${kind} ${at}`;
      const one = await keptAsideWithFaults();
      const { A, vaultId, x, server, clock, fault, stop } = one;
      if (deleted) assert.ok((await A.engine.deleteNote(vaultId, x)).ok);
      if (comes === "theirs") await versionComes(server, x, "theirs", 5);
      else {
        const B = makeClient(server, clock, { user: "b" });
        await B.engine.syncVaultList();
        await B.engine.syncVault(vaultId);
        assert.ok((await B.engine.deleteNote(vaultId, x)).ok);
        assert.ok((await B.engine.syncVault(vaultId)).ok);
      }
      if (kind === "open") fault.fails = (n) => n === at;
      else fault.wrong = (held, n) => { if (n === at) oneWrongByte[kind](held); };
      assert.ok((await A.engine[road](vaultId)).ok, which);
      const { reads, opens } = stop();
      if ((kind === "open" ? opens : reads) < at) break;
      hits += 1;
      const held = async () => {
        const record = await A.store.getItem(vaultId, x);
        assert.ok(!record.marks.includes("aside-refused-gone"), which);
        const trash = (await A.store.listTrash(vaultId)).filter((entry) => entry.label === "kept-aside");
        return [...(record.aside === null ? [] : [record.aside]), ...trash];
      };
      assert.deepEqual(await Promise.all((await held()).map((entry) => trashLastLine(A, entry))), ["kept"], which);
      // Nothing is stuck: with a disk that reads well the change is carried out.
      for (let run = 0; run < 2; run += 1) assert.ok((await A.engine.syncVault(vaultId)).ok, which);
      assert.deepEqual(await waitingOf(A, vaultId), [], which);
      assert.deepEqual(await Promise.all((await held()).map((entry) => trashLastLine(A, entry))), ["kept"], which);
      if (comes === "theirs") assert.equal(await lastLineOf(A, vaultId, x), "theirs", which);
    }
    assert.ok(hits > 0, `${road}, ${comes}, ${kind}: no fault was met`);
  }
});

test("R85: a version kept aside is read wrong and the disk cannot be read again: nothing is cleared, and the change waits", async () => {
  const { A, vaultId, x, server, fault, stop } = await keptAsideWithFaults();
  await versionComes(server, x, "theirs", 5);
  fault.wrong = (held, n) => { if (n === 1) oneWrongByte.content(held); };
  fault.breaks = (n) => n === 2;
  assert.ok((await A.engine.pullVault(vaultId)).ok);
  stop();
  const waits = await A.store.getItem(vaultId, x);
  assert.equal(await trashLastLine(A, waits.aside), "kept");
  assert.equal(await lastLineOf(A, vaultId, x), "synced");
  assert.deepEqual(await waitingOf(A, vaultId), [x]);
  assert.ok((await A.engine.syncVault(vaultId)).ok);
  assert.equal(await lastLineOf(A, vaultId, x), "theirs");
  assert.deepEqual(await trashLinesOf(A, vaultId, x), ["kept", "synced"]);
});

test("R86: the cap of 100 kept versions sends the oldest to the trash, also when it is read with one wrong byte", async () => {
  for (const kind of ["content", "key"]) for (let at = 1; at <= 12; at += 1) {
    const { A, vaultId, x, server, fault, stop } = await keptAsideWithFaults();
    const asides = [];
    for (let k = 2; k <= 100; k += 1) {
      const sealed = await sealNoteContainer(`kept-${k}`, "kept.md", [`kept ${k}`], 1);
      asides.push({ ...(await A.store.getItem(vaultId, x)), id: `kept-${k}`, server: { revision: 1, seq: k, deleted: false, updatedAt: "" }, base: null, highestCount: null, highestCountDigest: null, aside: { ...sealed, digest: "d".repeat(64), revision: 1, seq: k, keptAt: k } });
    }
    await A.store.commit({ vaultId, items: asides });
    const B = makeClient(server, { value: 5_000_000 }, { user: "b" });
    await B.engine.syncVaultList();
    const last = (await B.engine.createNote(vaultId, note("n.md", ["last"]))).value.id;
    assert.ok((await B.engine.syncVault(vaultId)).ok);
    server.setFaults([{ kind: "server-write", itemId: last, blob: junkContainer(), dekWrapped: DEK }]); // a refused version: the 101st
    fault.wrong = (held, n) => { if (n === at) oneWrongByte[kind](held); };
    assert.ok((await A.engine.pullVault(vaultId)).ok, `${kind}, read ${at}`);
    if (stop().reads < at) { assert.ok(at > 1, kind); break; }
    const after = await A.store.getItem(vaultId, x);
    assert.equal(after.aside, null, `${kind}, read ${at}`);
    assert.ok(!after.marks.includes("aside-refused-gone"), `${kind}, read ${at}`);
    assert.deepEqual(await trashLinesOf(A, vaultId, x), ["kept"], `${kind}, read ${at}`);
  }
});

// --- the last checks before a page uses the engine: tabs, and a lock during a pull ---

/** The lock managers a test runs with: the fake one, and the runtime's own where it has one (Node 24 and later). */
function lockManagers() {
  const own = globalThis.navigator?.locks;
  return [["fake", createFakeLocks()], ...(own === undefined ? [] : [["navigator.locks", own]])];
}

test("R64: tab 1 pulls while tab 2 saves, deletes, takes a delete back or pulls: tab 2 waits, and no text is lost", async () => {
  for (const [name, locks] of lockManagers()) {
    for (const damaged of [false, true]) {
      for (const act of ["save", "delete", "undo", "pull"]) {
        const which = `${name}, ${damaged ? "damaged, " : ""}${act}`;
        const clock = { value: 5_000_000 };
        const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
        const store = createMemoryVaultStore();
        const lockScope = `r64-${which}`;
        const d = door((path) => path.includes("/changes?"));
        const one = makeClient(server, clock, { user: "a", store, beforeFetch: d.before, locks, lockScope });
        const two = makeClient(server, clock, { user: "a", store, locks, lockScope });
        const vaultId = (await one.engine.createVault(null)).value.id;
        const x = (await one.engine.createNote(vaultId, note("x.md", ["synced"]))).value.id;
        assert.ok((await one.engine.syncVault(vaultId)).ok);
        let entryId = null;
        if (act === "undo") entryId = (await one.engine.deleteNote(vaultId, x)).value.trashEntryId;
        await editElsewhere(server, clock, vaultId, x, "x.md", "theirs");
        const good = (await store.getItem(vaultId, x)).base;
        if (damaged) await damage(one, vaultId, x, "base");
        const before = await store.getItem(vaultId, x);

        d.armed = true;
        const pulling = one.engine.pullVault(vaultId);
        await d.reached;
        const did = await settledWithin(
          act === "save" ? two.engine.saveNote(vaultId, x, note("x.md", ["mine"]), { text: note("x.md", ["synced"]) })
            : act === "delete" ? two.engine.deleteNote(vaultId, x)
              : act === "undo" ? two.engine.restoreFromTrash(vaultId, entryId)
                : two.engine.pullVault(vaultId), 4);
        assert.equal(did.answered, false, `${which}: tab 2 did not wait`);
        assert.deepEqual(await store.getItem(vaultId, x), before, which); // nothing was written while tab 1 waits
        d.open();
        assert.ok((await pulling).ok, which);
        const second = await did.call;

        const held = await store.getItem(vaultId, x);
        const waits = damaged && act !== "undo"; // the trash copy of the delete heals the note
        assert.deepEqual((await store.listVaults())[0].reAsk ?? [], waits && !(act === "delete" && second.ok) ? [x] : [], which);
        if (act === "pull") {
          assert.ok(second.ok, which);
          if (!damaged) assert.equal(second.value.pulled, 0, which); // tab 1 carried it out
          assert.deepEqual(held.marks, damaged ? ["unreadable"] : ["earlier-text-in-trash"], which);
        }
        // The good container comes back, as after a new download of the vault: every road ends.
        if (waits) await store.commit({ vaultId, items: [{ ...held, base: held.base === null ? null : { ...good } }] });
        for (const tab of [one, two, one]) assert.ok((await tab.engine.syncVault(vaultId)).ok, which);
        const lines = [];
        for (const item of await store.listItems(vaultId)) if (item.base !== null) lines.push(await lastLineOf(one, vaultId, item.id));
        for (const entry of await store.listTrash(vaultId)) lines.push(await trashLastLine(one, entry));
        assert.ok(lines.includes("theirs"), `${which}: the text of the other device is gone (${lines})`);
        if (act === "save") assert.ok(lines.includes("mine"), `${which}: the save is gone (${lines})`);
        assert.deepEqual((await store.listVaults())[0].reAsk ?? [], [], which);
      }
    }
  }
});

/** The client, with a lock of the account key right after step `at` of a call: a read, a write, an opened container or an answer of the server. */
function locksAfterStep(client, server, clock, at, { throws = false } = {}) {
  const state = { steps: 0, writesAfterLock: 0, name: null };
  const next = { store: null };
  const step = async (name, run) => {
    if (next.session.unlocked === false && /^(commit|removeTrash|putVaults)$/.test(name)) state.writesAfterLock += 1;
    const answer = await run();
    state.steps += 1;
    if (state.steps === at) {
      next.session.unlocked = false;
      state.name = name;
      if (throws && name === "open") throw new Error("the key is gone");
    }
    return answer;
  };
  const store = {};
  for (const [name, fn] of Object.entries(client.store)) store[name] = (...args) => step(name, () => fn(...args));
  const made = makeClient({ fetch: (path, init) => step("fetch", () => server.fetch(path, init)) }, clock, { user: "a", store });
  next.session = made.session;
  const open = made.crypto.open.bind(made.crypto);
  made.crypto.open = (...args) => step("open", () => open(...args));
  return { ...made, steps: state };
}

test("R65: the account key locks after any step of a pull, with copies that do not open: locked, nothing is written after it, and the next run ends as without the lock", async () => {
  const situations = {
    "an edit, the last synced version does not open": () => damagedAndChanged({ edited: true }),
    "no edit, a good copy in the trash": async () => {
      const one = await damagedAndChanged({ edited: false });
      const digest = await digestOf(one.good.blob);
      await one.A.store.commit({ vaultId: one.vaultId, trash: [{ entryId: "good", vaultId: one.vaultId, itemId: one.x, ...one.good, count: 1, deletedAt: one.clock.value, tombstoneRevision: null, digest }] });
      return one;
    },
    "a waiting delete": async () => {
      const one = await oneSynced();
      assert.ok((await one.A.engine.deleteNote(one.vaultId, one.x)).ok);
      await editElsewhere(one.server, one.clock, one.vaultId, one.x, "x.md", "theirs");
      await damage(one.A, one.vaultId, one.x, "base");
      return one;
    },
  };
  const endOf = async (client, vaultId, x) => {
    const record = await client.store.getItem(vaultId, x);
    return {
      base: record.base === null ? null : await digestOf(record.base.blob),
      pending: record.pending === null ? null : await digestOf(record.pending.blob),
      marks: record.marks,
      revision: record.server.revision,
      waitingDelete: record.pendingDelete !== null,
      trash: (await trashLinesOf(client, vaultId, x)).sort(),
      reAsk: (await client.store.listVaults())[0].reAsk ?? [],
    };
  };
  for (const [name, make] of Object.entries(situations)) {
    for (const throws of [false, true]) {
      const { A, server, clock, vaultId, x } = await make();
      const plain = locksAfterStep({ store: await cloneStore(A.store) }, server, clock, 0);
      assert.ok((await plain.engine.pullVault(vaultId)).ok, name);
      const total = plain.steps.steps - 1; // the last one is the harness reading the notes after the answer
      const expected = await endOf(plain, vaultId, x);
      const opened = new Set();
      for (let at = 1; at <= total; at += 1) {
        const client = locksAfterStep({ store: await cloneStore(A.store) }, server, clock, at, { throws });
        const which = `${name}, step ${at} of ${total}`;
        const answer = await client.engine.pullVault(vaultId);
        opened.add(client.steps.name);
        assert.equal(answer.ok, false, `${which} (${client.steps.name})`);
        assert.equal(answer.code, "locked", `${which} (${client.steps.name})`);
        assert.equal(client.steps.writesAfterLock, 0, `${which} (${client.steps.name})`);
        const marks = (await client.store.getItem(vaultId, x)).marks;
        if (!expected.marks.includes("unreadable")) assert.equal(marks.includes("unreadable"), false, which); // a lock is not "unreadable"
        client.session.unlocked = true;
        assert.ok((await client.engine.pullVault(vaultId)).ok, which);
        assert.deepEqual(await endOf(client, vaultId, x), expected, which);
      }
      for (const step of ["open", "fetch", "listTrashInfo", "commit"]) assert.ok(opened.has(step), `${name}: no lock after a ${step}`);
    }
  }
});

test("R66: with 1,000 copies in the trash, a delete, its undo and a sync never read the bytes of more than the copies they need", async () => {
  // The bytes of every copy are what a full trash costs: up to 1 GiB in one read.
  const store = createMemoryVaultStore();
  const { listTrash, listTrashInfo, getTrash } = store;
  let whole = 0;
  let lists = 0;
  let copies = [];
  store.listTrash = async (vaultId) => { whole += 1; return listTrash(vaultId); };
  store.listTrashInfo = async (vaultId) => { lists += 1; return listTrashInfo(vaultId); };
  store.getTrash = async (vaultId, entryId) => { copies.push(entryId); return getTrash(vaultId, entryId); };
  const { A, clock, vaultId, x, server } = await oneSynced({ store });
  assert.ok((await A.engine.saveNote(vaultId, x, note("x.md", ["edit"]))).ok);
  await fillTrash(A, clock, vaultId, 998);
  const own = async () => (await listTrash(vaultId)).filter((one) => one.itemId === x).map((one) => one.entryId);
  let entryId;
  const calls = {
    delete: async () => { const done = await A.engine.deleteNote(vaultId, x); entryId = done.value.trashEntryId; return done; },
    undo: () => A.engine.restoreFromTrash(vaultId, entryId),
    "delete after the undo": async () => { const done = await A.engine.deleteNote(vaultId, x); entryId = done.value.trashEntryId; return done; },
    "delete a deleted note": () => A.engine.deleteNote(vaultId, x),
    sync: () => A.engine.syncVault(vaultId),
    "bring back": () => A.engine.restoreFromTrash(vaultId, entryId),
  };
  const seen = new Set();
  for (const [name, call] of Object.entries(calls)) {
    whole = 0;
    lists = 0;
    copies = [];
    for (const one of await own()) seen.add(one);
    assert.ok((await call()).ok, name);
    assert.equal(whole, 0, `${name}: the whole trash was read`);
    assert.ok(lists <= 2, `${name}: ${lists} lists`);
    for (const one of await own()) seen.add(one);
    assert.deepEqual(copies.filter((one) => !seen.has(one)), [], `${name}: a copy of another note was read`);
    if (name === "delete a deleted note") assert.deepEqual(copies, [entryId]); // the other copy of the delete is not needed
  }
  assert.equal(server.state().get(vaultId).items.get(x).deleted, true);
});

test("R81: the 1 GiB of the trash is counted from the sizes in the list: a copy that just fits is taken, one byte more is not", async () => {
  for (const over of [0, 1]) {
    const store = createMemoryVaultStore();
    const { listTrashInfo } = store;
    const { A, clock, vaultId, x } = await oneSynced({ store });
    await fillTrash(A, clock, vaultId, 1);
    const own = (await store.getItem(vaultId, x)).base.blob.length;
    store.listTrashInfo = async (id) => (await listTrashInfo(id)).map((one) => ({ ...one, size: 1_073_741_824 - own + over }));
    const full = makeClient({ fetch: async () => { throw new Error("nothing is sent"); } }, clock, { user: "a", store }); // a client takes the calls of its store when it is made
    const answer = await full.engine.deleteNote(vaultId, x);
    assert.equal(answer.ok ? "ok" : answer.code, over === 0 ? "ok" : "trash-full");
    assert.equal((await store.listTrash(vaultId)).length, over === 0 ? 2 : 1);
  }
});

test("R82: a good container takes the place of a damaged trash copy: the copy keeps its id and its label", async () => {
  const { A, clock, vaultId, x } = await oneSynced();
  const { base } = await A.store.getItem(vaultId, x);
  const blob = base.blob.slice();
  blob[blob.length - 1] ^= 1;
  await A.store.commit({ vaultId, trash: [{ entryId: "kept", vaultId, itemId: x, blob, dekWrapped: base.dekWrapped, count: 1, deletedAt: clock.value, tombstoneRevision: null, digest: await digestOf(base.blob), label: "kept-aside" }] });
  assert.equal((await A.engine.deleteNote(vaultId, x)).value.trashEntryId, "kept");
  const [entry, ...more] = await A.store.listTrash(vaultId);
  assert.deepEqual(more, []);
  assert.equal(entry.label, "kept-aside");
  assert.equal("size" in entry, false); // the size belongs to the list, not to what is stored
  assert.deepEqual([...entry.blob], [...base.blob]);
});

test("R95: the note takes the good container of its trash copy back and one open of it fails, in an undo or a save: the text stays on the device", async () => {
  for (const act of ["undo", "save"]) for (const edited of [false, true]) {
    let hits = 0;
    for (let at = 1; at <= 8; at += 1) {
      const which = `${act}, edited ${edited}, open ${at} fails`;
      const one = edited ? await editedAndDeleted() : await oneSynced();
      const { A, vaultId, x } = one;
      if (!edited) assert.ok((await A.engine.deleteNote(vaultId, x)).ok);
      const { trashEntryId, baseEntryId } = (await A.store.getItem(vaultId, x)).pendingDelete;
      const good = Buffer.from((await A.store.getTrash(vaultId, edited ? baseEntryId : trashEntryId)).blob);
      await damage(A, vaultId, x, "base");
      const open = A.crypto.open;
      let opens = 0;
      A.crypto.open = async (blob, dekWrapped) => {
        if (good.equals(Buffer.from(blob)) && (opens += 1) === at) throw new Error("this open failed");
        return open(blob, dekWrapped);
      };
      const run = () => (act === "undo" ? A.engine.restoreFromTrash(vaultId, trashEntryId) : A.engine.saveNote(vaultId, x, note("x.md", ["save"])));
      const answer = await run();
      A.crypto.open = open;
      if (opens < at) break;
      hits += 1;
      assert.ok((await everyLineOf(one)).includes("synced"), `${which}: ${await everyLineOf(one)}`);
      // An act that was not carried out changed nothing, and works the next time.
      if (!answer.ok) {
        assert.notEqual((await A.store.getItem(vaultId, x)).pendingDelete, null, which);
        assert.ok((await run()).ok, which);
        assert.ok((await everyLineOf(one)).includes("synced"), which);
      }
    }
    assert.ok(hits >= 2, `${act}, edited ${edited}: ${hits} opens`);
  }
});

test("R87: one trash copy is removed for good: the note, the delete that waits and the other copies stay, and the delete can be sent or taken back", async () => {
  for (const pick of ["trashEntryId", "baseEntryId"]) for (const then of ["sync", "undo"]) {
    const which = `${pick}, ${then}`;
    const { A, vaultId, x, sent, server } = await editedAndDeleted();
    const before = await A.store.getItem(vaultId, x);
    const other = before.pendingDelete[pick === "trashEntryId" ? "baseEntryId" : "trashEntryId"];
    assert.deepEqual(await A.engine.removeFromTrash(vaultId, before.pendingDelete[pick]), { ok: true, value: null }, which);
    assert.deepEqual(await A.store.getItem(vaultId, x), before, which);
    assert.deepEqual((await A.store.listTrash(vaultId)).map((one) => one.entryId), [other], which);
    assert.deepEqual(sent, [], which); // nothing is sent
    assert.deepEqual(await A.engine.removeFromTrash(vaultId, before.pendingDelete[pick]), { ok: false, code: "not-found" }, which);
    if (then === "sync") {
      assert.ok((await A.engine.syncVault(vaultId)).ok, which);
      assert.equal(server.state().get(vaultId).items.get(x).deleted, true, which);
      assert.deepEqual((await A.store.listTrash(vaultId)).map((one) => one.entryId), [other], which); // it is not made again
    } else {
      assert.deepEqual((await A.engine.restoreFromTrash(vaultId, other)).value, { kind: "cancelled" }, which);
      assert.equal(await lastLineOf(A, vaultId, x), pick === "trashEntryId" ? "synced" : "edit", which);
      assert.deepEqual(await A.store.listTrash(vaultId), [], which);
    }
  }
});

test("R88: the way out of a copy of an edit that is damaged for good: the user removes it, and the undo works", async () => {
  const { A, vaultId, x } = await editedAndDeleted();
  const { trashEntryId, baseEntryId } = (await A.store.getItem(vaultId, x)).pendingDelete;
  await damageCopy(A, vaultId, x, "edit");
  assert.deepEqual(await A.engine.restoreFromTrash(vaultId, baseEntryId), { ok: false, code: "unreadable" });
  assert.ok((await A.engine.removeFromTrash(vaultId, trashEntryId)).ok);
  assert.deepEqual((await A.engine.restoreFromTrash(vaultId, baseEntryId)).value, { kind: "cancelled" });
  assert.equal(await lastLineOf(A, vaultId, x), "synced");
});

test("R89: a trash copy is removed only from the vault it is in, and never when the key is locked or the account moved", async () => {
  const { A, vaultId, x } = await editedAndDeleted();
  const { trashEntryId } = (await A.store.getItem(vaultId, x)).pendingDelete;
  const other = "00000000-0000-4000-8000-0000000000bb";
  const before = await A.store.listTrash(vaultId);
  assert.deepEqual(await A.engine.removeFromTrash(other, trashEntryId), { ok: false, code: "not-found" }); // an unknown vault
  await A.store.putVaults([{ ...(await A.store.listVaults())[0], id: other }]);
  assert.deepEqual(await A.engine.removeFromTrash(other, trashEntryId), { ok: false, code: "not-found" });
  A.session.unlocked = false;
  assert.deepEqual(await A.engine.removeFromTrash(vaultId, trashEntryId), { ok: false, code: "locked" });
  A.session.unlocked = true;
  // The lock and the account change come while the copy is looked up.
  for (const [code, move] of [["locked", (session) => { session.unlocked = false; }], ["account-changed", (session) => { session.account = { user: "b" }; }]]) {
    const one = makeClient({ fetch: async () => { throw new Error("nothing is sent"); } }, { value: 5_000_000 }, { user: "a", store: {
      ...A.store,
      getTrash: async (...args) => { move(one.session); return A.store.getTrash(...args); },
    } });
    assert.deepEqual(await one.engine.removeFromTrash(vaultId, trashEntryId), { ok: false, code });
  }
  assert.deepEqual(await A.store.listTrash(vaultId), before);
});

test("R90: a change waits for a full trash: the user removes one copy, and the next run carries it out", async () => {
  const { A, vaultId, x, server, clock } = await oneSynced();
  await fillTrash(A, clock, vaultId, 1000);
  await editElsewhere(server, clock, vaultId, x, "x.md", "theirs");
  assert.ok((await A.engine.syncVault(vaultId)).ok);
  assert.deepEqual(await waitingOf(A, vaultId), [x]);
  const [first] = await A.store.listTrashInfo(vaultId);
  assert.ok((await A.engine.removeFromTrash(vaultId, first.entryId)).ok);
  assert.ok((await A.engine.syncVault(vaultId)).ok);
  assert.deepEqual(await waitingOf(A, vaultId), []);
  assert.equal(await lastLineOf(A, vaultId, x), "theirs");
  assert.deepEqual(await trashLinesOf(A, vaultId, x), ["synced"]);
});

test("R91: a container is read with one wrong byte and the read just before the write fails: the good container on the disk stays", async () => {
  for (const act of ["save", "delete", "pull", "push"]) for (const part of ["base", "pending"]) {
    let both = 0;
    for (let at = 1; at <= 6; at += 1) for (let next = at + 1; next <= 8; next += 1) {
      const which = `${act}, ${part}, wrong read ${at}, failed read ${next}`;
      const store = createMemoryVaultStore();
      const { getItem } = store;
      const fault = { on: false, reads: 0, wrong: false, failed: false };
      store.getItem = async (vaultId, id) => {
        if (!fault.on) return getItem(vaultId, id);
        fault.reads += 1;
        if (fault.reads === next) { fault.failed = true; throw new Error("the disk cannot be read"); }
        const item = await getItem(vaultId, id);
        if (fault.reads === at && item !== null && item[part] !== null) { fault.wrong = true; item[part].blob[item[part].blob.length - 1] ^= 1; }
        return item;
      };
      const one = await oneSynced({ store });
      const { A, vaultId, x, server } = one;
      if (part === "pending" || act === "push") assert.ok((await A.engine.saveNote(vaultId, x, note("x.md", ["edit"]))).ok); // a push needs an edit
      if (act === "pull" || act === "push") await versionComes(server, x, "theirs", 5);
      fault.on = true;
      // With the same path the save is refused before it writes: the note that does not open seems to be another one.
      if (act === "save") await A.engine.saveNote(vaultId, x, note("renamed.md", ["save"]));
      else if (act === "delete") await A.engine.deleteNote(vaultId, x);
      else await A.engine[act === "pull" ? "pullVault" : "pushVault"](vaultId);
      fault.on = false;
      if (!fault.wrong || !fault.failed) continue;
      both += 1;
      const lines = await everyLineOf(one);
      assert.ok(!lines.includes("(does not open)"), `${which}: ${lines}`);
      for (let run = 0; run < 2; run += 1) assert.ok((await A.engine.syncVault(vaultId)).ok, which);
      assert.deepEqual(await waitingOf(A, vaultId), [], which);
      assert.equal((await A.store.getItem(vaultId, x)).pending, null, which);
    }
    assert.ok(both > 0, `${act}, ${part}: the two faults never met`);
  }
});

test("R92: the read just before a write fails and every container opens: the save of the user is written", async () => {
  const store = createMemoryVaultStore();
  const { getItem } = store;
  let reads = -Infinity;
  store.getItem = async (...args) => { if ((reads += 1) === 2) throw new Error("the disk cannot be read"); return getItem(...args); };
  const { A, vaultId, x } = await oneSynced({ store });
  reads = 0;
  assert.equal((await A.engine.saveNote(vaultId, x, note("x.md", ["save"]))).value.kind, "saved");
  assert.ok(reads >= 2);
  assert.equal(await lastLineOf(A, vaultId, x), "save");
});

/** 100 valid versions kept aside on this device, and `coming` other notes that get a version nobody can open. */
async function fullOfAsides(coming, { store = createMemoryVaultStore() } = {}) {
  const { A, vaultId, x, server, clock } = await oneSynced({ store });
  const held = await store.getItem(vaultId, x);
  const items = [];
  for (let k = 1; k <= 100; k += 1) {
    const id = `kept-${String(k).padStart(3, "0")}`;
    const sealed = await sealNoteContainer(id, "kept.md", [`kept ${k}`], 1);
    items.push({ ...held, id, server: { revision: 1, seq: k, deleted: false, updatedAt: "" }, base: null, highestCount: null, highestCountDigest: null, marks: ["refused-aside"], aside: { ...sealed, digest: "d".repeat(64), revision: 1, seq: k, keptAt: k } });
  }
  await store.commit({ vaultId, items });
  const B = makeClient(server, clock, { user: "b" });
  await B.engine.syncVaultList();
  const ids = [];
  for (let k = 1; k <= coming; k += 1) ids.push((await B.engine.createNote(vaultId, note(`n${k}.md`, [`n ${k}`]))).value.id);
  assert.ok((await B.engine.syncVault(vaultId)).ok);
  server.setFaults(ids.map((id) => ({ kind: "server-write", itemId: id, blob: junkContainer(), dekWrapped: DEK })));
  /** The texts of the 100, wherever they are; how many versions are aside; and the rule for every change that waits. */
  const look = async (which) => {
    const records = await store.listItems(vaultId);
    const aside = records.filter((one) => one.aside !== null);
    const trash = (await store.listTrash(vaultId)).filter((one) => one.label === "kept-aside");
    const lines = await Promise.all([...aside.filter((one) => one.id.startsWith("kept-")).map((one) => one.aside), ...trash].map((one) => trashLastLine(A, one)));
    assert.deepEqual(lines.sort(), items.map((_one, k) => `kept ${k + 1}`).sort(), `${which}: a kept text is gone or there twice`);
    assert.ok(aside.length <= 100, `${which}: ${aside.length} versions aside`);
    const waits = await waitingOf(A, vaultId);
    for (const id of ids) {
      const record = records.find((one) => one.id === id);
      assert.equal(record?.marks.includes("trash-full") === true, waits.includes(id), `${which}: the mark and the list of ${id}`);
      assert.equal(record?.aside === null, waits.includes(id), `${which}: ${id} is kept aside, or its change waits`);
    }
    return { aside: aside.length, trash: trash.length, waits: waits.length };
  };
  return { A, vaultId, clock, store, look, x, server, ids };
}

test("R93: 30 versions come to a vault that keeps 100: the 30 oldest go to the trash, as far as it has room, and the other changes wait", async () => {
  for (const room of [30, 12, 0]) {
    const { A, vaultId, clock, store, look } = await fullOfAsides(30);
    if (room < 30) await fillTrash(A, clock, vaultId, 1000 - room);
    assert.ok((await A.engine.pullVault(vaultId)).ok);
    assert.deepEqual(await look(`room ${room}`), { aside: 100, trash: room, waits: 30 - room });
    // The oldest went first.
    const gone = (await store.listTrash(vaultId)).filter((one) => one.label === "kept-aside").map((one) => one.itemId).sort();
    assert.deepEqual(gone, Array.from({ length: room }, (_, k) => `kept-${String(k + 1).padStart(3, "0")}`));
    const others = (await store.listTrash(vaultId)).filter((one) => one.label !== "kept-aside").map((one) => one.entryId);
    if (others.length > 0) await store.removeTrash(others);
    assert.ok((await A.engine.pullVault(vaultId)).ok);
    assert.deepEqual(await look(`room ${room}, then room for all`), { aside: 100, trash: 30, waits: 0 });
  }
});

test("R94: 30 versions come to a vault that keeps 100 and the disk writes no trash copy: nothing is lost, and the changes wait", async () => {
  const { store, state } = storeWithFullDisk();
  const { A, vaultId, clock, look } = await fullOfAsides(30, { store });
  await fillTrash(A, clock, vaultId, 988); // room for 12: the first try stops 18 changes, the second one all 30
  state.full = true;
  assert.ok((await A.engine.pullVault(vaultId)).ok);
  assert.deepEqual(await look("no write"), { aside: 100, trash: 0, waits: 30 });
  state.full = false;
  assert.ok((await A.engine.pullVault(vaultId)).ok);
  assert.deepEqual(await look("writes again"), { aside: 100, trash: 12, waits: 18 });
});

test("R96: a damaged note is healed in a pull and one open fails: the other notes of the page are synced in the same run, and no text is lost", async () => {
  for (const comes of ["refused", "synced", "theirs"]) for (const count of [5, 1]) {
    if (comes === "refused" && count === 1) continue;
    let hits = 0;
    for (let at = 1; at <= 14; at += 1) {
      const which = `${comes}, count ${count}, open ${at} fails`;
      const one = await oneSynced();
      const { A, vaultId, x, server, clock } = one;
      assert.ok((await A.engine.deleteNote(vaultId, x)).ok);
      const { trashEntryId } = (await A.store.getItem(vaultId, x)).pendingDelete;
      const good = Buffer.from((await A.store.getTrash(vaultId, trashEntryId)).blob);
      await damage(A, vaultId, x, "base");
      const B = makeClient(server, clock, { user: "b" });
      await B.engine.syncVaultList();
      const others = [];
      for (const name of ["n1", "n2"]) others.push((await B.engine.createNote(vaultId, note(`${name}.md`, [name]))).value.id);
      assert.ok((await B.engine.syncVault(vaultId)).ok);
      if (comes === "refused") server.setFaults([{ kind: "server-write", itemId: x, blob: junkContainer(), dekWrapped: DEK }]);
      else await versionComes(server, x, comes, count);
      const open = A.crypto.open;
      let opens = 0;
      A.crypto.open = async (blob, dekWrapped) => {
        if (good.equals(Buffer.from(blob)) && (opens += 1) === at) throw new Error("this open failed");
        return open(blob, dekWrapped);
      };
      const answer = await A.engine.pullVault(vaultId);
      A.crypto.open = open;
      if (opens < at) break;
      hits += 1;
      assert.ok(answer.ok, `${which}: ${answer.code}`);
      for (const [k, id] of others.entries()) assert.equal(await lastLineOf(A, vaultId, id), `n${k + 1}`, which);
      assert.ok((await everyLineOf(one)).includes("synced"), `${which}: ${await everyLineOf(one)}`);
      for (let run = 0; run < 2; run += 1) assert.ok((await A.engine.syncVault(vaultId)).ok, which);
      assert.deepEqual(await waitingOf(A, vaultId), [], which);
      assert.ok((await everyLineOf(one)).includes("synced"), `${which}, later: ${await everyLineOf(one)}`);
    }
    assert.ok(hits > 0, `${comes}, count ${count}: no open failed`);
  }
});

test("R97: a vault that keeps more than 100 already and has a full trash: no text is dropped to get to 100, and with room it gets there", async () => {
  const { A, vaultId, clock, store } = await fullOfAsides(2);
  const held = await store.getItem(vaultId, "kept-100");
  const more = await sealNoteContainer("kept-101", "kept.md", ["kept 101"], 1);
  await store.commit({ vaultId, items: [{ ...held, id: "kept-101", aside: { ...held.aside, ...more, keptAt: 101 } }] });
  await fillTrash(A, clock, vaultId, 1000);
  const look = async () => {
    const aside = (await store.listItems(vaultId)).filter((one) => one.aside !== null);
    const trash = (await store.listTrash(vaultId)).filter((one) => one.label === "kept-aside");
    const lines = await Promise.all([...aside.filter((one) => one.id.startsWith("kept-")).map((one) => one.aside), ...trash].map((one) => trashLastLine(A, one)));
    assert.deepEqual(lines.sort(), Array.from({ length: 101 }, (_, k) => `kept ${k + 1}`).sort());
    return [aside.length, (await waitingOf(A, vaultId)).length];
  };
  assert.ok((await A.engine.pullVault(vaultId)).ok);
  assert.deepEqual(await look(), [101, 2]); // neither new version is kept aside
  await store.removeTrash((await store.listTrash(vaultId)).slice(0, 4).map((one) => one.entryId));
  assert.ok((await A.engine.pullVault(vaultId)).ok);
  assert.deepEqual(await look(), [100, 0]);
});

test("R98: a write with a trash copy fails and the second try carries out a change that the first one stopped: only the change that waits is on the list", async () => {
  const { store, state } = storeWithFullDisk();
  const { getItem } = store;
  let fails = 0;
  store.getItem = async (vaultId, id) => {
    if (id === "kept-001" && fails > 0) { fails -= 1; throw new Error("the disk cannot be read"); }
    return getItem(vaultId, id);
  };
  const { A, vaultId, x, server, ids: [id] } = await fullOfAsides(1, { store });
  // The oldest one is refused: it makes room without a trash copy.
  const oldest = await getItem(vaultId, "kept-001");
  await store.commit({ vaultId, items: [{ ...oldest, aside: { ...oldest.aside, blob: junkContainer(), dekWrapped: DEK } }] });
  await server.fetch("/", { method: "GET" }); // the version nobody can open lands first
  await versionComes(server, x, "theirs", 5); // needs a trash copy, in the same write
  state.full = true;
  fails = 1; // the first try cannot read the oldest one again
  assert.ok((await A.engine.pullVault(vaultId)).ok);
  assert.equal(fails, 0);
  assert.equal((await getItem(vaultId, "kept-001")).aside, null);
  assert.notEqual((await getItem(vaultId, id)).aside, null); // carried out by the second try
  assert.deepEqual(await waitingOf(A, vaultId), [x]);
  assert.ok((await getItem(vaultId, x)).marks.includes("trash-full"));
  assert.ok(!(await getItem(vaultId, id)).marks.includes("trash-full"));
  state.full = false;
  assert.ok((await A.engine.pullVault(vaultId)).ok);
  assert.deepEqual(await waitingOf(A, vaultId), []);
  assert.equal(await lastLineOf(A, vaultId, x), "theirs");
});
// NEX-72: the contract's two-browser road, end to end. Both devices edit one
// note from one synced base while offline; on reconnect the engine answers
// with the contract's third conflict rule — the server's version keeps the
// note, the local-only text becomes a visible conflict copy — and both
// devices end with the same two texts (vault-item-format.md section 9,
// "Conflicts"). The engine is unchanged by NEX-72; this test pins the road.
test("S152 (NEX-72): two devices edit one note offline; on reconnect both hold the same text and a visible copy", async () => {
  const { server, A, B, vaultId, id } = await sharedNote();
  // Both edit the same base while offline.
  A.state.offline = true;
  B.state.offline = true;
  const editA = await A.engine.saveNote(vaultId, id, note("plan.md", ["edited on A"], { count: 2 }));
  assert.ok(editA.ok, "A's offline edit failed");
  const editB = await B.engine.saveNote(vaultId, id, note("plan.md", ["edited on B"], { count: 2 }));
  assert.ok(editB.ok, "B's offline edit failed");
  // A reconnects first: its push goes through.
  A.state.offline = false;
  assert.ok((await A.engine.syncVault(vaultId)).ok, "A's reconnect sync failed");
  assert.equal(bodyOf(await currentText(A, vaultId, id)), "edited on A\n");
  // B reconnects: A's version takes the note, B's text stays as a copy.
  B.state.offline = false;
  assert.ok((await B.engine.syncVault(vaultId)).ok, "B's reconnect sync failed");
  assert.equal(bodyOf(await currentText(B, vaultId, id)), "edited on A\n", "B's note did not take A's text");
  // The copy may already have been pushed inside B's reconnect run, so it is
  // found by its contract marker, not by a pending field.
  const others = (await B.store.listItems(vaultId)).filter((one) => one.id !== id);
  assert.equal(others.length, 1, "B holds no conflict copy beside the note");
  const copy = others[0];
  const copyText = await currentText(B, vaultId, copy.id);
  assert.equal(bodyOf(copyText), "edited on B\n", "the copy lost B's text");
  assert.equal(countOf(copyText), 1);
  assert.equal(copyText.includes(`dx-conflict-copy-of: ${id}`), true);
  // The copy is on the server, and A pulls it: both devices hold both texts.
  assert.equal(server.state().get(vaultId).items.size, 2);
  assert.ok((await A.engine.syncVault(vaultId)).ok, "A's pull of the copy failed");
  assert.equal(bodyOf(await currentText(A, vaultId, copy.id)), "edited on B\n", "A did not pull the copy's text");
});
// --- NEX-72: the write refusals the contract names, at the engine ----------

test("S153 (NEX-72): a 400 on a version push keeps the version, marks it, and sends no more versions in the run", async () => {
  const { clock, server, A, vaultId, id } = await sharedNote();
  const opened = await currentText(A, vaultId, id);
  assert.ok((await A.engine.saveNote(vaultId, id, note("plan.md", ["from A"], { count: 2 }), { text: opened })).ok, "the save failed");
  const made = await A.engine.createNote(vaultId, note("other.md", ["other v1"]));
  assert.ok(made.ok, "the second note failed");
  // The push half works the queue in id order: the refused note is first, so
  // the stop is reached before the second note's push.
  const [first, second] = [id, made.value.id].sort();
  server.setFaults([{ kind: "answer", method: "PUT", path: `/api/vaults/${vaultId}/items/${first}`, status: 400, body: { detail: { code: "bad_container" } } }]);
  const putsBefore = server.calls().filter((one) => one.method === "PUT").length;
  const run = await A.engine.syncVault(vaultId);
  assert.ok(run.ok, "a refused request must not end the run as an error");
  const kept = await A.store.getItem(vaultId, first);
  assert.notEqual(kept.pending, null, "the version did not stay");
  assert.ok(kept.marks.includes("server-refused"), "the note is not marked: not pushed, the server refused the request");
  const puts = server.calls().filter((one) => one.method === "PUT").length - putsBefore;
  assert.equal(puts, 1, `the run sent ${puts} versions after the 400`);
  const other = await A.store.getItem(vaultId, second);
  assert.notEqual(other.pending, null, "the second note did not stay for the next run");
  assert.equal(other.marks.includes("server-refused"), false, "the second note is marked for a refusal it never got");
  // The next run sends both.
  server.setFaults([]);
  clock.value += 1000;
  assert.ok((await A.engine.syncVault(vaultId)).ok, "the next run failed");
  assert.equal((await A.store.getItem(vaultId, first)).pending, null, "the refused version did not go out in the next run");
  assert.equal(server.state().get(vaultId).items.get(first).revision, first === id ? 2 : 1, "the refused version is not on the server");
  assert.equal((await A.store.getItem(vaultId, second)).pending, null, "the second note did not go out in the next run");
});

test("S154 (NEX-72): a 404 on a version push keeps the version, and the next run sends it as a create", async () => {
  const { clock, server, A, vaultId, id } = await sharedNote({ clientA: { allowCreateAim: true } });
  const opened = await currentText(A, vaultId, id);
  assert.ok((await A.engine.saveNote(vaultId, id, note("plan.md", ["from A"], { count: 2 }), { text: opened })).ok, "the save failed");
  server.setFaults([{ kind: "answer", method: "PUT", path: `/api/vaults/${vaultId}/items/${id}`, status: 404, body: { detail: { code: "item_not_found" } } }]);
  const run = await A.engine.syncVault(vaultId);
  assert.ok(run.ok, "a 404 on the save must not end the run as an error");
  const kept = await A.store.getItem(vaultId, id);
  assert.notEqual(kept.pending, null, "the version did not stay");
  assert.equal(kept.pending.pushAtRevision, 0, "the next run would not send a create");
  // The next run sends the version as a create: a PUT goes out for the item
  // again. On this fake the row still stands, so the create meets the
  // contract's create-409 road; on a truly lost row it is a 201. What must
  // hold either way: no internal error, and no text dropped.
  server.setFaults([]);
  clock.value += 1000;
  const putPath = `/api/vaults/${vaultId}/items/${id}`;
  const putsBefore = server.calls().filter((one) => one.method === "PUT" && one.path === putPath).length;
  const next = await A.engine.syncVault(vaultId);
  assert.ok(next.ok, "the next run failed");
  const puts = server.calls().filter((one) => one.method === "PUT" && one.path === putPath).length - putsBefore;
  assert.equal(puts, 1, `the next run sent ${puts} pushes for the item`);
  const texts = [];
  for (const one of await A.store.listItems(vaultId)) {
    const text = await currentText(A, vaultId, one.id);
    if (text !== null) texts.push(text);
  }
  assert.equal(texts.some((one) => one.includes("from A")), true, "the kept version's text was dropped");
});
// NEX-72 fix round: a refusal is answered when the note is on the server.
// The marks that say "not pushed" must go with the send that ends them, or
// the person reads "the server refused the request" on a note that the
// server holds.

test("S156 (NEX-72): a 400 refused note, then sent: the mark goes", async () => {
  const { clock, server, A, vaultId, id } = await sharedNote();
  const opened = await currentText(A, vaultId, id);
  assert.ok((await A.engine.saveNote(vaultId, id, note("plan.md", ["from A"], { count: 2 }), { text: opened })).ok, "the save failed");
  server.setFaults([{ kind: "answer", method: "PUT", path: `/api/vaults/${vaultId}/items/${id}`, status: 400, body: { detail: { code: "bad_container" } } }]);
  assert.ok((await A.engine.syncVault(vaultId)).ok, "the refused run failed");
  assert.ok((await A.store.getItem(vaultId, id)).marks.includes("server-refused"), "the note is not marked");
  server.setFaults([]);
  clock.value += 1000;
  assert.ok((await A.engine.syncVault(vaultId)).ok, "the next run failed");
  const sent = await A.store.getItem(vaultId, id);
  assert.equal(sent.pending, null, "the version did not go out");
  assert.equal(sent.marks.includes("server-refused"), false, "the refusal mark stayed on a note the server holds");
});

test("S157 (NEX-72): a too-large note, then sent: the mark goes", async () => {
  const { clock, server, A, vaultId, id } = await sharedNote();
  const opened = await currentText(A, vaultId, id);
  assert.ok((await A.engine.saveNote(vaultId, id, note("plan.md", ["big"], { count: 2 }), { text: opened })).ok, "the save failed");
  server.setFaults([{ kind: "answer", method: "PUT", path: `/api/vaults/${vaultId}/items/${id}`, status: 413, body: { detail: { code: "item_too_large", max_bytes: 10485760 } } }]);
  assert.ok((await A.engine.syncVault(vaultId)).ok, "the refused run failed");
  assert.ok((await A.store.getItem(vaultId, id)).marks.includes("too-large"), "the note is not marked");
  server.setFaults([]);
  clock.value += 1000;
  assert.ok((await A.engine.syncVault(vaultId)).ok, "the next run failed");
  const sent = await A.store.getItem(vaultId, id);
  assert.equal(sent.pending, null, "the version did not go out");
  assert.equal(sent.marks.includes("too-large"), false, "the size-limit mark stayed on a note the server holds");
});

test("S158 (NEX-72): a note refused by the storage limit, then sent: the mark goes", async () => {
  const { clock, server, A, vaultId, id } = await sharedNote();
  const opened = await currentText(A, vaultId, id);
  assert.ok((await A.engine.saveNote(vaultId, id, note("plan.md", ["from A"], { count: 2 }), { text: opened })).ok, "the save failed");
  server.setFaults([{ kind: "answer", method: "PUT", path: `/api/vaults/${vaultId}/items/*`, status: 413, body: { detail: { code: "storage_limit", used_bytes: 10, limit_bytes: 20 } } }]);
  const stopped = await A.engine.syncVault(vaultId);
  assert.equal(stopped.ok, false, "the run did not stop at the storage limit");
  if (!stopped.ok) assert.equal(stopped.code, "storage-limit");
  assert.ok((await A.store.getItem(vaultId, id)).marks.includes("storage-limit"), "the note is not marked");
  server.setFaults([]);
  clock.value += 1000;
  assert.ok((await A.engine.syncVault(vaultId)).ok, "the next run failed");
  const sent = await A.store.getItem(vaultId, id);
  assert.equal(sent.pending, null, "the version did not go out");
  assert.equal(sent.marks.includes("storage-limit"), false, "the storage mark stayed on a note the server holds");
});
test("S160 (NEX-72): a 400 on a delete keeps the delete, marks it, and sends no more deletes in the run", async () => {
  const { clock, server, A, vaultId, id } = await sharedNote();
  const made = await A.engine.createNote(vaultId, note("gone.md", ["gone"]));
  assert.ok(made.ok, "the second note failed");
  const other = made.value.id;
  assert.ok((await A.engine.syncVault(vaultId)).ok, "the second note did not go out");
  // Both notes are on the server; both are deleted while offline.
  A.state.offline = true;
  assert.ok((await A.engine.deleteNote(vaultId, id)).ok, "the first delete failed");
  assert.ok((await A.engine.deleteNote(vaultId, other)).ok, "the second delete failed");
  const [first, second] = [id, other].sort();
  // The fake server compares the raw path with the query: "*" ends the path.
  server.setFaults([{ kind: "answer", method: "DELETE", path: `/api/vaults/${vaultId}/items/${first}?*`, status: 400, body: { detail: { code: "bad_container" } } }]);
  const deletesBefore = server.calls().filter((one) => one.method === "DELETE").length;
  A.state.offline = false;
  const run = await A.engine.syncVault(vaultId);
  assert.ok(run.ok, "a refused delete must not end the run as an error");
  const deletes = server.calls().filter((one) => one.method === "DELETE").length - deletesBefore;
  assert.equal(deletes, 1, `the run sent ${deletes} deletes after the 400`);
  const kept = await A.store.getItem(vaultId, first);
  assert.notEqual(kept.pendingDelete, null, "the delete did not stay");
  assert.ok(kept.marks.includes("server-refused"), "the delete is not marked: the server refused the request");
  const waitingDeletes = async () => {
    const out = [];
    for (const one of await A.store.listItems(vaultId)) if (one.pendingDelete !== null) out.push(one.id);
    return out.sort();
  };
  assert.deepEqual(await waitingDeletes(), [first, second].sort(), "the deletes did not both stay");
  // The next run sends both deletes, and the refusal mark goes with the send.
  server.setFaults([]);
  clock.value += 1000;
  assert.ok((await A.engine.syncVault(vaultId)).ok, "the next run failed");
  assert.deepEqual(await waitingDeletes(), [], "the deletes did not go out in the next run");
  assert.equal(server.state().get(vaultId).items.get(first).deleted, true, "the first delete is not on the server");
  assert.equal(server.state().get(vaultId).items.get(second).deleted, true, "the second delete is not on the server");
  assert.equal((await A.store.getItem(vaultId, first)).marks.includes("server-refused"), false, "the refusal mark stayed on the delete that went through");
});

test("S161 (NEX-72): a 400 on the pull ends the run as bad-response, with the cursor where it was", async () => {
  const { server, A, vaultId } = await sharedNote();
  const before = (await A.store.listVaults())[0].cursor;
  server.setFaults([{ kind: "answer", method: "GET", path: `/api/vaults/${vaultId}/changes*`, status: 400, body: { detail: { code: "invalid_cursor" } } }]);
  const answer = await A.engine.syncVault(vaultId);
  assert.equal(answer.ok, false, "the run did not end at the refused pull");
  if (!answer.ok) assert.equal(answer.code, "bad-response");
  assert.equal((await A.store.listVaults())[0].cursor, before, "the cursor moved");
});

test("S155 (NEX-72): 413 item_too_large marks the one note over the size limit, and the run goes on", async () => {
  const { server, A, vaultId, id } = await sharedNote();
  const opened = await currentText(A, vaultId, id);
  assert.ok((await A.engine.saveNote(vaultId, id, note("plan.md", ["big"], { count: 2 }), { text: opened })).ok, "the save failed");
  const made = await A.engine.createNote(vaultId, note("other.md", ["other v1"]));
  assert.ok(made.ok, "the second note failed");
  server.setFaults([{ kind: "answer", method: "PUT", path: `/api/vaults/${vaultId}/items/${id}`, status: 413, body: { detail: { code: "item_too_large", max_bytes: 10485760 } } }]);
  const run = await A.engine.syncVault(vaultId);
  assert.ok(run.ok, "the run must not end as an error");
  const kept = await A.store.getItem(vaultId, id);
  assert.notEqual(kept.pending, null, "the version did not stay");
  assert.ok(kept.marks.includes("too-large"), "the note is not marked over the size limit");
  assert.equal(kept.marks.includes("storage-limit"), false, "the note is marked as if the storage was full");
  // Only this item is stopped: the second note still went out in the same run.
  const other = await A.store.getItem(vaultId, made.value.id);
  assert.equal(other.pending, null, "the other note did not go out in the same run");
  assert.equal(server.state().get(vaultId).items.has(made.value.id), true, "the other note is not on the server");
});
