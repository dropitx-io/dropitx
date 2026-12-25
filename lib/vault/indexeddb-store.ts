/**
 * The IndexedDB vault store of the web app: one database per signed-in
 * account (`dropitx-vault:<uid>`), so an account never reads another
 * account's cache. Four object stores: vaults, items, trash, meta. A commit
 * is one readwrite transaction over the stores it touches. Nothing here is
 * imported by the engine: the engine sees the VaultStore interface only.
 *
 * This module runs in the browser; only its own test imports it in node
 * (through fake-indexeddb).
 */

import type {
  StoredItem,
  StoredVault,
  SyncMeta,
  TrashEntry,
  TrashInfo,
  VaultStore,
} from "./store.ts";
import { trashInfoOf, validateCommit } from "./store.ts";

const SYNC_META_KEY = "sync";
/** Listing the trash: at most this many copies are read at once, and fewer when they hold more than these bytes. */
const TRASH_BATCH = 64;
const TRASH_BATCH_BYTES = 8 * 1024 * 1024;

interface MetaRow {
  name: string;
  value: SyncMeta;
}

function requestAsPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("indexeddb request failed"));
  });
}

function transactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error ?? new Error("indexeddb transaction aborted"));
    transaction.onerror = () => reject(transaction.error ?? new Error("indexeddb transaction failed"));
  });
}

async function withStores<T>(
  db: IDBDatabase,
  names: string[],
  mode: IDBTransactionMode,
  run: (stores: Map<string, IDBObjectStore>) => Promise<T>,
): Promise<T> {
  const transaction = db.transaction(names, mode);
  const stores = new Map(names.map((name) => [name, transaction.objectStore(name)]));
  const result = await run(stores);
  await transactionDone(transaction);
  return result;
}

