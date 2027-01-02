// The vault export's read road (docs/vault-item-format.md section 10): what
// the zip holds, byte for byte, and what it leaves out — pending versions,
// conflict copies, Unsorted paths, tombstones and trash, the same-path and
// rule-7 renames, unreadable containers, locks. The engine rules behind the
// seeds live in sync.test.mjs; the harness import gives the .ts loader.
import "../../test-support/component-harness.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import "fake-indexeddb/auto";
import { createFakeVaultServer } from "../testing/fake-vault-server.ts";
import { openVaultStore } from "../indexeddb-store.ts";
import { openVaultClient } from "../client.ts";
import { encryptItem, decryptItem } from "../../crypto/item.ts";
import { b64urlEncode, b64urlDecode, concatBytes, utf8Encode } from "../../crypto/bytes.ts";
import { randomUUID } from "node:crypto";
import { buildVaultZip } from "./markdown-export.ts";
import { readZip } from "../testing/read-zip.mjs";

// --- the editor test's real wiring, without the DOM -------------------------

function makeCrypto() {
  return {
    async seal(plaintext, meta) {
      const { container, dataKey } = await encryptItem(plaintext, meta);
      return { blob: container, dekWrapped: b64urlEncode(concatBytes(dataKey, new Uint8Array(28))) };
    },
    async open(blob, dekWrapped) {
      const dataKey = b64urlDecode(dekWrapped).slice(0, 32);
      return decryptItem(blob, dataKey);
    },
  };
}

async function realClient(uid) {
  const crypto = makeCrypto();
  const server = createFakeVaultServer({ now: () => 1_000_000, writesPerMinute: Infinity });
  const bodies = [];
  const fetchFn = async (path, init) => {
    bodies.push({ path, text: init?.body === undefined ? "" : String(init.body) });
    return server.fetch(path, init);
  };
  const session = {
    account: { user: 1, startedUid: uid },
    unlocked: true,
    capture() {
      return this.account;
    },
    assert(guard) {
      if (guard !== this.account) throw new Error("the account moved");
    },
    isUnlocked() {
      return this.unlocked;
    },
  };
  const client = await openVaultClient({
    uid,
    currentUid: () => uid,
    store: await openVaultStore(uid),
    fetchFn,
    crypto,
    session,
    timeoutMs: 5000,
  });
  return { client, bodies, session };
}

async function seedVault(client) {
  const created = await client.engine.createVault(null);
  assert.ok(created.ok, "the vault create failed");
  return created.value.id;
}

async function seedNote(client, vaultId, text) {
  const created = await client.engine.createNote(vaultId, text);
  assert.ok(created.ok, "the note create failed");
  const synced = await client.engine.syncVault(vaultId);
  assert.ok(synced.ok, "the seed sync failed");
  return created.value.id;
}

const note = (path, body) => `---\npath: ${path}\ndx-save-count: 1\n---\n${body}`;

/**
 * An item the store holds without a create: the contract's offline pairs (a
 * duplicate path, a rule-7 tangle) only exist when two devices made them
 * apart, and `createNote` refuses them (section 11, rule 6). The record is
 * complete: the container sealed here, a server state with the given seq.
 */
async function seedRaw(client, vaultId, text, metaName, seq) {
  const id = randomUUID();
  const { container, dataKey } = await encryptItem(utf8Encode(text), { v: 1, id, name: metaName, mime: "text/markdown", kind: "text" });
  await client.store.commit({
    vaultId,
    items: [
      {
        vaultId,
        id,
        server: { revision: 1, seq, deleted: false, updatedAt: "2026-12-18T00:00:00Z" },
        base: { blob: container, dekWrapped: b64urlEncode(concatBytes(dataKey, new Uint8Array(28))) },
        highestCount: 1,
        highestCountDigest: null,
        pending: null,
        copiesMade: 0,
        pendingDelete: null,
        aside: null,
        marks: [],
        answered: [],
        updatedAt: 1_000_000,
      },
    ],
  });
  return id;
}
const entryOf = (zip, name) => zip.list.find((one) => one.name === name);
const namesOf = (zip) => zip.list.map((one) => one.name);

