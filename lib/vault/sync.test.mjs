// The sync engine over two clients and one fake server (scenarios S1 to S35).
// Contract section 9 is the rule book; the harness of section 5 builds it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createFakeVaultServer } from "./testing/fake-vault-server.ts";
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
  const state = { offline: false, onPutSent: null };
  const crypto = makeCrypto(counts);
  const session = {
    account: { user: options.user ?? "a" },
    unlocked: true,
    capture() { return this.account; },
    assert(guard) { if (guard !== this.account) throw new Error("the account moved"); },
    isUnlocked() { return this.unlocked; },
  };
  const fetchFn = async (path, init) => {
    if (state.offline) throw new Error("offline");
    const method = (init.method ?? "GET").toUpperCase();
    const response = await server.fetch(path, init);
    if (method === "PUT") {
      if (state.onPutSent !== null) state.onPutSent();
    }
    return response;
  };
  const transport = createVaultTransport({ fetchFn, timeoutMs: 5000 });
  const engine = createSyncEngine({
    store,
    transport,
    crypto,
    session,
    now: () => clock.value,
    ...(options.randomUuid ? { randomUuid: options.randomUuid } : {}),
  });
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
async function sharedNote({ bodyLines = ["line 1", "line 2", "line 3", "line 4"], title, tags, props } = {}) {
  const clock = { value: 1_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const A = makeClient(server, clock, { user: "a" });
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

test("S2: offline edits on different lines merge", async () => {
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
  assert.equal(sync.value.merged, 1);
  const aText = await currentText(A, vaultId, id);
  assert.equal(bodyOf(aText), "line 1\nX\nline 3\nY\n");
  assert.equal(countOf(aText), 3);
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

test("S4: a push that gets a 409 merges and pushes again", async () => {
  const { A, B, vaultId, id } = await sharedNote();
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
  const aText = await currentText(A, vaultId, id);
  assert.equal(bodyOf(aText), "line 1\nX\nline 3\nY\n");
  assert.equal(countOf(aText), 3);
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
  const sealed = await A.crypto.seal(new TextEncoder().encode(note("plan.md", ["a different text"], { count: 3 })), { v: 1, name: "plan.md", mime: "text/markdown", kind: "text" });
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
  const sealed = await A.crypto.seal(new TextEncoder().encode("---\npath: other.md\n---\ntext without a count\n"), { v: 1, name: "other.md", mime: "text/markdown", kind: "text" });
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
  assert.equal((await A.store.listTrash(vaultId)).length, 0);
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
  assert.equal(A2.counts.open - opensBefore, 450);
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

test("S29: a rename merges with a body change", async () => {
  const { A, B, vaultId, id } = await sharedNote();
  OFFLINE(A);
  const rename = await A.engine.saveNote(vaultId, id, note("projects/plan.md", ["line 1", "line 2", "line 3", "line 4"], { count: 2 }));
  assert.ok(rename.ok, "the offline rename failed");
  await B.engine.saveNote(vaultId, id, note("plan.md", ["line 1", "line 2", "edited line 3", "line 4"], { count: 2 }));
  await B.engine.syncVault(vaultId);
  ONLINE(A);
  const sync = await A.engine.syncVault(vaultId);
  assert.ok(sync.ok);
  const text = await currentText(A, vaultId, id);
  assert.equal(text.split("\n")[1], "path: projects/plan.md");
  assert.equal(bodyOf(text), "line 1\nline 2\nedited line 3\nline 4\n");
  assert.equal(countOf(text), 3);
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
    { v: 1, name: "bad?.md", mime: "text/markdown", kind: "text" },
  );
  await putItemCount(server, vaultId, id, sealed.blob, sealed.dekWrapped);
  const aSync = await A.engine.syncVault(vaultId);
  const bList = await B.engine.syncVaultList();
  const bSync = await B.engine.syncVault(vaultId);
  assert.ok(aSync.ok && bList.ok && bSync.ok, `the setup syncs failed: ${aSync.ok} ${bList.ok} ${bSync.ok}`);
  // A makes an edit that the store holds as a pending (a save of an invalid path is refused, so the test writes it).
  const pendingSealed = await A.crypto.seal(
    new TextEncoder().encode(note("bad?.md", ["line 1", "X", "line 3", "line 4"], { count: 2 })),
    { v: 1, name: "bad?.md", mime: "text/markdown", kind: "text" },
  );
  const record = await A.store.getItem(vaultId, id);
  await A.store.commit({
    vaultId,
    items: [{ ...record, pending: { blob: pendingSealed.blob, dekWrapped: pendingSealed.dekWrapped, count: 2, pushAtRevision: 1, createdAt: clock.value, copyOf: null, neverPush: false }, marks: [], answered: [] }],
  });
  // B changes the same line and wins the item.
  const bPending = await B.crypto.seal(
    new TextEncoder().encode(note("bad?.md", ["line 1", "Y", "line 3", "line 4"], { count: 2 })),
    { v: 1, name: "bad?.md", mime: "text/markdown", kind: "text" },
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
