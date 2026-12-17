// The IndexedDB store against the store contract, over fake-indexeddb.
import "fake-indexeddb/auto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { openVaultStore } from "./indexeddb-store.ts";
import { runStoreContract } from "./store-contract.mjs";

let uidCounter = 0;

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