async function exportZip(client, vaultId, vaultName = null, onProgress) {
  const result = await buildVaultZip(client, vaultId, vaultName, onProgress);
  assert.ok(result.ok, `the export failed with ${result.ok ? "" : result.code}`);
  const bytes = new Uint8Array(await result.blob.arrayBuffer());
  return { result, bytes, zip: readZip(bytes) };
}

test("the zip lists one file per live note, no folder entries, no wrapper", async () => {
  const { client } = await realClient("uid-export-1");
  const vaultId = await seedVault(client);
  await seedNote(client, vaultId, note("plan.md", "# Hello\n\nBody.\n"));
  await seedNote(client, vaultId, note("projects/alpha/risks.md", "Risks.\n"));
  // A note whose front matter has no path: exported at Unsorted/<id>.md.
  const lostId = await seedRaw(client, vaultId, "---\ntitle: Lost\ndx-save-count: 1\n---\nbody\n", "projects/alpha/lost.md", 3);
  const { result, zip } = await exportZip(client, vaultId);
  assert.deepEqual(namesOf(zip).sort(), [`Unsorted/${lostId}.md`, "plan.md", "projects/alpha/risks.md"].sort());
  assert.equal(zip.entries, 3);
  for (const one of zip.list) {
    assert.equal(one.method, 0, `${one.name}: not stored`);
    assert.equal(one.name.endsWith("/"), false, `${one.name}: a folder entry`);
  }
  assert.equal(result.written, 3);
  assert.equal(result.unreadable, 0);
});

test("a file's bytes are the stored text: UTF-8 without a BOM, line ends LF", async () => {
  const text = "---\npath: plan.md\ndx-save-count: 1\n---\n# Hello\n\nÜnïcode body.\n";
  const { client } = await realClient("uid-export-2");
  const vaultId = await seedVault(client);
  await seedNote(client, vaultId, text);
  const { zip } = await exportZip(client, vaultId);
  const data = entryOf(zip, "plan.md").data;
  assert.deepEqual([...data], [...utf8Encode(text)]);
  assert.deepEqual([...data.slice(0, 3)], [0x2d, 0x2d, 0x2d], "no BOM: the file starts with the front matter's '---'");
  assert.equal(data.includes(13), false, "a CR byte in the file");
});

test("a pending note exports its latest local text", async () => {
  const { client } = await realClient("uid-export-3");
  const vaultId = await seedVault(client);
  const id = await seedNote(client, vaultId, note("plan.md", "# Hello\n\nBody.\n"));
  const saved = await client.engine.saveNote(vaultId, id, note("plan.md", "Edited on this device, not pushed.\n"));
  assert.ok(saved.ok && saved.value.kind === "saved", "the save failed");
  const record = await client.store.getItem(vaultId, id);
  assert.notEqual(record.pending, null, "the save did not land as a pending version");
  const { zip } = await exportZip(client, vaultId);
  const stored = await client.noteText(vaultId, id);
  assert.ok(stored.ok && !("code" in stored.value), "the saved note does not read");
  assert.deepEqual([...entryOf(zip, "plan.md").data], [...utf8Encode(stored.value.text)]);
  assert.equal(Buffer.from(entryOf(zip, "plan.md").data).toString("utf8").includes("Edited on this device, not pushed."), true);
});

test("a conflict copy is a file like any other", async () => {
  const path = "projects/alpha/plan (conflict copy 2026-12-17 143005 UTC).md";
  const text = `---\npath: ${path}\ntitle: Alpha plan (conflict copy)\ndx-save-count: 1\ndx-conflict-copy-of: 3f2a9c1e-7b4d-4e8a-9c21-5d6f0a1b2c3e\n---\nThe local text.\n`;
  const { client } = await realClient("uid-export-4");
  const vaultId = await seedVault(client);
  await seedNote(client, vaultId, text);
  const { zip } = await exportZip(client, vaultId);
  assert.deepEqual([...entryOf(zip, path).data], [...utf8Encode(text)]);
});

