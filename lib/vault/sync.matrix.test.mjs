// The delete and restore paths of the sync engine as two tables. M1: every state
// of a note and of its trash copy, met by every change from the server. M3: the
// same states, met by a user who takes the delete back or saves over it. The
// rules of contract section 9 are checked after every step, not only the result:
//   1. a text that had a container that opens still has one, unless section 9
//      says that it may be dropped (`mayGo`);
//   2. a trash copy that does not open never counts as a copy;
//   3. a change that cannot keep such a container is not carried out in any
//      part: the note and the trash are what they were, the note is marked;
//   4. a delete is sent only when every copy it needs is on disk and opens;
//   5. a container of the device that does not open stays on the device, and
//      never goes to the trash;
//   6. as long as a change waits, the note has the mark that says so.
//
// More random runs:  MATRIX_SEED=1 MATRIX_RUNS=5000 node --test lib/vault/sync.matrix.test.mjs
// Only some cells:   MATRIX_ONLY="older-edit" node --test lib/vault/sync.matrix.test.mjs
// Also the slow cells over the size limit that say the same:  MATRIX_ALL=1
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { createFakeVaultServer } from "./testing/fake-vault-server.ts";
import { createVaultTransport } from "./transport-http.ts";
import { createSyncEngine } from "./sync.ts";
import { createMemoryVaultStore } from "./memory-store.ts";
import { MAX_CONTAINER_BYTES } from "./container.ts";
import { encryptItem, decryptItem } from "../crypto/item.ts";
import { b64urlEncode, b64urlDecode, concatBytes } from "../crypto/bytes.ts";

// --- the table ---------------------------------------------------------------

const AXES = {
  /** The whole sync, or only the push: the change then comes in the body of a 409. */
  road: ["syncVault", "pushVault"],
  /** No delete waits; a delete of today; a delete of an older app: without a trash copy, or with only the copy of the edit. */
  format: ["live", "today", "older-none", "older-edit"],
  /** The device holds, or held when the user deleted, an edit that was not pushed. */
  edit: [false, true],
  /** The save count of the version from the server; the last synced version has count 2. */
  count: [1, 2, 6],
  /** The trash copy of the last synced version. Oversized: that container is over the size limit. */
  copy: ["readable", "damaged", "oversized", "absent"],
  /** The last synced version as the note itself holds it. */
  base: ["readable", "damaged"],
  /** Room for a copy; 1,000 copies already; a disk that does not write a trash copy. */
  trash: ["room", "full", "no-write"],
  /** What comes: the text the edit started from, the text of the edit, another text, or a delete. */
  comes: ["synced", "edit", "theirs", "tombstone"],
};

function allCells() {
  let cells = [{}];
  for (const [axis, values] of Object.entries(AXES)) cells = cells.flatMap((cell) => values.map((value) => ({ ...cell, [axis]: value })));
  return cells.filter((cell) => {
    if (cell.format === "older-none" && cell.edit) return false; // that app dropped the edit when the user deleted
    if (cell.format === "older-edit" && !cell.edit) return false;
    if (cell.comes === "edit" && !cell.edit) return false; // the same as "theirs"
    if (cell.comes === "tombstone" && cell.count !== 2) return false; // a delete has no count
    if (cell.base === "damaged" && cell.copy === "oversized") return false; // the size says nothing about a container that does not open
    // A version over the size limit is refused before its count is read, and 10 MiB a cell is slow.
    if (cell.copy === "oversized" && cell.trash === "no-write" && !process.env.MATRIX_ALL) return false; // the size is read before the disk
    if (cell.comes === "synced" && cell.copy === "oversized" && (cell.count !== 2 || cell.trash !== "room") && !process.env.MATRIX_ALL) return false;
    if (cell.road === "pushVault" && cell.format === "live" && !cell.edit) return false; // nothing to push
    return true;
  });
}

const nameOf = (cell) => Object.entries(cell).map(([axis, value]) => (axis === "edit" ? (value ? "edited" : "not-edited") : `${axis}=${value}`)).join(" ");

/**
 * What section 9 says of a cell: "carried-out" or "waits". Written from the
 * contract, not from the engine.
 */
function expected(cell) {
  if (cell.comes === "synced" && cell.copy === "oversized") return null; // a version over the limit is refused: the four rules only
  if (cell.trash === "no-write") return null; // either answer is right, but never a half
  const waiting = cell.format !== "live";
  // A last synced version that does not open, and no copy of it that does. With
  // a copy that opens the device still has that container: the cell is as any other.
  if (cell.base === "damaged" && cell.copy !== "readable") {
    // The other device's delete is on the server already, and the user removed the copy for good: no rule sends anything to the trash.
    if (cell.comes === "tombstone") return cell.format === "today" && cell.copy === "absent" && cell.road === "syncVault" ? "carried-out" : "waits";
    // The note cannot be again what it was before the delete.
    if (waiting) return "waits";
    // The first rule ("and keeps nothing else"), or a version that does not take the note: nothing goes to the trash.
    if (cell.comes === "edit" || cell.count <= 2) return "carried-out";
    // "the rule that would have sent it there is not carried out for that id, and the change from the server waits".
    return "waits";
  }
  // "Every trash copy opens": a delete whose own copy does not is not sent, and is not completed.
  if (cell.format === "today" && cell.copy === "damaged" && (cell.road === "pushVault" || cell.comes === "tombstone")) return "waits";
  // "The user can remove trash copies for good", and the delete goes on. A delete that is dropped makes the copy again.
  const removedByUser = cell.format === "today" && cell.copy === "absent";
  const needsCopy = cell.comes === "tombstone"
    ? !removedByUser
    // "The container a device had before a delete ... stays in the trash for its 30 days, also when the delete is dropped".
    : waiting || (cell.comes === "theirs" && cell.count > 2); // a newer version with another text
  if (!needsCopy) return "carried-out";
  if (cell.copy === "readable" || (cell.copy === "oversized" && cell.format === "today")) return "carried-out"; // a copy is there already
  if (cell.copy === "oversized") return "waits";
  if (cell.copy === "damaged") return "carried-out"; // a good copy takes the place of the damaged one, also in a full trash
  return cell.trash === "room" ? "carried-out" : "waits";
}

