// The read side (brief section 7): the memory store and the test crypto of
// sync.test.mjs's harness. No transport here: vaults that need no server are
// put in the store directly, and records that need a base or a pendingDelete
// are committed directly, which is what a sync leaves behind.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createMemoryVaultStore } from "./memory-store.ts";
import { createSyncEngine } from "./sync.ts";
import { ReadStopped, readVaultViews, readNoteViews, readNoteText, readTrashCount } from "./read.ts";
import { encryptItem, decryptItem } from "../crypto/item.ts";
import { b64urlEncode, b64urlDecode, concatBytes } from "../crypto/bytes.ts";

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

const encoder = new TextEncoder();
const BAD_UTF8 = new Uint8Array([0x41, 0xff, 0xfe, 0x0a]);
const META = { v: 1, name: "x.md", mime: "text/markdown", kind: "text" };
const metaFor = (id) => ({ ...META, id });

function note(path, bodyLines, { title, tags, count = 1 } = {}) {
  const lines = ["---", `path: ${path}`];
  if (title !== undefined) lines.push(`title: ${title}`);
  if (tags !== undefined) lines.push(`tags: [${tags.join(", ")}]`);
  lines.push(`dx-save-count: ${count}`, "---", ...bodyLines);
  return lines.join("\n") + "\n";
}

function liveRecord(vaultId, id, base, extra = {}) {
  return {
    vaultId, id,
    server: { revision: 1, seq: 1, deleted: false, updatedAt: "2026-12-18T00:00:00Z" },
    base,
    highestCount: 1, highestCountDigest: "digest",
    pending: null, pendingDelete: null, aside: null, marks: [], answered: [], updatedAt: 1,
    ...extra,
  };
}

/** A read context over the store and crypto, with the lock rule of the client. */
function makeContext(store, crypto, state) {
  return {
    store,
    crypto,
    check() {
      if (state !== undefined && !state.unlocked) throw new ReadStopped("locked");
    },
  };
}

/** A vault with notes made by the engine (real pending containers, counts, ids). */
async function makeVault(paths) {
  const store = createMemoryVaultStore();
  const counts = { seal: 0, open: 0 };
  const crypto = makeCrypto(counts);
  const clock = { value: 1_000_000 };
  const session = {
    account: { user: "a" },
    unlocked: true,
    capture() { return this.account; },
    assert(guard) { if (guard !== this.account) throw new Error("the account moved"); },
    isUnlocked() { return this.unlocked; },
  };
  const engine = createSyncEngine({ store, transport: {}, crypto, session, now: () => clock.value });
  const vaultId = "vault-1";
  await store.putVaults([{ id: vaultId, name: null, cursor: 0, goneOnServer: false, createdAt: 1, updatedAt: 1 }]);
  const ids = [];
  for (const path of paths) {
    const made = await engine.createNote(vaultId, note(path, ["body of " + path], { tags: path === "a/c.md" ? ["tag-one"] : undefined }));
    assert.ok(made.ok, `createNote ${path} failed: ${JSON.stringify(made)}`);
    ids.push(made.value.id);
  }
  return { store, crypto, counts, engine, clock, vaultId, ids };
}

test("R1: the order is fold(path), then path", async () => {
  const { store, crypto, vaultId } = await makeVault(["b.md", "A/d.md", "a/c.md", "Projects/plan.md", "projects/x.md"]);
  const read = await readNoteViews(makeContext(store, crypto), vaultId);
  assert.ok(read.ok, JSON.stringify(read));
  assert.deepEqual(
    read.value.map((view) => view.path),
    ["a/c.md", "A/d.md", "b.md", "Projects/plan.md", "projects/x.md"],
  );
  const withTags = read.value.find((view) => view.path === "a/c.md");
  assert.deepEqual(withTags.tags, ["tag-one"]);
  assert.equal(withTags.title, "c", "the title falls back to the stem");
});

test("R2: an unreadable base is last, unreadable, with no path", async () => {
  const { store, crypto, counts, vaultId, ids } = await makeVault(["z-first.md", "z-second.md"]);
  // A record whose base does not open: the container's bytes are paired with
  // another seal's wrapped key, so the data key never matches (as S57 does).
  const other = makeCrypto({ seal: 0, open: 0 });
  const sealedBlob = await crypto.seal(encoder.encode(note("wrong.md", ["lost bytes"])), { v: 1, name: "wrong.md", mime: "text/markdown", kind: "text" });
  const sealedWrap = await other.seal(encoder.encode("another seal"), { v: 1, name: "wrong.md", mime: "text/markdown", kind: "text" });
  const id = "unreadable-one";
  await store.commit({
    vaultId,
    items: [liveRecord(vaultId, id, { blob: sealedBlob.blob, dekWrapped: sealedWrap.dekWrapped })],
  });
  const opensBefore = counts.open;
  const read = await readNoteViews(makeContext(store, crypto), vaultId);
  assert.ok(read.ok, JSON.stringify(read));
  assert.deepEqual(read.value.map((view) => view.id), [...ids, id]);
  const last = read.value[read.value.length - 1];
  assert.equal(last.unreadable, true);
  assert.equal(last.path, null);
  assert.equal(last.title, "");
  assert.deepEqual(last.tags, []);
  assert.ok(counts.open > opensBefore, "the unreadable base was opened");
});

