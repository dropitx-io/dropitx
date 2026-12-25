// The sync engine with the real account key: the session of lib/account-key-session.ts
// seals, wraps, unwraps and opens, and its lock() is the lock. Every other test
// of the engine carries the data key in the open instead of a wrap of it.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import {
  assertAccountKeyGuard,
  captureAccountKeyGuard,
  configureAccountKeySession,
  getAccountKeyStatus,
  lock,
  openItem,
  sealItem,
  setup,
  unlock,
  unwrapItemDataKey,
} from "../account-key-session.ts";
import { b64urlDecode, b64urlEncode } from "../crypto/bytes.ts";
import { createFakeVaultServer } from "./testing/fake-vault-server.ts";
import { createMemoryVaultStore } from "./memory-store.ts";
import { createSyncEngine } from "./sync.ts";
import { createVaultTransport } from "./transport-http.ts";

const PASSPHRASE = "granite harbor vinyl kettle";

/** The account key endpoint, one row. No auto-lock timer is armed. */
let row = null;
configureAccountKeySession({
  scheduleTimeout: () => 0,
  cancelTimeout: () => {},
  fetch: async (_path, init) => {
    const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
    if ((init?.method ?? "GET") === "GET") return row === null ? json(404, { detail: { code: "account_key_missing" } }) : json(200, row);
    const sent = JSON.parse(init.body);
    delete sent.prev_updated_at;
    row = { ...sent, updated_at: "2026-12-25T00:00:00.000Z" };
    return json(201, row);
  },
});
await setup(PASSPHRASE);
after(() => lock());

/** What a page gives the engine. */
const crypto_ = {
  async seal(plaintext, meta) {
    const sealed = await sealItem(plaintext, meta);
    sealed.dataKey.fill(0);
    return { blob: sealed.container, dekWrapped: b64urlEncode(sealed.dekWrapped) };
  },
  open: (blob, dekWrapped) => openItem(blob, b64urlDecode(dekWrapped)),
};
const session = {
  capture: captureAccountKeyGuard,
  assert: assertAccountKeyGuard,
  isUnlocked: () => getAccountKeyStatus() === "unlocked",
};

function device(server, clock, { store = createMemoryVaultStore(), open = crypto_.open } = {}) {
  const writes = { afterLock: 0 };
  const commit = store.commit;
  const guarded = { ...store, commit: async (change) => {
    if (!session.isUnlocked()) writes.afterLock += 1;
    return commit(change);
  } };
  const transport = createVaultTransport({ fetchFn: (path, init) => server.fetch(path, init), timeoutMs: 5000 });
  return { store, writes, engine: createSyncEngine({ store: guarded, transport, crypto: { ...crypto_, open }, session, now: () => clock.value }) };
}

const textOf = (line, count = 1) => `---\npath: x.md\ndx-save-count: ${count}\n---\n${line}\n`;
async function lineOf(container) {
  const { plaintext } = await crypto_.open(container.blob, container.dekWrapped);
  return new TextDecoder().decode(plaintext).trimEnd().split("\n").at(-1);
}
async function linesOf(one, vaultId) {
  const lines = [];
  for (const item of await one.store.listItems(vaultId)) {
    const current = item.pending ?? item.base;
    if (current !== null) lines.push(await lineOf(current));
  }
  return lines.sort();
}

/** Two devices of the account with one synced note. */
async function twoDevices() {
  const clock = { value: 5_000_000 };
  const server = createFakeVaultServer({ now: () => clock.value, writesPerMinute: Infinity });
  const A = device(server, clock);
  const B = device(server, clock);
  const vaultId = (await A.engine.createVault("Plans")).value.id;
  const x = (await A.engine.createNote(vaultId, textOf("synced"))).value.id;
  assert.ok((await A.engine.syncVault(vaultId)).ok);
  assert.ok((await B.engine.syncVaultList()).ok);
  assert.ok((await B.engine.syncVault(vaultId)).ok);
  assert.deepEqual(await linesOf(B, vaultId), ["synced"]);
  return { clock, server, A, B, vaultId, x };
}

async function damageBase(one, vaultId, id) {
  const record = await one.store.getItem(vaultId, id);
  const blob = record.base.blob.slice();
  blob[blob.length - 1] ^= 1;
  await one.store.commit({ vaultId, items: [{ ...record, base: { ...record.base, blob } }] });
}