// --- the harness -------------------------------------------------------------

const decoder = new TextDecoder();
const encoder = new TextEncoder();
const digestOf = (blob) => createHash("sha256").update(blob).digest("hex");
/** Tells one container from another. Of one over the limit only the length and both ends are read, for the time of the run. */
const markOf = (blob) => (blob.byteLength <= MAX_CONTAINER_BYTES ? digestOf(blob) : `${blob.byteLength} ${digestOf(blob.subarray(0, 4096))} ${digestOf(blob.subarray(-4096))}`);
const textOf = (line, count, pad = "") => ["---", "path: x.md", `dx-save-count: ${count}`, "---", ...(pad === "" ? [] : [pad]), line].join("\n") + "\n";
const PAD = "z".repeat(MAX_CONTAINER_BYTES + 1024);

function random(seed) {
  let s = Math.imul(seed, 2654435761) >>> 0;
  return (n) => {
    s = (s + 0x6D2B79F5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
}

async function seal(plaintext, meta) {
  const { container, dataKey } = await encryptItem(plaintext, meta);
  return { blob: container, dekWrapped: b64urlEncode(concatBytes(dataKey, new Uint8Array(28))) };
}
const opened = new Map(); // a container over the limit is opened once for each content
async function open(blob, dekWrapped) {
  const run = () => decryptItem(blob, b64urlDecode(dekWrapped).slice(0, 32));
  if (blob.byteLength <= MAX_CONTAINER_BYTES) return run();
  const key = `${dekWrapped} ${markOf(blob)}`;
  if (!opened.has(key)) opened.set(key, run());
  return opened.get(key);
}

const sealed = new Map(); // the ids are the same in every run, so a container over the limit is made once
async function versionOf(id, line, count, pad = "") {
  const make = () => seal(encoder.encode(textOf(line, count, pad)), { v: 1, id, name: "x.md", mime: "text/markdown", kind: "text" });
  if (pad === "") return make();
  const key = `${id} ${line} ${count}`;
  if (!sealed.has(key)) sealed.set(key, await make());
  return sealed.get(key);
}

/** The last line of a container, or null when it does not open. */
async function lineOf(container) {
  try {
    return decoder.decode((await open(container.blob, container.dekWrapped)).plaintext).trimEnd().split("\n").at(-1);
  } catch {
    return null;
  }
}

async function makeWorld() {
  const clock = { value: 5_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const store = createMemoryVaultStore();
  const world = { clock, server, store, x: null, vaultId: null, good: null, noWrite: false, sent: [], broken: [], fails: null, wrongByte: null, wrongRead: 0 };
  // The read number `world.wrongRead` of a container of the note, or of a trash copy of it, has one wrong byte. The disk stays good.
  const readWrong = (held) => { if (held && world.wrongRead > 0 && (world.wrongRead -= 1) === 0) { held.blob = held.blob.slice(); held.blob[held.blob.length - 2] ^= 1; } };
  const readNote = (item) => { if (item?.id === world.x) for (const held of [item.base, item.pending, item.aside]) readWrong(held); return item; };
  const { getItem, listItems } = store;
  store.getItem = async (vaultId, id) => readNote(await getItem(vaultId, id));
  store.listItems = async (vaultId) => (await listItems(vaultId)).map(readNote);
  // The next read of the trash gives the copy `world.wrongByte` with one wrong byte, without an error. The disk stays good.
  const listTrash = store.listTrash;
  store.listTrash = async (vaultId) => {
    const entries = await listTrash(vaultId);
    for (const one of entries) if (one.itemId === world.x) readWrong(one);
    const entry = entries.find((one) => one.entryId === world.wrongByte);
    if (entry === undefined) return entries;
    world.wrongByte = null;
    return entries.map((one) => (one === entry ? { ...one, blob: flip(one.blob) } : one));
  };
  const commit = store.commit;
  world.put = commit; // what the test itself changes is written on a full disk too
  store.commit = async (change) => {
    if (world.noWrite && (change.trash ?? []).length > 0) throw new DOMException("full", "QuotaExceededError");
    return commit(change);
  };
  let ids = 0;
  const fetchFn = async (path, init) => {
    const method = (init.method ?? "GET").toUpperCase();
    if (world.x !== null && method !== "GET" && path.includes(`/items/${world.x}`)) {
      world.sent.push(method);
      if (method === "DELETE") await checkDelete(world);
    }
    return server.fetch(path, init);
  };
  world.engine = createSyncEngine({
    store,
    transport: createVaultTransport({ fetchFn, timeoutMs: 5000 }),
    // `world.fails` makes a read fail for a moment, for the engine only: the rules look at what is on the disk.
    crypto: { seal, open: async (blob, dekWrapped) => { if (world.fails?.(blob)) throw new Error("this read failed"); return open(blob, dekWrapped); } },
    session: { capture: () => "a", assert() {}, isUnlocked: () => true },
    now: () => clock.value,
    randomUuid: () => `00000000-0000-4000-8000-${String((ids += 1)).padStart(12, "0")}`,
  });
  const ok = (answer) => { assert.ok(answer.ok, JSON.stringify(answer)); return answer.value; };
  world.vaultId = ok(await world.engine.createVault(null)).id;
  const x = ok(await world.engine.createNote(world.vaultId, textOf("first", 1))).id;
  ok(await world.engine.syncVault(world.vaultId));
  ok(await world.engine.saveNote(world.vaultId, x, textOf("synced", 1)));
  ok(await world.engine.syncVault(world.vaultId)); // the last synced version has count 2
  world.x = x;
  return world;
}

async function versionComes({ server, x }, line, count, pad = "") {
  const version = await versionOf(x, line, count, pad);
  server.setFaults([{ kind: "server-write", itemId: x, blob: version.blob, dekWrapped: version.dekWrapped }]);
  await server.fetch("/", { method: "GET" }); // the version lands with the next request
}

/** Another device deletes the note. */
async function tombstoneComes({ server, vaultId, x }) {
  const { revision } = server.state().get(vaultId).items.get(x);
  const answer = await createVaultTransport({ fetchFn: server.fetch, timeoutMs: 5000 }).deleteItem(vaultId, x, revision);
  assert.ok(answer.ok);
}

const trashOf = async ({ store, vaultId, x }) => (await store.listTrash(vaultId)).filter((one) => one.itemId === x);
const flip = (blob) => { const out = blob.slice(); out[out.length - 1] ^= 1; return out; };

/** The trash entry a waiting delete made of the last synced version, by its id. */
const baseEntryIdOf = (waiting) => (waiting.ofPending === true ? waiting.baseEntryId : waiting.trashEntryId);

async function fill({ store, put, vaultId, clock }, to = 1000) {
  const have = (await store.listTrash(vaultId)).length;
  const trash = Array.from({ length: Math.max(0, to - have) }, (_, i) => ({
    entryId: `seed-${i}`, vaultId, itemId: `other-${i}`, blob: new Uint8Array(16), dekWrapped: "seed", count: 1, deletedAt: clock.value, tombstoneRevision: null,
  }));
  if (trash.length > 0) await put({ vaultId, trash });
}

async function makeRoom({ store, put, vaultId }) {
  await put({ vaultId, removedTrash: (await store.listTrash(vaultId)).filter((one) => one.entryId.startsWith("seed-")).map((one) => one.entryId) });
}

/** Rewrites the waiting delete as an older app stored it. */
async function asOlder({ store, put, vaultId, x }, format) {
  const held = await store.getItem(vaultId, x);
  const { atRevision, trashEntryId } = held.pendingDelete;
  const pendingDelete = format === "older-none" ? { atRevision } : { atRevision, trashEntryId, ofPending: true };
  const gone = (await store.listTrash(vaultId)).filter((one) => one.itemId === x && (format === "older-none" || one.entryId !== trashEntryId));
  await put({ vaultId, items: [{ ...held, pendingDelete }], removedTrash: gone.map((one) => one.entryId) });
}

/** Brings the trash copy of the last synced version in the state of the cell. */
async function setCopy(world, copy) {
  const { store, put, vaultId, x, clock } = world;
  let held = await store.getItem(vaultId, x);
  const digest = digestOf(held.base.blob);
  let entry = (await trashOf(world)).find((one) => one.digest === digest);
  if (copy === "oversized") {
    const big = await versionOf(x, "synced", 2, PAD);
    held = { ...held, base: { blob: big.blob, dekWrapped: big.dekWrapped }, highestCountDigest: digestOf(big.blob) };
    // An older app had no limit: the copy of its delete can be over it too.
    await put({ vaultId, items: [held], ...(entry === undefined ? {} : { trash: [{ ...entry, blob: big.blob, dekWrapped: big.dekWrapped, digest: digestOf(big.blob) }] }) });
    return;
  }
  if (copy === "absent") {
    if (entry !== undefined) await put({ vaultId, removedTrash: [entry.entryId] });
    return;
  }
  entry ??= { entryId: "earlier", vaultId, itemId: x, count: 2, deletedAt: clock.value, tombstoneRevision: null, digest };
  const good = { ...entry, blob: held.base.blob, dekWrapped: held.base.dekWrapped };
  await put({ vaultId, trash: [copy === "damaged" ? { ...good, blob: flip(good.blob) } : good] });
}

/** Damages the last synced version in the note itself, as a bad disk does. `world.good` is what it was. */
async function damageBase(world) {
  const { store, put, vaultId, x } = world;
  const held = await store.getItem(vaultId, x);
  world.good = held.base;
  await put({ vaultId, items: [{ ...held, base: { ...held.base, blob: flip(held.base.blob) } }] });
}

/** The disk reads the last synced version again, when the note still holds it. */
async function repairBase(world) {
  const { store, put, vaultId, x, good } = world;
  const held = await store.getItem(vaultId, x);
  if (good === null || !held?.base || markOf(held.base.blob) !== markOf(flip(good.blob))) return;
  await put({ vaultId, items: [{ ...held, base: good }] });
}

async function setUp(cell) {
  const world = await makeWorld();
  const { engine, vaultId, x } = world;
  if (cell.edit) assert.ok((await engine.saveNote(vaultId, x, textOf("edit", 1))).ok);
  if (cell.format !== "live") assert.ok((await engine.deleteNote(vaultId, x)).ok);
  if (cell.format.startsWith("older")) await asOlder(world, cell.format);
  await setCopy(world, cell.copy);
  if (cell.base === "damaged") await damageBase(world);
  if (cell.trash === "full") await fill(world);
  world.noWrite = cell.trash === "no-write";
  if (cell.comes === "tombstone") await tombstoneComes(world);
  else if (cell.comes !== "nothing") await versionComes(world, cell.comes, cell.count, cell.comes === "synced" && cell.copy === "oversized" ? PAD : "");
  return world;
}

// --- the rules of section 9, checked after every step ------------------------

/** The same container, also when a bit of one of them is wrong: every container has a data key of its own. */
const sameContainer = (one, other) => one.dekWrapped === other.dekWrapped || markOf(one.blob) === markOf(other.blob);

/** Everything the device holds. `readable` has the text of every container that opens. */
async function look(world) {
  const wrongRead = world.wrongRead;
  world.wrongRead = 0; // the rules look at what is on the disk
  try { return await lookAt(world); } finally { world.wrongRead = wrongRead; }
}

async function lookAt(world) {
  const { store, vaultId, x } = world;
  const items = await store.listItems(vaultId);
  const trash = (await store.listTrash(vaultId)).filter((one) => !one.entryId.startsWith("seed-"));
  const record = items.find((one) => one.id === x) ?? null;
  const readable = new Set();
  for (const item of items) for (const held of [item.base, item.pending, item.aside]) if (held !== null && held !== undefined) readable.add(await lineOf(held));
  const lines = [];
  for (const entry of trash) lines.push(await lineOf(entry));
  for (const line of lines) readable.add(line);
  readable.delete(null);
  const base = record?.base ? await lineOf(record.base) : null;
  const pending = record?.pending ? await lineOf(record.pending) : null;
  const waiting = record?.pendingDelete ?? null;
  const editEntry = waiting?.ofPending === true ? trash.find((one) => one.entryId === waiting.trashEntryId) : undefined;
  const others = [];
  for (const item of items) if (item.id !== x) others.push(await lineOf(item.pending ?? item.base));
  return {
    record, trash, lines, readable, base, waiting, others,
    edit: pending ?? (editEntry === undefined ? null : await lineOf(editEntry)),
    shown: waiting !== null ? null : pending ?? (record?.server?.deleted ? null : base),
    /** The device holds the last synced version, and no container of it opens. */
    lost: Boolean(record?.base) && base === null && !trash.some((one, i) => lines[i] !== null && sameContainer(one, record.base)),
    all: (await store.listTrash(vaultId)).length,
    asked: ((await store.listVaults()).find((one) => one.id === vaultId).reAsk ?? []).includes(x),
  };
}

/** Section 9 lets this text of the note go in a sync. */
function mayGo(line, before, after) {
  if (line !== before.base) return false; // an edit, a version kept aside and a trash copy never go
  if (before.waiting !== null) {
    // "The user can remove trash copies for good": the delete is through and the user removed its copy.
    const entryId = baseEntryIdOf(before.waiting);
    const through = after.record === null || after.record.server?.deleted === true;
    return through && entryId !== undefined && !before.trash.some((one) => one.entryId === entryId);
  }
  // The edit took its place: it was pushed, or the server has that text ("keeps nothing else").
  return before.edit !== null && after.shown === before.edit;
}

/** The same, with every blob as its digest: comparing 10 MiB byte by byte takes a second. */
const plain = (value) => JSON.stringify(value, (_key, one) => {
  if (one instanceof Uint8Array) return markOf(one);
  if (one === null || typeof one !== "object" || Array.isArray(one)) return one;
  return Object.fromEntries(Object.entries(one).sort(([a], [b]) => (a < b ? -1 : 1)));
});
const sameState = (one, other) => plain(one) === plain(other);

/** The rules that hold after every step; the broken ones, as sentences. */
async function broken(before, after, { sync = true, saved = false, fault = false, wrongRead = false } = {}) {
  const out = [];
  for (const line of before.readable) {
    if (after.readable.has(line)) continue;
    // A save of the user takes the place of an edit that was not pushed. One that a delete put in the trash stays there.
    if (sync ? mayGo(line, before, after) : saved && before.record.pending !== null && line === before.edit) continue;
    out.push(`the text "${line}" had a container that opens, and has none now`);
  }
  if (after.lines.filter((one) => one === null).length > before.lines.filter((one) => one === null).length) out.push("a container that does not open went to the trash");
  if (after.all > 1000) out.push(`${after.all} copies in the trash`);
  const copies = after.trash.filter((_one, i) => after.lines[i] !== null).map((one) => markOf(one.blob));
  const had = before.trash.filter((_one, i) => before.lines[i] !== null).map((one) => markOf(one.blob));
  if (copies.length - new Set(copies).size > had.length - new Set(had).size) out.push("a second copy of one container");
  // Of a damaged container only the data key says which one it is, when it was read with a wrong byte too.
  const stays = () => after.record?.base && (wrongRead ? sameContainer(after.record.base, before.record.base) : markOf(after.record.base.blob) === markOf(before.record.base.blob));
  if (before.lost && !stays() && !(sync && mayGo(null, before, after))) {
    out.push("the last synced version does not open, and it left the device");
  }
  const waitMark = after.record?.marks.some((one) => one === "trash-full" || one === "unreadable") === true;
  if (after.asked && !waitMark) out.push("a change waits and the note has no mark");
  if (!sync) return out;
  if (after.record?.marks.includes("trash-full") && !after.asked && after.waiting === null) out.push("nothing waits, and the note still says that the trash is full");
  const held = (seen) => [seen.record?.base, seen.record?.pending].map((one) => (one ? markOf(one.blob) : null)).join();
  const opens = (after.record?.base ? after.base !== null : true) && (after.record?.pending ? (await lineOf(after.record.pending)) !== null : true);
  if (!fault && after.record?.marks.includes("unreadable") && !after.asked && after.waiting === null && opens && held(before) !== held(after)) {
    out.push("the note took a version that opens, nothing waits, and it still says unreadable");
  }
  const gone = (seen) => seen.record?.server?.deleted === true && seen.record.pending === null;
  if (gone(after) && !gone(before) && !after.asked && waitMark) out.push("the note is deleted, and it still has the mark of a change that waits");
  if (before.waiting !== null && after.record !== null && after.waiting === null && !after.record.server?.deleted) {
    // The delete was dropped.
    const digest = before.base === null ? null : markOf(before.record.base.blob); // when it does not open: the first rule above
    if (digest !== null && !copies.includes(digest) && !mayGo(before.base, before, after)) out.push("the delete was dropped and the last synced version has no copy that opens");
    if (before.edit !== null && after.shown !== before.edit && !after.others.includes(before.edit)) out.push("the delete was dropped and its edit is no live text");
    if (!after.record.marks.includes("not-deleted-changed")) out.push("the delete was dropped without its mark");
  }
  return out;
}

/** Before a DELETE is sent: every copy it needs is on disk and opens. */
async function checkDelete(world) {
  const { record, trash, lines, base, waiting } = await look(world);
  if (waiting === null) return;
  if (record.base !== null) {
    const entryId = baseEntryIdOf(waiting);
    const removed = entryId !== undefined && !trash.some((one) => one.entryId === entryId);
    if (!removed && !trash.some((one, i) => lines[i] !== null && sameContainer(one, record.base))) world.broken.push("a DELETE is sent without a copy of the last synced version that opens");
    if (removed && base === null) world.broken.push("a DELETE is sent, the user removed the trash copy, and the last synced version does not open");
  }
  for (const [i, one] of trash.entries()) {
    if (lines[i] === null && [waiting.trashEntryId, waiting.baseEntryId].includes(one.entryId)) world.broken.push("a DELETE is sent and its trash copy does not open");
  }
}

/**
 * The note and the trash are what they were. A refused version is no changed
 * version: the delete stays "and it is sent with the revision the server reports".
 */
function unchanged(before, after) {
  const rest = (seen) => {
    const record = { ...seen.record };
    delete record.marks;
    delete record.updatedAt;
    if (after.record?.marks.includes("refused-version")) {
      delete record.server;
      if (record.pendingDelete) record.pendingDelete = { ...record.pendingDelete, atRevision: 0 };
    }
    return { record, trash: seen.trash, others: seen.others };
  };
  return sameState(rest(before), rest(after));
}

/** What a carried out change leaves, by the rules of "Deletes" and "Conflicts". */
function wrongResult(cell, before, after) {
  const out = [];
  const is = (what, got, want) => { if (!sameState(got, want)) out.push(`${what}: ${JSON.stringify(got)}, and section 9 says ${JSON.stringify(want)}`); };
  if (cell.comes === "tombstone") {
    // The edit of a live note is pushed again; everything else ends as a delete.
    is("the note", after.shown, cell.format === "live" && cell.edit ? "edit" : null);
    is("the delete that waits", after.waiting, null);
    return out;
  }
  const waited = cell.format !== "live";
  const newer = cell.count > 2;
  if (cell.base === "damaged" && cell.copy !== "readable") {
    // The note keeps what it holds. A text that cannot be compared with the held one is another text.
    is("the note", after.shown, cell.edit ? "edit" : cell.repaired ? "synced" : null);
    is("the conflict copies", after.others, cell.comes === "edit" ? [] : [cell.comes]);
    return out;
  }
  if (!waited && !cell.edit) {
    is("the note", after.shown, cell.comes === "theirs" && newer ? "theirs" : "synced");
    is("the conflict copies", after.others, cell.comes === "theirs" && !newer ? ["theirs"] : []);
    return out;
  }
  if (!cell.edit) {
    is("the note", after.shown, cell.comes);
    is("the conflict copies", after.others, []);
  } else if (cell.comes === "theirs" && (waited || newer)) {
    is("the note", after.shown, "theirs");
    is("the conflict copies", after.others, ["edit"]);
  } else {
    is("the note", after.shown, "edit");
    is("the conflict copies", after.others, cell.comes === "theirs" ? ["theirs"] : []);
  }
  if (waited) {
    is("the edit in the trash", after.lines.includes("edit"), false); // it is a live text again
    if (cell.edit && cell.comes === "theirs") is("the mark of the edit", after.record.marks.includes("edit-is-conflict-copy"), true);
  }
  is("the delete that waits", after.waiting, null);
  return out;
}

async function runCell(cell) {
  const world = await setUp(cell);
  const { engine, vaultId } = world;
  const before = await look(world);
  const answer = await engine[cell.road](vaultId);
  const after = await look(world);
  const wrong = [...world.broken, ...(await broken(before, after))];
  if (!answer.ok) wrong.push(`${cell.road} answers ${answer.code}`);
  const stopped = after.record?.marks.some((one) => one === "trash-full" || one === "unreadable") === true;
  if (stopped && !unchanged(before, after)) wrong.push("the change was not carried out, and the note or the trash is not what it was");
  const want = expected(cell);
  if (want !== null && stopped !== (want === "waits")) wrong.push(`section 9 says "${want}", the marks are ${JSON.stringify(after.record?.marks)}`);
  if (want === "carried-out" && !stopped) wrong.push(...wrongResult(cell, before, after));
  // With room again and a disk that writes, the next run carries everything out.
  world.noWrite = false;
  await makeRoom(world);
  await repairBase(world);
  const healed = await look(world);
  world.sent.length = 0;
  const later = await engine.syncVault(vaultId);
  const end = await look(world);
  if (!later.ok) wrong.push(`the next run answers ${later.code}`);
  wrong.push(...(await broken(healed, end)).map((one) => `next run: ${one}`), ...world.broken.splice(0).map((one) => `next run: ${one}`));
  if (cell.copy === "readable" || cell.copy === "absent") {
    if (end.asked || end.waiting !== null) wrong.push("with room again, the change still waits");
    const cellThen = stopped ? { ...cell, base: "readable" } : { ...cell, repaired: true };
    if (want !== null && cell.road === "syncVault") wrong.push(...wrongResult(cellThen, before, end).map((one) => `next run: ${one}`));
  }
  return wrong;
}

function report(failed, of) {
  const list = failed.slice(0, 40).map(([name, wrong]) => `  ${name}\n${[...new Set(wrong)].map((one) => `    - ${one}`).join("\n")}`).join("\n");
  assert.equal(failed.length, 0, `${failed.length} of ${of} break section 9:\n${list}`);
}

test("M1: every cell of the table keeps the rules of section 9 and ends as it says", async () => {
  const only = process.env.MATRIX_ONLY ?? "";
  const cells = allCells().filter((cell) => nameOf(cell).includes(only));
  const failed = [];
  for (const cell of cells) {
    const wrong = await runCell(cell);
    if (wrong.length > 0) failed.push([nameOf(cell), wrong]);
  }
  if (process.env.MATRIX_OUT) writeFileSync(process.env.MATRIX_OUT, failed.map(([name, wrong]) => `${name}\t${[...new Set(wrong)].join(" | ")}\n`).join(""));
  report(failed, cells.length);
});

// --- the user's half of the table --------------------------------------------

const USER_AXES = {
  /** Takes the delete back by the entry of the text on the screen, or by the one of the last synced version; saves; saves a text written on the last synced one. */
  act: ["undo", "undo-base", "save", "save-on-synced"],
  format: AXES.format,
  edit: AXES.edit,
  copy: ["readable", "damaged", "absent"],
  base: AXES.base,
  trash: ["room", "full"],
  /** Nothing new on the server, or a newer version or a delete that this device asked for already and could not carry out. */
  comes: ["nothing", "theirs", "tombstone"],
  /** The good trash copy opens; its first read in the act fails; every read of it in the act fails. */
  copyReads: ["yes", "not-once", "not-at-all"],
  /** The trash copy of the edit opens; the disk gives it once with a wrong byte; it is damaged on the disk. */
  editCopy: ["readable", "wrong-byte", "damaged"],
};

function userCells() {
  let cells = [{}];
  for (const [axis, values] of Object.entries(USER_AXES)) cells = cells.flatMap((cell) => values.map((value) => ({ ...cell, [axis]: value })));
  return cells.filter((cell) => {
    if (cell.format === "older-none" && cell.edit) return false;
    if (cell.format === "older-edit" && !cell.edit) return false;
    if (cell.act.startsWith("undo") && (cell.format === "live" || cell.format === "older-none")) return false; // no delete, or no entry of it
    if (cell.act === "undo" && !cell.edit && cell.copy === "absent") return false; // the entry is gone
    if (cell.act === "undo-base" && (cell.format !== "today" || !cell.edit || cell.copy === "absent")) return false;
    if (cell.comes !== "nothing" && !changeStops(cell)) return false; // no change waits when the user acts
    if (cell.copyReads !== "yes" && (cell.copy !== "readable" || cell.base !== "damaged")) return false; // the act does not need that read
    if (cell.editCopy !== "readable" && !(cell.act.startsWith("undo") && cell.edit)) return false; // the act does not give the edit back
    return true;
  });
}

const changeStops = (cell) => expected({ ...cell, road: "syncVault", count: 6 }) === "waits";

/** What section 9 says the user has after the act, before anything is sent. */
function afterAct(cell) {
  // An act that drops a delete removes its copy, so the note takes the good container first. A save on a
  // live note removes no copy: the container that does not open stays, and the good copy stays in the trash.
  // A copy that could not be read in the act gives nothing back, and it stays in the trash.
  const syncedOpens = cell.base === "readable" || (cell.copy === "readable" && cell.format !== "live" && cell.copyReads === "yes");
  const synced = syncedOpens ? "synced" : null;
  if (cell.act.startsWith("undo")) {
    // "the note is then as it was before the delete, and an edit that was not pushed is back too".
    return { shown: cell.edit ? "edit" : synced, base: synced, waits: false, others: [], edit: false };
  }
  // The text the device holds: the edit of a live note, else the last synced version, also when a delete waits.
  const held = cell.format === "live" && cell.edit ? "edit" : synced;
  if (cell.act === "save" || held === "synced") {
    // "An edit that the delete put in the trash is not live again": its copy stays.
    return { shown: "save", base: synced, waits: false, others: [], edit: cell.edit && cell.format !== "live" };
  }
  // A save written on another text than the device holds is a conflict copy, and the note is not written.
  const waits = cell.format !== "live";
  return { shown: waits ? null : cell.edit ? "edit" : null, base: cell.base === "readable" ? "synced" : null, waits, others: ["save"], edit: waits && cell.edit };
}

async function runUserCell(cell) {
  const world = await setUp({ ...cell, count: 6 });
  const { engine, store, vaultId, x } = world;
  const wrong = [];
  const is = (what, got, want) => { if (!sameState(got, want)) wrong.push(`${what}: ${JSON.stringify(got)}, and section 9 says ${JSON.stringify(want)}`); };
  if (cell.comes !== "nothing") {
    assert.ok((await engine.pullVault(vaultId)).ok);
    if (!(await look(world)).asked) wrong.push("the change from the server does not wait");
  }
  if (cell.editCopy === "damaged") {
    const { trashEntryId } = (await store.getItem(vaultId, x)).pendingDelete;
    const entry = (await trashOf(world)).find((one) => one.entryId === trashEntryId);
    await world.put({ vaultId, trash: [{ ...entry, blob: flip(entry.blob) }] });
  }
  const before = await look(world);
  if (cell.editCopy !== "readable") {
    // The edit cannot be given back, so nothing is: no part of the undo is carried out.
    const { trashEntryId, baseEntryId } = before.waiting;
    const undo = () => engine.restoreFromTrash(vaultId, cell.act === "undo" ? trashEntryId : baseEntryId);
    if (cell.editCopy === "wrong-byte") world.wrongByte = trashEntryId;
    is("the undo", await undo(), { ok: false, code: "unreadable" });
    const after = await look(world);
    is("the note and the trash", [after.record, after.trash], [before.record, before.trash]);
    if (cell.editCopy === "damaged") {
      // The delete is not sent on a copy that does not open: the next run keeps everything.
      assert.ok((await engine.syncVault(vaultId)).ok);
      const next = await look(world);
      wrong.push(...[...world.broken.splice(0), ...(await broken(after, next))].map((one) => `next run: ${one}`));
      return wrong;
    }
  }
  if (cell.copyReads !== "yes") {
    const copies = new Set(before.trash.filter((_one, i) => before.lines[i] === "synced").map((one) => markOf(one.blob)));
    let failed = 0;
    world.fails = (blob) => copies.has(markOf(blob)) && (failed += 1) <= (cell.copyReads === "not-once" ? 1 : Infinity);
  }
  let answer;
  if (cell.act.startsWith("undo")) {
    const { trashEntryId, baseEntryId } = before.waiting;
    answer = await engine.restoreFromTrash(vaultId, cell.act === "undo" ? trashEntryId : baseEntryId);
  } else {
    answer = await engine.saveNote(vaultId, x, textOf("save", 1), cell.act === "save" ? undefined : { text: textOf("synced", 2) });
  }
  world.fails = null;
  if (!answer.ok) return [...wrong, `${cell.act} answers ${answer.code}`];
  const after = await look(world);
  wrong.push(...(await broken(before, after, { sync: false, saved: cell.act.startsWith("save") })));
  const want = afterAct(cell);
  is("the note", after.shown, want.shown);
  is("the last synced version", after.base, want.base);
  is("a delete waits", after.waiting !== null, want.waits);
  is("the conflict copies", after.others, want.others);
  is("the edit in the trash", after.lines.includes("edit"), want.edit);
  is("a change waits", after.asked, before.asked);
  if (cell.act.startsWith("undo") && !after.asked) is("the mark unreadable", after.record.marks.includes("unreadable"), want.base === null);
  // The next run, with the disk as it is: the rules hold.
  assert.ok((await engine.syncVault(vaultId)).ok);
  const next = await look(world);
  wrong.push(...[...world.broken.splice(0), ...(await broken(after, next))].map((one) => `next run: ${one}`));
  if (cell.comes === "nothing" && !want.waits) {
    const row = world.server.state().get(vaultId).items.get(x);
    is("next run: a delete is on the server", row.deleted, false);
    is("next run: the note", next.shown, want.shown);
  }
  // With room, and a disk that reads the last synced version again, everything is carried out.
  await makeRoom(world);
  await repairBase(world);
  const healed = await look(world);
  assert.ok((await engine.syncVault(vaultId)).ok);
  const end = await look(world);
  wrong.push(...[...world.broken.splice(0), ...(await broken(healed, end))].map((one) => `last run: ${one}`));
  if (cell.copy !== "damaged" && (end.asked || end.waiting !== null)) wrong.push("last run: a change still waits");
  if (want.shown === "save" || want.others.length > 0) {
    if (![end.shown, ...end.others].includes("save")) wrong.push("last run: the save of the user is no live text");
  }
  assert.ok((await store.listItems(vaultId)).length > 0);
  return wrong;
}

test("M3: a user who takes a delete back or saves over it keeps the rules of section 9 in every cell", async () => {
  const only = process.env.MATRIX_ONLY ?? "";
  const cells = userCells().filter((cell) => nameOf(cell).includes(only));
  const failed = [];
  for (const cell of cells) {
    const wrong = await runUserCell(cell);
    if (wrong.length > 0) failed.push([nameOf(cell), wrong]);
  }
  if (process.env.MATRIX_OUT) writeFileSync(`${process.env.MATRIX_OUT}.user`, failed.map(([name, wrong]) => `${name}\t${[...new Set(wrong)].join(" | ")}\n`).join(""));
  report(failed, cells.length);
});

// --- random runs from the same table -----------------------------------------

/** What the table would call the state of the note now, with the change that waits on the server. */
function cellOf(world, seen, comes) {
  const { record, trash, lines, waiting } = seen;
  if (record === null || record.base === null || comes === null) return null;
  const digest = digestOf(record.base.blob);
  const copies = trash.map((one, i) => ({ opens: lines[i] !== null, same: one.digest === digest || sameContainer(one, record.base) })).filter((one) => one.same);
  return {
    format: waiting === null ? "live" : waiting.trashEntryId === undefined ? "older-none" : waiting.ofPending === true && waiting.baseEntryId === undefined ? "older-edit" : "today",
    copy: copies.some((one) => one.opens) ? "readable" : copies.length > 0 ? "damaged" : "absent",
    base: seen.base === null ? "damaged" : "readable",
    trash: world.noWrite ? "no-write" : seen.all >= 1000 ? "full" : "room",
    comes: comes.kind,
    count: comes.kind === "tombstone" ? "none" : comes.count < record.highestCount ? "lower" : comes.count === record.highestCount ? "same" : "higher",
  };
}

const ACTIONS = ["edit", "delete", "older", "take-back", "damage", "damage-base", "damage-edit", "remove", "fill", "room", "disk", "version", "version", "version", "refused", "tombstone", "sync", "sync", "push", "push"];

async function randomRun(seed, tally) {
  const pick = random(seed);
  const one = (list) => list[pick(list.length)];
  const starts = allCells().filter((cell) => cell.copy !== "oversized");
  const start = one(starts);
  const world = await setUp(start);
  const { engine, put, server, vaultId, x } = world;
  const trail = [`start: ${nameOf(start)}`];
  let comes = { kind: start.comes, count: start.count };
  let texts = 0;
  let seen = await look(world);
  for (let step = 0; step < 14; step += 1) {
    const action = step === 0 ? start.road : one(ACTIONS);
    const before = seen;
    const { record, waiting } = before;
    let sync = false;
    let said = "";
    world.clock.value += 60_000;
    // In one step of four, one read of the engine fails.
    const fault = step > 0 && pick(4) === 0;
    let reads = fault ? 1 + pick(8) : 0;
    world.fails = fault ? () => (reads -= 1) === 0 : null;
    // In one of three other steps, one read of the disk gives a wrong byte without an error.
    const wrongRead = step > 0 && !fault && (seed + step) % 3 === 1 ? 1 + ((seed * 7 + step) % 10) : 0;
    world.wrongRead = wrongRead;
    if (action === "edit") said = (await engine.saveNote(vaultId, x, textOf(`edit-${(texts += 1)}`, record?.highestCount ?? 1))).code ?? "ok";
    else if (action === "delete") said = (await engine.deleteNote(vaultId, x)).code ?? "ok";
    else if (action === "take-back" && before.trash.length > 0) {
      // In one of three, the trash copy of the edit is read with a wrong byte.
      if ((seed + step) % 3 === 0 && waiting?.ofPending === true) world.wrongByte = waiting.trashEntryId;
      said = (await engine.restoreFromTrash(vaultId, one(before.trash).entryId)).code ?? "ok";
      world.wrongByte = null;
    }
    else if (action === "fill") await fill(world);
    else if (action === "room") await makeRoom(world);
    else if (action === "disk") world.noWrite = !world.noWrite;
    else if (action === "older" && waiting?.trashEntryId !== undefined) {
      const format = waiting.ofPending === true ? "older-edit" : "older-none";
      await asOlder(world, format);
      said = format;
    } else if ((action === "damage" || action === "remove") && record?.base) {
      const entry = before.trash.find((held) => sameContainer(held, record.base));
      if (entry !== undefined && action === "damage") await put({ vaultId, trash: [{ ...entry, blob: flip(entry.blob) }] });
      if (entry !== undefined && action === "remove") await put({ vaultId, removedTrash: [entry.entryId] });
      said = entry === undefined ? "no copy" : "ok";
    } else if (action === "damage-base" && record?.base) {
      await damageBase(world);
    } else if (action === "damage-edit" && waiting?.ofPending === true) {
      const entry = before.trash.find((held) => held.entryId === waiting.trashEntryId);
      if (entry !== undefined) await put({ vaultId, trash: [{ ...entry, blob: flip(entry.blob) }] });
    } else if (action === "version") {
      const kind = one(["synced", "edit", "theirs"]);
      const line = kind === "synced" ? before.base : kind === "edit" ? before.edit : `theirs-${(texts += 1)}`;
      if (line !== null) {
        const highest = record?.highestCount ?? 1;
        comes = { kind, count: Math.max(1, highest + one([-1, 0, 3])) };
        await versionComes(world, line, comes.count);
        said = `${kind} "${line}" ${comes.count}`;
      }
    } else if (action === "refused") {
      const row = server.state().get(vaultId).items.get(x);
      if (row !== undefined && !row.deleted) {
        server.setFaults([{ kind: "server-write", itemId: x, blob: new Uint8Array(48).fill((texts += 1)), dekWrapped: "k".repeat(80) }]);
        await server.fetch("/", { method: "GET" }); // the version lands with the next request
        comes = null; // no cell of the table
      }
    } else if (action === "tombstone") {
      const row = server.state().get(vaultId).items.get(x);
      if (row !== undefined && !row.deleted) { await tombstoneComes(world); comes = { kind: "tombstone" }; }
    } else if (["sync", "push", "syncVault", "pushVault"].includes(action)) {
      sync = true;
      const cell = cellOf(world, before, comes);
      const road = action.startsWith("sync") ? "syncVault" : "pushVault";
      if (cell !== null && (road === "syncVault" || before.waiting !== null || before.edit !== null)) tally.push({ road, ...cell });
      const answer = await engine[road](vaultId);
      // A read that failed can end the run: the rules hold for what it left.
      assert.ok(answer.ok || (((fault && reads <= 0) || (wrongRead > 0 && world.wrongRead === 0)) && answer.code === "internal"), `seed ${seed}: ${JSON.stringify(answer)}\n${trail.join("\n")}`);
      said = answer.ok ? answer.value.code ?? "ok" : answer.code;
      comes = null;
    }
    world.fails = null;
    const readWrongly = wrongRead > 0 && world.wrongRead === 0;
    world.wrongRead = 0;
    trail.push(`${step}: ${action} ${said}${fault && reads <= 0 ? " (one read failed)" : ""}${readWrongly ? ` (read ${wrongRead} had a wrong byte)` : ""}`);
    seen = await look(world);
    if (["damage", "damage-base", "damage-edit", "remove", "older"].includes(action)) continue; // the test itself took that copy
    const wrong = [...world.broken.splice(0), ...(await broken(before, seen, { sync, saved: action === "edit", fault: fault || readWrongly, wrongRead: readWrongly }))];
    if (wrong.length > 0) return `seed ${seed}\n${trail.map((said) => `      ${said}`).join("\n")}\n    - ${wrong.join("\n    - ")}`;
  }
  return null;
}

test("M2: random runs through the table keep the rules after every step, and reach every pair of the table", async () => {
  const from = Number(process.env.MATRIX_SEED ?? 1);
  const runs = Number(process.env.MATRIX_RUNS ?? 400);
  const tally = [];
  const failed = [];
  for (let seed = from; seed < from + runs; seed += 1) {
    const wrong = await randomRun(seed, tally);
    if (wrong !== null) failed.push(wrong);
  }
  assert.equal(failed.length, 0, `${failed.length} of ${runs} runs break section 9:\n${failed.slice(0, 8).join("\n")}`);
  if (runs < 400) return; // too few to reach every pair
  const values = {
    road: AXES.road, format: AXES.format, copy: ["readable", "damaged", "absent"], base: AXES.base, trash: AXES.trash,
    comes: AXES.comes, count: ["lower", "same", "higher"],
  };
  const missing = [];
  const axes = Object.keys(values);
  for (const [i, a] of axes.entries()) for (const b of axes.slice(i + 1)) for (const va of values[a]) for (const vb of values[b]) {
    if ([va, vb].includes("tombstone") && [a, b].includes("count")) continue; // a delete has no count
    if ([va, vb].includes("older-none") && [va, vb].includes("edit")) continue; // that app dropped the edit
    if (!tally.some((cell) => cell[a] === va && cell[b] === vb)) missing.push(`${a}=${va} ${b}=${vb}`);
  }
  assert.deepEqual(missing, [], "pairs of the table no random run reached");
});