test("R3: a pendingDelete record is not listed; readNoteText still reads it", async () => {
  const { store, crypto, vaultId, ids } = await makeVault(["gone.md"]);
  const record = await store.getItem(vaultId, ids[0]);
  await store.commit({
    vaultId,
    items: [{
      ...record,
      pending: null,
      base: record.pending,
      server: { revision: 1, seq: 1, deleted: false, updatedAt: "2026-12-18T00:00:00Z" },
      pendingDelete: { atRevision: 0 },
    }],
  });
  const listed = await readNoteViews(makeContext(store, crypto), vaultId);
  assert.ok(listed.ok);
  assert.equal(listed.value.length, 0, "the pendingDelete note is not listed");
  const text = await readNoteText(makeContext(store, crypto), vaultId, ids[0]);
  assert.ok(text.ok, JSON.stringify(text));
  assert.ok(!("code" in text.value), "the note is found");
  assert.equal(text.value.pendingDelete, true);
  assert.equal(text.value.path, "gone.md");
});

test("R4: the pending text while there is a pending, the base text after a sync", async () => {
  const { store, crypto, vaultId, ids } = await makeVault(["plan.md"]);
  const id = ids[0];
  const pending = await readNoteText(makeContext(store, crypto), vaultId, id);
  assert.ok(pending.ok);
  assert.equal(pending.value.pending, true);
  assert.ok(pending.value.text.includes("body of plan.md"));
  // A sync promotes the pending to the base; the base holds another text.
  const record = await store.getItem(vaultId, id);
  const sealedBase = await makeCrypto({ seal: 0, open: 0 }).seal(encoder.encode(note("plan.md", ["base text"], { count: 2 })), { v: 1, id, name: "plan.md", mime: "text/markdown", kind: "text" });
  await store.commit({
    vaultId,
    items: [{
      ...record,
      pending: null,
      base: { blob: sealedBase.blob, dekWrapped: sealedBase.dekWrapped },
      server: { revision: 1, seq: 1, deleted: false, updatedAt: "2026-12-18T00:00:00Z" },
      highestCount: 2,
    }],
  });
  const base = await readNoteText(makeContext(store, crypto), vaultId, id);
  assert.ok(base.ok);
  assert.equal(base.value.pending, false);
  assert.ok(base.value.text.includes("base text"));
  assert.ok(!base.value.text.includes("body of plan.md"));
});

test("R6: a vault whose name container does not open is nameUnreadable", async () => {
  const { store, crypto, vaultId } = await makeVault(["one.md"]);
  const other = makeCrypto({ seal: 0, open: 0 });
  const sealedBlob = await crypto.seal(encoder.encode("Work"), { v: 1, name: "vault", mime: "text/plain", kind: "text" });
  const sealedWrap = await other.seal(encoder.encode("another seal"), { v: 1, name: "vault", mime: "text/plain", kind: "text" });
  await store.putVaults([{ id: "work-vault", name: { blob: sealedBlob.blob, dekWrapped: sealedWrap.dekWrapped }, cursor: 0, goneOnServer: false, createdAt: 1, updatedAt: 1 }]);
  const read = await readVaultViews(makeContext(store, crypto));
  assert.ok(read.ok, JSON.stringify(read));
  const broken = read.value.find((view) => view.id === "work-vault");
  assert.equal(broken.name, null);
  assert.equal(broken.nameUnreadable, true);
  const unnamed = read.value.find((view) => view.id === vaultId);
  assert.equal(unnamed.name, null);
  assert.equal(unnamed.nameUnreadable, false, "an unnamed vault has no name container");
  assert.equal(unnamed.items, 1);
});