test("tombstones and the trash are left out", async () => {
  const { client } = await realClient("uid-export-5");
  const vaultId = await seedVault(client);
  const goneId = await seedNote(client, vaultId, note("gone.md", "Deleted.\n"));
  await seedNote(client, vaultId, note("kept.md", "Stays.\n"));
  const deleted = await client.engine.deleteNote(vaultId, goneId);
  assert.ok(deleted.ok, "the delete failed");
  const trash = await client.store.listTrash(vaultId);
  assert.ok(trash.length >= 1, "the delete left no trash copy: the test proves nothing");
  const { zip } = await exportZip(client, vaultId);
  assert.deepEqual(namesOf(zip), ["kept.md"]);
});

test("two live notes on one path: the lowest seq keeps the path, the next takes ' 2'", async () => {
  const { client } = await realClient("uid-export-6");
  const vaultId = await seedVault(client);
  await seedRaw(client, vaultId, note("plan.md", "Created first.\n"), "plan.md", 5);
  await seedRaw(client, vaultId, note("plan.md", "Created second.\n"), "plan.md", 2);
  const { zip } = await exportZip(client, vaultId);
  assert.deepEqual(namesOf(zip).sort(), ["plan 2.md", "plan.md"].sort());
  assert.deepEqual([...entryOf(zip, "plan.md").data], [...utf8Encode(note("plan.md", "Created second.\n"))]);
  assert.deepEqual([...entryOf(zip, "plan 2.md").data], [...utf8Encode(note("plan.md", "Created first.\n"))]);
});

test("the inner note of a rule-7 pair exports under the outer name with ' 2'", async () => {
  const { client } = await realClient("uid-export-7");
  const vaultId = await seedVault(client);
  await seedRaw(client, vaultId, note("a.md", "The outer note.\n"), "a.md", 1);
  await seedRaw(client, vaultId, note("a.md/b.md", "The inner note.\n"), "a.md/b.md", 2);
  const { zip } = await exportZip(client, vaultId);
  assert.deepEqual(namesOf(zip).sort(), ["a.md", "a.md 2/b.md"].sort());
  assert.deepEqual([...entryOf(zip, "a.md 2/b.md").data], [...utf8Encode(note("a.md/b.md", "The inner note.\n"))]);
});

test("a note whose container does not open is skipped and counted", async () => {
  const { client } = await realClient("uid-export-8");
  const vaultId = await seedVault(client);
  await seedNote(client, vaultId, note("kept.md", "Stays.\n"));
  const brokenId = await seedNote(client, vaultId, note("broken.md", "Will not open.\n"));
  const records = await client.store.listItems(vaultId);
  const damaged = records.map((record) =>
    record.id === brokenId && record.base !== null ? { ...record, base: { ...record.base, blob: record.base.blob.slice() } } : record,
  );
  damaged.find((record) => record.id === brokenId).base.blob[4] ^= 0xff;
  await client.store.commit({ vaultId, items: damaged });
  const { result, zip } = await exportZip(client, vaultId);
  assert.equal(result.unreadable, 1);
  assert.deepEqual(namesOf(zip), ["kept.md"]);
});

test("a vault with no readable live note answers empty", async () => {
  const { client } = await realClient("uid-export-9");
  const vaultId = await seedVault(client);
  const result = await buildVaultZip(client, vaultId, null);
  assert.deepEqual(result, { ok: false, code: "empty" });
});

test("a lock stops the export with nothing built", async () => {
  const { client, session } = await realClient("uid-export-10");
  const vaultId = await seedVault(client);
  await seedNote(client, vaultId, note("plan.md", "Body.\n"));
  session.unlocked = false;
  const result = await buildVaultZip(client, vaultId, null);
  assert.deepEqual(result, { ok: false, code: "locked" });
});

test("the export sends no request of its own", async () => {
  const { client, bodies } = await realClient("uid-export-11");
  const vaultId = await seedVault(client);
  await seedNote(client, vaultId, note("plan.md", "Body.\n"));
  const before = bodies.length;
  await exportZip(client, vaultId);
  assert.equal(bodies.length, before, "a request left the device during the export");
});