test("K1: two devices with the real account key: an edit, a conflict, a delete and a damaged copy end as they do with the test key", async () => {
  const { server, A, B, vaultId, x } = await twoDevices();
  const base = (await A.store.getItem(vaultId, x)).base;
  const wrapped = b64urlDecode(base.dekWrapped);
  assert.equal(wrapped.length, 60); // iv 12, key 32, tag 16
  const dataKey = await unwrapItemDataKey(base.blob, wrapped);
  assert.equal(Buffer.from(wrapped).includes(Buffer.from(dataKey)), false); // the key itself is in nothing that is stored or sent

  // Both edit: one text stays, the other is a conflict copy, on both devices.
  assert.ok((await A.engine.saveNote(vaultId, x, textOf("of A", 2))).ok);
  assert.ok((await B.engine.saveNote(vaultId, x, textOf("of B", 2))).ok);
  for (const one of [A, B, A]) assert.ok((await one.engine.syncVault(vaultId)).ok);
  assert.deepEqual(await linesOf(A, vaultId), ["of A", "of B"]);
  assert.deepEqual(await linesOf(B, vaultId), ["of A", "of B"]);

  // A delete, a damaged last synced version, and the delete taken back.
  const held = await lineOf((await A.store.getItem(vaultId, x)).base);
  const { trashEntryId } = (await A.engine.deleteNote(vaultId, x)).value;
  await damageBase(A, vaultId, x);
  await assert.rejects(lineOf((await A.store.getItem(vaultId, x)).base));
  assert.deepEqual((await A.engine.restoreFromTrash(vaultId, trashEntryId)).value, { kind: "cancelled" });
  assert.equal(await lineOf((await A.store.getItem(vaultId, x)).base), held);

  // The delete is done on both devices, and the text is in the trash of each.
  assert.ok((await A.engine.deleteNote(vaultId, x)).ok);
  assert.ok((await A.engine.syncVault(vaultId)).ok);
  assert.ok((await B.engine.syncVault(vaultId)).ok);
  assert.equal(server.state().get(vaultId).items.get(x).deleted, true);
  for (const one of [A, B]) {
    const entries = (await one.store.listTrash(vaultId)).filter((entry) => entry.itemId === x);
    assert.ok((await Promise.all(entries.map(lineOf))).includes(held));
  }
});

test("K2: the server gives a note the wrapped key of another version: it is refused, and the device keeps its text", async () => {
  const { server, A, vaultId, x } = await twoDevices();
  const good = (await A.store.getItem(vaultId, x)).base;
  const other = await crypto_.seal(new TextEncoder().encode(textOf("other", 2)), { v: 1, id: x, name: "x.md", mime: "text/markdown", kind: "text" });
  server.setFaults([{ kind: "server-write", itemId: x, blob: other.blob, dekWrapped: good.dekWrapped }]);
  assert.ok((await A.engine.syncVault(vaultId)).ok);
  const after = await A.store.getItem(vaultId, x);
  assert.deepEqual(after.marks, ["refused-version"]);
  const kept = [after.base, after.pending, ...(await A.store.listTrash(vaultId))].filter((one) => one !== null);
  const lines = await Promise.all(kept.map((one) => lineOf(one).catch(() => null)));
  assert.ok(lines.includes("synced"), "the text of the device is gone");
});

test("K3: lock() during any open of a pull, also in the middle of it: locked, nothing is written, and after the unlock the pull ends", async () => {
  const { clock, server, A, B, vaultId, x } = await twoDevices();
  assert.ok((await B.engine.saveNote(vaultId, x, textOf("of B", 2))).ok);
  assert.ok((await B.engine.syncVault(vaultId)).ok);
  assert.ok((await A.engine.saveNote(vaultId, x, textOf("of A", 2))).ok);
  let opens = 0;
  let lockAt = 0;
  let during = false;
  const open = async (blob, dekWrapped) => {
    opens += 1;
    const answer = crypto_.open(blob, dekWrapped); // runs up to its first await
    if (opens === lockAt && during) lock();
    const opened = await answer;
    if (opens === lockAt && !during) lock();
    return opened;
  };
  let stopped = 0;
  for (during of [true, false]) {
    for (lockAt = 1; ; lockAt += 1) {
      const store = createMemoryVaultStore();
      await store.putVaults(await A.store.listVaults());
      await store.commit({ vaultId, items: await A.store.listItems(vaultId), trash: await A.store.listTrash(vaultId) });
      const one = device(server, clock, { store, open });
      opens = 0;
      const which = `lock ${during ? "in" : "after"} open ${lockAt}`;
      const before = await store.listItems(vaultId);
      const answer = await one.engine.pullVault(vaultId);
      if (opens < lockAt) {
        assert.ok(answer.ok, which);
        break;
      }
      stopped += 1;
      assert.equal(answer.ok, false, which);
      assert.equal(answer.code, "locked", which);
      assert.equal(one.writes.afterLock, 0, which);
      assert.deepEqual(await store.listItems(vaultId), before, which);
      await unlock(PASSPHRASE);
      opens = -1_000;
      assert.ok((await one.engine.pullVault(vaultId)).ok, which);
      assert.deepEqual(await linesOf(one, vaultId), ["of A", "of B"], which);
    }
  }
  assert.ok(stopped >= 4, `only ${stopped} locks`);
});