test("R8: a base that opens but is not UTF-8 is last, unreadable, with no path", async () => {
  const { store, crypto, vaultId, ids } = await makeVault(["z-first.md", "z-second.md"]);
  const sealed = await crypto.seal(BAD_UTF8, metaFor("utf8-one"));
  const id = "utf8-one";
  await store.commit({ vaultId, items: [liveRecord(vaultId, id, { blob: sealed.blob, dekWrapped: sealed.dekWrapped })] });
  const read = await readNoteViews(makeContext(store, crypto), vaultId);
  assert.ok(read.ok, JSON.stringify(read));
  assert.deepEqual(read.value.map((view) => view.id), [...ids, id]);
  const last = read.value[read.value.length - 1];
  assert.equal(last.unreadable, true);
  assert.equal(last.path, null);
  assert.equal(last.title, "");
  assert.deepEqual(last.tags, []);
  assert.deepEqual(last.problems, []);
});

test("R10: readNoteText answers unreadable for a shut container and one that is not UTF-8", async () => {
  const { store, crypto, vaultId, ids } = await makeVault(["plan.md"]);
  // Not UTF-8.
  const bad = await crypto.seal(BAD_UTF8, metaFor("utf8-one"));
  await store.commit({ vaultId, items: [liveRecord(vaultId, "utf8-one", { blob: bad.blob, dekWrapped: bad.dekWrapped })] });
  const badRead = await readNoteText(makeContext(store, crypto), vaultId, "utf8-one");
  assert.ok(badRead.ok, JSON.stringify(badRead));
  assert.ok(!("code" in badRead.value));
  assert.equal(badRead.value.unreadable, true);
  assert.equal(badRead.value.text, "");
  assert.equal(badRead.value.path, null);
  // Does not open: the container's bytes paired with another seal's wrapped key.
  const other = makeCrypto({ seal: 0, open: 0 });
  const sealedBlob = await crypto.seal(encoder.encode(note("wrong.md", ["lost bytes"])), META);
  const sealedWrap = await other.seal(encoder.encode("another seal"), META);
  await store.commit({ vaultId, items: [liveRecord(vaultId, "shut-one", { blob: sealedBlob.blob, dekWrapped: sealedWrap.dekWrapped })] });
  const shutRead = await readNoteText(makeContext(store, crypto), vaultId, "shut-one");
  assert.ok(shutRead.ok, JSON.stringify(shutRead));
  assert.ok(!("code" in shutRead.value));
  assert.equal(shutRead.value.unreadable, true);
  assert.equal(shutRead.value.text, "");
  // A good note answers unreadable: false, so a page can tell the two apart.
  const good = await readNoteText(makeContext(store, crypto), vaultId, ids[0]);
  assert.ok(good.ok, JSON.stringify(good));
  assert.ok(!("code" in good.value));
  assert.equal(good.value.unreadable, false);
  assert.ok(good.value.text.includes("body of plan.md"));
});

test("R7: a lock during the third open of the read stops it; at most 8 opens started", async () => {
  const paths = Array.from({ length: 10 }, (_, index) => `note-${index}.md`);
  const { store, counts, vaultId } = await makeVault(paths);
  // Setup itself opens containers (the engine's path rules); the hook arms
  // on the third open of the read.
  const opensBefore = counts.open;
  const state = { unlocked: true };
  const crypto = {
    async seal() { throw new Error("not used here"); },
    async open(blob, dekWrapped) {
      counts.open += 1;
      if (counts.open - opensBefore === 3) {
        state.unlocked = false;
        throw new Error("INVALID_STATE: the key is locked");
      }
      const { decryptItem } = await import("../crypto/item.ts");
      return decryptItem(blob, b64urlDecode(dekWrapped).slice(0, 32));
    },
  };
  const ctx = makeContext(store, crypto, state);
  const progress = [];
  const read = await readNoteViews(ctx, vaultId, (done, total) => progress.push([done, total]));
  assert.deepEqual(read, { ok: false, code: "locked" });
  assert.equal(counts.open - opensBefore, 8, "at most 8 opens were started: none after the lock was seen");
  assert.ok(progress.every(([, total]) => total === 10), "progress reports the total of 10");
});