test("a note that reads unreadable is left out and counted, not a 0-byte file", async () => {
  // The list said the note is readable; the text read does not open. The
  // export must trust the text read: an unreadable view has no text.
  const views = [
    {
      id: "n-1",
      path: "important.md",
      title: "Important",
      tags: [],
      marks: [],
      pending: false,
      pendingDelete: false,
      conflictCopy: false,
      neverPush: false,
      updatedAt: 0,
      unreadable: false,
      problems: [],
      seq: 1,
    },
  ];
  const client = {
    notes: async () => ({ ok: true, value: views }),
    noteText: async () => ({
      ok: true,
      value: {
        id: "n-1",
        text: "",
        path: "important.md",
        title: "",
        tags: [],
        marks: [],
        pending: false,
        pendingDelete: false,
        conflictCopy: false,
        neverPush: false,
        problems: [],
        unreadable: true,
      },
    }),
  };
  const result = await buildVaultZip(client, "v-x", null);
  assert.ok(result.ok, `the export failed with ${result.code}`);
  const zip = readZip(new Uint8Array(await result.blob.arrayBuffer()));
  assert.deepEqual(namesOf(zip), [], "the unreadable note is in the zip as a file");
  assert.equal(result.written, 0, "the unreadable note was counted as written");
  assert.equal(result.unreadable, 1, "the unreadable note was not counted");
});

test("20,000 notes name in steps, not in pairs", async () => {
  const views = [];
  const texts = new Map();
  for (let i = 0; i < 20_000; i += 1) {
    const path = `folder-${i % 97}/sub-${i % 7}/note-${i}.md`;
    views.push({
      id: `n-${i}`,
      path,
      title: "",
      tags: [],
      marks: [],
      pending: false,
      pendingDelete: false,
      conflictCopy: false,
      neverPush: false,
      updatedAt: 0,
      unreadable: false,
      problems: [],
      seq: i,
    });
    texts.set(`n-${i}`, `---\npath: ${path}\ndx-save-count: 1\n---\nBody ${i}.\n`);
  }
  const client = {
    notes: async () => ({ ok: true, value: views }),
    noteText: async (_vaultId, id) => ({
      ok: true,
      value: {
        id,
        text: texts.get(id),
        path: null,
        title: "",
        tags: [],
        marks: [],
        pending: false,
        pendingDelete: false,
        conflictCopy: false,
        neverPush: false,
        problems: [],
        unreadable: false,
      },
    }),
  };
  const started = Date.now();
  const result = await buildVaultZip(client, "v-big", null);
  const seconds = (Date.now() - started) / 1000;
  assert.ok(result.ok, `the export failed with ${result.code}`);
  assert.equal(result.written, 20_000);
  assert.equal(seconds < 10, true, `naming 20,000 notes took ${seconds.toFixed(1)}s (limit 10s)`);
});

test("a rule-7 pair that differs only by case still renames the inner note", async () => {
  const { client } = await realClient("uid-export-13");
  const vaultId = await seedVault(client);
  await seedRaw(client, vaultId, note("A.md", "The upper outer.\n"), "A.md", 1);
  await seedRaw(client, vaultId, note("a.md/b.md", "The inner note.\n"), "a.md/b.md", 2);
  const { zip } = await exportZip(client, vaultId);
  assert.deepEqual(namesOf(zip).sort(), ["A.md", "a.md 2/b.md"].sort());
  assert.deepEqual([...entryOf(zip, "a.md 2/b.md").data], [...utf8Encode(note("a.md/b.md", "The inner note.\n"))]);
});
test("progress walks to the total, and the file name is the vault name without path parts", async () => {
  const { client } = await realClient("uid-export-12");
  const vaultId = await seedVault(client);
  await seedNote(client, vaultId, note("plan.md", "One.\n"));
  await seedNote(client, vaultId, note("two.md", "Two.\n"));
  const steps = [];
  const { result } = await exportZip(client, vaultId, "Alpha/Beta", (step) => steps.push(step));
  assert.deepEqual(steps, [
    { done: 1, total: 2 },
    { done: 2, total: 2 },
  ]);
  assert.equal(result.fileName, "AlphaBeta.zip");
});
