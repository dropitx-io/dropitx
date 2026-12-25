// The IndexedDB store against the store contract, over fake-indexeddb.
import "fake-indexeddb/auto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { openVaultStore } from "./indexeddb-store.ts";
import { runStoreContract } from "./store-contract.mjs";

let uidCounter = 0;

test("the list of the trash without bytes never loads all copies in one read", async () => {
  const store = await openVaultStore(`uid-${(uidCounter += 1)}`);
  const trash = Array.from({ length: 20 }, (_, i) => ({
    entryId: `t${String(i).padStart(2, "0")}`, vaultId: "v1", itemId: `item-${i}`, blob: new Uint8Array(100 + i), dekWrapped: "k".repeat(80), count: 1, deletedAt: 1, tombstoneRevision: null,
  }));
  await store.commit({ vaultId: "v1", trash });
  const loads = [];
  const kept = [];
  for (const kind of [IDBObjectStore, IDBIndex]) {
    const { getAll } = kind.prototype;
    kept.push(() => { kind.prototype.getAll = getAll; });
    kind.prototype.getAll = function (...args) { loads.push(kind.name); return getAll.apply(this, args); };
  }
  try {
    assert.deepEqual((await store.listTrashInfo("v1")).map((one) => one.size), trash.map((one) => one.blob.length));
    assert.deepEqual(loads, []);
    await store.listTrash("v1");
    assert.equal(loads.length, 1); // the check above sees such a read
  } finally {
    for (const undo of kept) undo();
  }
});

test("the list of the trash without bytes reads many small copies at once, and few large ones", async () => {
  for (const [size, least, most] of [[100, 32, 64], [1024 * 1024, 1, 16]]) {
    const store = await openVaultStore(`uid-${(uidCounter += 1)}`);
    const trash = Array.from({ length: 150 }, (_, i) => ({
      entryId: `t${String(i).padStart(3, "0")}`, vaultId: "v1", itemId: `item-${i}`, blob: new Uint8Array(size), dekWrapped: "k".repeat(80), count: 1, deletedAt: 1, tombstoneRevision: null,
    }));
    for (let i = 0; i < trash.length; i += 25) await store.commit({ vaultId: "v1", trash: trash.slice(i, i + 25) });
    const { get } = IDBObjectStore.prototype;
    let now = 0;
    let highest = 0;
    IDBObjectStore.prototype.get = function (...args) {
      const request = get.apply(this, args);
      now += 1;
      highest = Math.max(highest, now);
      request.addEventListener("success", () => { now -= 1; });
      return request;
    };
    try {
      assert.deepEqual((await store.listTrashInfo("v1")).map((one) => [one.entryId, one.size]), trash.map((one) => [one.entryId, size]));
    } finally {
      IDBObjectStore.prototype.get = get;
    }
    assert.ok(highest >= least && highest <= most, `${size} bytes: ${highest} copies at once`);
  }
});

runStoreContract(
  "indexeddb",
  async () => openVaultStore(`uid-${(uidCounter += 1)}`),
  {
    test,
    assert,
    async openSharedUidPair() {
      const uid = `shared-${(uidCounter += 1)}`;
      return [await openVaultStore(uid), await openVaultStore(uid), await openVaultStore(`other-${(uidCounter += 1)}`)];
    },
    async openOddUidStore(uid) {
      return openVaultStore(uid);
    },
    async databaseNames() {
      return [...(await indexedDB.databases()).map((one) => one.name)];
    },
    async openTrackedStore() {
      const uid = `stores-${(uidCounter += 1)}`;
      await openVaultStore(uid);
      const request = indexedDB.open(`dropitx-vault:${uid}`);
      const db = await new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const names = [...db.objectStoreNames];
      db.close();
      return names;
    },
  },
);