test("R11: conflictCopy comes from a string `dx-conflict-copy-of` in the front matter, never from the name", async () => {
  const { store, crypto, vaultId } = await makeVault(["plan.md"]);
  const copyText = [
    "---",
    "path: copy.md",
    "title: Copy (conflict copy)",
    "dx-conflict-copy-of: 11111111-2222-4333-8444-777777777777",
    "dx-save-count: 1",
    "---",
    "the other version",
  ].join("\n") + "\n";
  // A title that ends in "(conflict copy)" but no key: never a conflict copy (rule 11).
  const plainText = note("plain.md", ["a normal note"], { title: "Plain (conflict copy)" });
  const sealedCopy = await crypto.seal(encoder.encode(copyText), metaFor("copy-one"));
  const sealedPlain = await crypto.seal(encoder.encode(plainText), metaFor("plain-one"));
  await store.commit({
    vaultId,
    items: [
      liveRecord(vaultId, "copy-one", { blob: sealedCopy.blob, dekWrapped: sealedCopy.dekWrapped }),
      liveRecord(vaultId, "plain-one", { blob: sealedPlain.blob, dekWrapped: sealedPlain.dekWrapped }),
    ],
  });
  const read = await readNoteViews(makeContext(store, crypto), vaultId);
  assert.ok(read.ok, JSON.stringify(read));
  const copy = read.value.find((view) => view.id === "copy-one");
  const plain = read.value.find((view) => view.id === "plain-one");
  assert.equal(copy.conflictCopy, true, "the key makes the conflict copy");
  assert.equal(plain.conflictCopy, false, "a title is never a conflict copy");
  // An unreadable note has both facts false.
  const bad = await crypto.seal(BAD_UTF8, META);
  await store.commit({ vaultId, items: [liveRecord(vaultId, "utf8-one", { blob: bad.blob, dekWrapped: bad.dekWrapped })] });
  const withBad = await readNoteViews(makeContext(store, crypto), vaultId);
  assert.ok(withBad.ok, JSON.stringify(withBad));
  assert.equal(withBad.value.find((view) => view.id === "utf8-one").conflictCopy, false);
  // The text view carries the same fact.
  const copyTextRead = await readNoteText(makeContext(store, crypto), vaultId, "copy-one");
  assert.ok(copyTextRead.ok, JSON.stringify(copyTextRead));
  assert.ok(!("code" in copyTextRead.value));
  assert.equal(copyTextRead.value.conflictCopy, true);
  const plainTextRead = await readNoteText(makeContext(store, crypto), vaultId, "plain-one");
  assert.ok(plainTextRead.ok, JSON.stringify(plainTextRead));
  assert.ok(!("code" in plainTextRead.value));
  assert.equal(plainTextRead.value.conflictCopy, false);
});

test("R12: neverPush is true only for a pending marked neverPush", async () => {
  const { store, engine, crypto, vaultId, ids } = await makeVault(["plan.md", "other.md"]);
  // An offline edit makes a normal pending: neverPush false.
  const saved = await engine.saveNote(vaultId, ids[0], note("plan.md", ["edited here"]));
  assert.ok(saved.ok, JSON.stringify(saved));
  let read = await readNoteViews(makeContext(store, crypto), vaultId);
  assert.ok(read.ok, JSON.stringify(read));
  const before = read.value.find((view) => view.id === ids[0]);
  assert.equal(before.pending, true);
  assert.equal(before.neverPush, false);
  // A note with no pending: neverPush false.
  assert.equal(read.value.find((view) => view.id === ids[1]).neverPush, false);
  // Mark the pending neverPush: the view answers true.
  const record = await store.getItem(vaultId, ids[0]);
  assert.ok(record !== null && record.pending !== null);
  await store.commit({ vaultId, items: [{ ...record, pending: { ...record.pending, neverPush: true } }] });
  read = await readNoteViews(makeContext(store, crypto), vaultId);
  assert.ok(read.ok, JSON.stringify(read));
  assert.equal(read.value.find((view) => view.id === ids[0]).neverPush, true);
  // The text view answers the same.
  const text = await readNoteText(makeContext(store, crypto), vaultId, ids[0]);
  assert.ok(text.ok, JSON.stringify(text));
  assert.ok(!("code" in text.value));
  assert.equal(text.value.neverPush, true);
});

test("R13: readNoteText carries the note's problems", async () => {
  const { store, crypto, vaultId, ids } = await makeVault(["good.md"]);
  // A note whose title is not a valid string: the list shows needs-fix, and Read must show it too.
  const badText = "---\npath: bad.md\ntitle: [a, b]\ndx-save-count: 1\n---\nbody\n";
  const sealedBad = await crypto.seal(encoder.encode(badText), metaFor("bad-title"));
  await store.commit({ vaultId, items: [liveRecord(vaultId, "bad-title", { blob: sealedBad.blob, dekWrapped: sealedBad.dekWrapped })] });
  const bad = await readNoteText(makeContext(store, crypto), vaultId, "bad-title");
  assert.ok(bad.ok, JSON.stringify(bad));
  assert.ok(!("code" in bad.value));
  assert.deepEqual(bad.value.problems, ["title-invalid"]);
  assert.equal(bad.value.unreadable, false);
  // A good note has no problems.
  const good = await readNoteText(makeContext(store, crypto), vaultId, ids[0]);
  assert.ok(good.ok, JSON.stringify(good));
  assert.ok(!("code" in good.value));
  assert.deepEqual(good.value.problems, []);
  // An unreadable note has no problems either.
  const badBytes = await crypto.seal(BAD_UTF8, META);
  await store.commit({ vaultId, items: [liveRecord(vaultId, "utf8-one", { blob: badBytes.blob, dekWrapped: badBytes.dekWrapped })] });
  const unreadable = await readNoteText(makeContext(store, crypto), vaultId, "utf8-one");
  assert.ok(unreadable.ok, JSON.stringify(unreadable));
  assert.ok(!("code" in unreadable.value));
  assert.deepEqual(unreadable.value.problems, []);
});