export async function openVaultStore(uid: string): Promise<VaultStore> {
  const database = `dropitx-vault:${uid}`;
  const request = indexedDB.open(database, 1);
  request.onupgradeneeded = () => {
    const db = request.result;
    if (!db.objectStoreNames.contains("vaults")) {
      db.createObjectStore("vaults", { keyPath: "id" });
    }
    if (!db.objectStoreNames.contains("items")) {
      const items = db.createObjectStore("items", { keyPath: ["vaultId", "id"] });
      items.createIndex("vaultId", "vaultId", { unique: false });
    }
    if (!db.objectStoreNames.contains("trash")) {
      const trash = db.createObjectStore("trash", { keyPath: "entryId" });
      trash.createIndex("vaultId", "vaultId", { unique: false });
    }
    if (!db.objectStoreNames.contains("meta")) {
      db.createObjectStore("meta", { keyPath: "name" });
    }
  };
  const db = await requestAsPromise(request);

  return {
    async listVaults() {
      return withStores(db, ["vaults"], "readonly", async (stores) => {
        const rows = await requestAsPromise<StoredVault[]>(stores.get("vaults")!.getAll());
        return rows.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      });
    },

    async putVaults(list) {
      await withStores(db, ["vaults"], "readwrite", async (stores) => {
        const store = stores.get("vaults")!;
        for (const vault of list) store.put(vault);
      });
    },

    async removeVault(vaultId) {
      await withStores(db, ["vaults", "items", "trash"], "readwrite", async (stores) => {
        stores.get("vaults")!.delete(vaultId);
        const itemIndex = stores.get("items")!.index("vaultId");
        const itemKeys = await requestAsPromise<IDBValidKey[]>(itemIndex.getAllKeys(vaultId));
        const itemStore = stores.get("items")!;
        for (const key of itemKeys) itemStore.delete(key);
        const trashIndex = stores.get("trash")!.index("vaultId");
        const trashKeys = await requestAsPromise<IDBValidKey[]>(trashIndex.getAllKeys(vaultId));
        const trashStore = stores.get("trash")!;
        for (const key of trashKeys) trashStore.delete(key);
      });
    },

    async listItems(vaultId) {
      return withStores(db, ["items"], "readonly", async (stores) => {
        const index = stores.get("items")!.index("vaultId");
        const rows = await requestAsPromise<StoredItem[]>(index.getAll(vaultId));
        rows.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
        return rows;
      });
    },

    async getItem(vaultId, itemId) {
      return withStores(db, ["items"], "readonly", async (stores) => {
        const row = await requestAsPromise<StoredItem | undefined>(stores.get("items")!.get([vaultId, itemId]));
        return row === undefined ? null : row;
      });
    },

    async commit(change) {
      validateCommit(change);
      const names = ["items"];
      if (change.trash !== undefined || change.removedTrash !== undefined) names.push("trash");
      if (change.cursor !== undefined || change.reAsk !== undefined) names.push("vaults");
      await withStores(db, names, "readwrite", async (stores) => {
        const itemStore = stores.get("items")!;
        for (const item of change.items ?? []) itemStore.put(item);
        for (const id of change.removedItems ?? []) itemStore.delete([change.vaultId, id]);
        if (change.trash !== undefined || change.removedTrash !== undefined) {
          const trashStore = stores.get("trash")!;
          for (const entry of change.trash ?? []) trashStore.put(entry);
          for (const entryId of change.removedTrash ?? []) trashStore.delete(entryId);
        }
        if (change.cursor !== undefined || change.reAsk !== undefined) {
          const vaultStore = stores.get("vaults")!;
          const vault = await requestAsPromise<StoredVault | undefined>(vaultStore.get(change.vaultId));
          if (vault !== undefined) {
            vaultStore.put({
              ...vault,
              ...(change.cursor !== undefined ? { cursor: change.cursor } : {}),
              ...(change.reAsk !== undefined ? { reAsk: change.reAsk } : {}),
            });
          }
        }
      });
    },

    async listTrash(vaultId) {
      return withStores(db, ["trash"], "readonly", async (stores) => {
        const index = stores.get("trash")!.index("vaultId");
        const rows = await requestAsPromise<TrashEntry[]>(index.getAll(vaultId));
        return rows;
      });
    },

    async listTrashInfo(vaultId) {
      return withStores(db, ["trash"], "readonly", async (stores) => {
        const store = stores.get("trash")!;
        const keys = await requestAsPromise<IDBValidKey[]>(store.index("vaultId").getAllKeys(vaultId));
        const out: TrashInfo[] = [];
        // A few copies at a time, so that the bytes of all of them are never in
        // memory together: more of them while they are small, fewer when they are large.
        let batch = 1;
        for (let at = 0; at < keys.length;) {
          const part = keys.slice(at, at + batch);
          at += part.length;
          const rows = await Promise.all(part.map((key) => requestAsPromise<TrashEntry>(store.get(key))));
          let bytes = 0;
          for (const row of rows) {
            bytes += row.blob.byteLength;
            out.push(trashInfoOf(row));
          }
          batch = bytes > TRASH_BATCH_BYTES ? Math.max(1, Math.floor(batch / 2)) : Math.min(TRASH_BATCH, batch * 2);
        }
        return out;
      });
    },

    async getTrash(vaultId, entryId) {
      return withStores(db, ["trash"], "readonly", async (stores) => {
        const row = await requestAsPromise<TrashEntry | undefined>(stores.get("trash")!.get(entryId));
        return row === undefined || row.vaultId !== vaultId ? null : row;
      });
    },

    async removeTrash(entryIds) {
      await withStores(db, ["trash"], "readwrite", async (stores) => {
        const store = stores.get("trash")!;
        for (const entryId of entryIds) store.delete(entryId);
      });
    },

    async getSyncMeta() {
      return withStores(db, ["meta"], "readonly", async (stores) => {
        const row = await requestAsPromise<MetaRow | undefined>(stores.get("meta")!.get(SYNC_META_KEY));
        return row === undefined ? null : row.value;
      });
    },

    async putSyncMeta(meta) {
      await withStores(db, ["meta"], "readwrite", async (stores) => {
        const store = stores.get("meta")!;
        if (meta === null) store.delete(SYNC_META_KEY);
        else store.put({ name: SYNC_META_KEY, value: meta } satisfies MetaRow);
      });
    },
  };
}
