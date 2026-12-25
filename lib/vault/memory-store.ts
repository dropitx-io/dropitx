/**
 * The memory vault store: the engine's store in node tests. Every value a
 * call returns is a copy the caller may change without changing the store,
 * and every value put in is copied on the way in, bytes included.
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

function copyBytes(bytes: Uint8Array): Uint8Array {
  return new Uint8Array(bytes);
}

function copyItem(item: StoredItem): StoredItem {
  return {
    ...item,
    server: item.server === null ? null : { ...item.server },
    base: item.base === null ? null : { blob: copyBytes(item.base.blob), dekWrapped: item.base.dekWrapped },
    pending: item.pending === null
      ? null
      : { ...item.pending, blob: copyBytes(item.pending.blob) },
    pendingDelete: item.pendingDelete === null ? null : { ...item.pendingDelete },
    aside: item.aside === null ? null : { ...item.aside, blob: copyBytes(item.aside.blob) },
    marks: [...item.marks],
    answered: [...item.answered],
  };
}

function copyVault(vault: StoredVault): StoredVault {
  return {
    ...vault,
    name: vault.name === null ? null : { blob: copyBytes(vault.name.blob), dekWrapped: vault.name.dekWrapped },
    ...(vault.reAsk !== undefined ? { reAsk: [...vault.reAsk] } : {}),
  };
}

function copyTrash(entry: TrashEntry): TrashEntry {
  return { ...entry, blob: copyBytes(entry.blob) };
}

export function createMemoryVaultStore(): VaultStore {
  const vaults = new Map<string, StoredVault>();
  const items = new Map<string, StoredItem>(); // key `${vaultId}\u0000${id}`
  const trash = new Map<string, TrashEntry>(); // key entryId
  let syncMeta: SyncMeta | null = null;

  const itemKey = (vaultId: string, id: string): string => `${vaultId}\u0000${id}`;

  return {
    async listVaults() {
      return [...vaults.values()].map(copyVault);
    },

    async putVaults(list) {
      for (const vault of list) vaults.set(vault.id, copyVault(vault));
    },

    async removeVault(vaultId) {
      vaults.delete(vaultId);
      for (const [key, item] of items) {
        if (item.vaultId === vaultId) items.delete(key);
      }
      for (const [entryId, entry] of trash) {
        if (entry.vaultId === vaultId) trash.delete(entryId);
      }
    },

    async listItems(vaultId) {
      const out: StoredItem[] = [];
      for (const item of items.values()) {
        if (item.vaultId === vaultId) out.push(copyItem(item));
      }
      out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      return out;
    },

    async getItem(vaultId, itemId) {
      const item = items.get(itemKey(vaultId, itemId));
      return item === undefined ? null : copyItem(item);
    },

    async commit(change) {
      validateCommit(change);
      // Stage the copies first: a later entry's validation failure leaves nothing written.
      const stagedItems = (change.items ?? []).map(copyItem);
      const stagedTrash = (change.trash ?? []).map(copyTrash);
      const vault = vaults.get(change.vaultId);
      for (const item of stagedItems) items.set(itemKey(change.vaultId, item.id), item);
      for (const id of change.removedItems ?? []) items.delete(itemKey(change.vaultId, id));
      for (const entry of stagedTrash) trash.set(entry.entryId, entry);
      for (const entryId of change.removedTrash ?? []) trash.delete(entryId);
      if (vault !== undefined && (change.cursor !== undefined || change.reAsk !== undefined)) {
        vaults.set(change.vaultId, copyVault({
          ...vault,
          ...(change.cursor !== undefined ? { cursor: change.cursor } : {}),
          ...(change.reAsk !== undefined ? { reAsk: change.reAsk } : {}),
        }));
      }
    },

    async listTrash(vaultId) {
      const out: TrashEntry[] = [];
      for (const entry of trash.values()) {
        if (entry.vaultId === vaultId) out.push(copyTrash(entry));
      }
      return out;
    },

    async listTrashInfo(vaultId) {
      const out: TrashInfo[] = [];
      for (const entry of trash.values()) {
        if (entry.vaultId === vaultId) out.push(trashInfoOf(entry));
      }
      return out;
    },

    async getTrash(vaultId, entryId) {
      const entry = trash.get(entryId);
      return entry === undefined || entry.vaultId !== vaultId ? null : copyTrash(entry);
    },

    async removeTrash(entryIds) {
      for (const entryId of entryIds) trash.delete(entryId);
    },

    async getSyncMeta() {
      return syncMeta === null ? null : { ...syncMeta };
    },

    async putSyncMeta(meta) {
      syncMeta = meta === null ? null : { ...meta };
    },
  };
}