test("R14: a container of another note is never shown under this id", async () => {
  const { store, crypto, vaultId, ids } = await makeVault(["plan.md", "secret.md"]);
  const other = await store.getItem(vaultId, ids[1]);
  const mine = await store.getItem(vaultId, ids[0]);
  await store.commit({ vaultId, items: [{ ...mine, pending: other.pending }] });
  const text = await readNoteText(makeContext(store, crypto), vaultId, ids[0]);
  assert.ok(text.ok);
  assert.equal(text.value.unreadable, true);
  assert.equal(text.value.text, "");
  assert.equal(text.value.path, null);
  const list = await readNoteViews(makeContext(store, crypto), vaultId);
  assert.ok(list.ok);
  const view = list.value.find((one) => one.id === ids[0]);
  assert.equal(view.unreadable, true);
  assert.equal(view.title, "");
});

test("R15: a note without an id in its meta, or with another meta form, is not shown", async () => {
  const { store, crypto, vaultId } = await makeVault([]);
  const bodyBytes = encoder.encode(note("x.md", ["must not show"]));
  const forms = {
    "no-id": META,
    "plain-mime": { ...metaFor("plain-mime"), mime: "text/plain" },
    "binary-kind": { ...metaFor("binary-kind"), kind: "binary" },
  };
  for (const [id, meta] of Object.entries(forms)) {
    const sealed = await crypto.seal(bodyBytes, meta);
    await store.commit({ vaultId, items: [liveRecord(vaultId, id, { blob: sealed.blob, dekWrapped: sealed.dekWrapped })] });
    const text = await readNoteText(makeContext(store, crypto), vaultId, id);
    assert.ok(text.ok);
    assert.equal(text.value.unreadable, true, id);
    assert.equal(text.value.text, "", id);
  }
});

test("R16: a note with no save count, or a bad one, is not shown", async () => {
  const { store, crypto, vaultId } = await makeVault([]);
  const texts = {
    "no-count": "---\npath: x.md\n---\nmust not show\n",
    "no-front-matter": "must not show\n",
    "bad-count": "---\npath: x.md\ndx-save-count: many\n---\nmust not show\n",
  };
  for (const [id, body] of Object.entries(texts)) {
    const sealed = await crypto.seal(encoder.encode(body), metaFor(id));
    await store.commit({ vaultId, items: [liveRecord(vaultId, id, { blob: sealed.blob, dekWrapped: sealed.dekWrapped })] });
    const text = await readNoteText(makeContext(store, crypto), vaultId, id);
    assert.ok(text.ok);
    assert.equal(text.value.unreadable, true, id);
    assert.equal(text.value.text, "", id);
  }
});

test("R17: a note's container put in the place of a vault name shows no name", async () => {
  const { store, crypto, vaultId, ids } = await makeVault(["secret.md"]);
  const record = await store.getItem(vaultId, ids[0]);
  await store.putVaults([{ id: "swapped", name: record.pending, cursor: 0, goneOnServer: false, createdAt: 1, updatedAt: 1 }]);
  const read = await readVaultViews(makeContext(store, crypto));
  assert.ok(read.ok);
  const swapped = read.value.find((view) => view.id === "swapped");
  assert.equal(swapped.name, null);
  assert.equal(swapped.nameUnreadable, true);
});

test("R18: the trash is counted without opening any container", async () => {
  const { store, crypto, counts, engine, vaultId } = await makeVault(["a.md", "b.md"]);
  const listed = await readNoteViews(makeContext(store, crypto), vaultId);
  for (const view of listed.value) assert.ok((await engine.deleteNote(vaultId, view.id)).ok);
  const opensBefore = counts.open;
  assert.deepEqual(await readTrashCount(makeContext(store, crypto), vaultId), { ok: true, value: 2 });
  assert.equal(counts.open, opensBefore);
});
