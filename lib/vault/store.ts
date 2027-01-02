/**
 * The local vault store (contract rules 15 and 16): every value at rest is a
 * container, a wrapped key, an id, a revision, a cursor, a count, a SHA-256,
 * a time or a mark. Never a path, a title, a tag, a property, a link, note
 * text or anything built from decrypted notes.
 */

export interface StoredVault {
  id: string;
  /** The name container and its wrapped key. Both null when the vault has no name. */
  name: { blob: Uint8Array; dekWrapped: string } | null;
  /** The pull cursor. */
  cursor: number;
  /** True after the server answered vault_not_found for it. */
  goneOnServer: boolean;
  /**
   * Contract section 9, "Deletes": the ids whose change from the server was
   * not carried out because the trash could not take a copy, the one that has
   * waited longest first. The cursor is past those changes, so the list is
   * written in the commit that moves the cursor. Absent: none.
   */
  reAsk?: string[];
  createdAt: number;
  updatedAt: number;
}

export interface StoredPending {
  blob: Uint8Array;
  dekWrapped: string;
  count: number;
  /** The revision sent as expected_revision with the next push. 0 makes the push a create. */
  pushAtRevision: number;
  createdAt: number;
  /** The id this version was split from, when it is a conflict copy. */
  copyOf: string | null;
  /** True when this version must not be pushed again. */
  neverPush: boolean;
}

export type SyncMark =
  | "refused-version"          // a version from the server was refused; this device kept its own
  | "refused-aside"            // a version from the server was refused and this device has no version of its own
  | "edited-after-delete"      // edited here after it was deleted on another device
  | "conflict-copy-not-pushed" // the create of a conflict copy got a 409; the copy stays on this device
  | "vault-full"               // the server refused the create: the vault holds 50,000 rows
  | "storage-limit"            // the server refused the push: the account has no storage left
  | "not-synced"               // a replace was refused and the server reports no revision to push at
  | "back-after-delete"        // r6: the note was deleted here and another device brought it back with a version this device had not seen
  | "another-note"             // r7: a container of another note came under this id; it got nothing, as a replay
  | "push-stopped"             // r7: the third push request of a run got a 409; its body is left for the next run
  | "not-deleted-changed"      // r7: the delete met a changed version and was dropped; the note is back
  | "edit-is-conflict-copy"    // section 9: the edit of a delete that was dropped is a conflict copy now
  | "earlier-text-in-trash"    // r7a: a version from the server took the note with another text; the earlier text is in the trash
  | "aside-refused-gone"       // r7a: a version kept aside made room and did not open; no trash copy was made
  | "unreadable"               // a container of this device does not open; its text is in the trash or the version was skipped
  | "server-refused"           // section 9: the server refused the request as malformed; the version or delete stays, not pushed
  | "too-large"                // section 9: the server refused the push: this one note is over the size limit
  | "trash-full";              // section 9: the trash cannot take a copy a rule needs (full, the write failed, or over the size limit)

export interface StoredItem {
  vaultId: string;
  id: string;
  /** The last server state this device accepted for the id. Null before the first accepted push or pull. */
  server: { revision: number; seq: number; deleted: boolean; updatedAt: string } | null;
  /** The last version this device synced: the base of a merge. Null when the device holds none. */
  base: { blob: Uint8Array; dekWrapped: string } | null;
  /** The highest save count among the versions this device synced (contract section 9). */
  highestCount: number | null;
  /** SHA-256 (hex) of the container that has that count. */
  highestCountDigest: string | null;
  /** The version this device made and has not pushed. The current version of a note on this device is `pending`, else `base`. */
  pending: StoredPending | null;
  /**
   * How many conflict copies the sync engine made of the other versions of
   * this id, in all (contract section 9: at most ten). Only the copies of the
   * "keep own" rule count. A record stored without it reads as 0.
   */
  copiesMade: number;
  /** A delete this device made and has not pushed, with the revision it was made at. */
  pendingDelete: {
    atRevision: number;
    /**
     * The trash entry this delete made (contract section 9: the last container
     * goes to the trash when the user deletes). Absent when the device held no
     * container at all, so nothing was trashed.
     */
    trashEntryId?: string;
    /**
     * True when the trash entry of this delete was made from the pending (the
     * user's edit that was not pushed): taking the delete back gives that
     * edit back (contract section 9).
     */
    ofPending?: boolean;
    /**
     * The trash entry this delete made of the last synced version, when the
     * entry of `trashEntryId` is an edit (contract section 9: the edit goes to
     * the trash "as a trash copy of its own"). Absent when there was no edit,
     * when a copy of that container was in the trash already, and in deletes
     * stored before it.
     */
    baseEntryId?: string;
  } | null;
  /** A refused version kept aside because this device has no version of its own (contract section 9). */
  aside: {
    blob: Uint8Array;
    dekWrapped: string | null;
    digest: string;
    revision: number;
    seq: number;
    /** The clock when it was kept (contract section 9, the 100-aside cap). Absent in asides stored before it: reads as 0. */
    keptAt?: number;
  } | null;
  marks: SyncMark[];
  /** SHA-256 (hex) of the refused containers this device has answered, oldest first. At most 128: the oldest leave. */
  answered: string[];
  updatedAt: number;
}

export interface TrashEntry {
  entryId: string;
  vaultId: string;
  itemId: string;
  blob: Uint8Array;
  dekWrapped: string;
  /** The save count of that version. */
  count: number;
  /** ms. The copy is kept 30 days. */
  deletedAt: number;
  /** The revision of the tombstone, or null for a note that was never pushed. */
  tombstoneRevision: number | null;
  /**
   * r7a: SHA-256 (hex) of the blob. A rule that sends a container to the
   * trash makes no second copy when the trash holds a copy of that container
   * for the item already (contract section 9, line 257). Absent in entries
   * stored before it: such an entry reads as before.
   */
  digest?: string;
  /**
   * r7a: why the copy sits in the trash beyond a delete: "kept-aside" for a
   * version kept aside that made room (contract section 9, line 251).
   * Absent for the other copies.
   */
  label?: "kept-aside";
}

/** A trash copy without its bytes: what a rule needs to choose copies and to count their room. */
export interface TrashInfo extends Omit<TrashEntry, "blob"> {
  /** The size of the container in bytes. */
  size: number;
}

export interface SyncMeta {
  /** ms. No push is sent before this time (the server's write limit). Null when none. */
  pausedUntil: number | null;
}

export interface VaultCommit {
  vaultId: string;
  /** Upserts. */
  items?: StoredItem[];
  removedItems?: string[];        // ids
  trash?: TrashEntry[];
  removedTrash?: string[];        // entry ids
  /** Sets the vault's cursor. */
  cursor?: number;
  /** Sets the vault's list of waiting ids (StoredVault.reAsk). */
  reAsk?: string[];
}

export interface VaultStore {
  listVaults(): Promise<StoredVault[]>;
  /** Upserts. */
  putVaults(vaults: StoredVault[]): Promise<void>;
  /** Removes the vault, its items and its trash. */
  removeVault(vaultId: string): Promise<void>;
  listItems(vaultId: string): Promise<StoredItem[]>;
  getItem(vaultId: string, itemId: string): Promise<StoredItem | null>;
  /** One transaction: all of it is written or none. */
  commit(change: VaultCommit): Promise<void>;
  /** Every trash copy with its bytes: up to 1 GiB in memory at once. The sync engine never calls it. */
  listTrash(vaultId: string): Promise<TrashEntry[]>;
  /**
   * Every trash copy without its bytes, in the order of the store, which no
   * rule may depend on. Holds the bytes of a few copies at a time.
   */
  listTrashInfo(vaultId: string): Promise<TrashInfo[]>;
  /** One trash copy with its bytes, or null when the vault has no such copy. */
  getTrash(vaultId: string, entryId: string): Promise<TrashEntry | null>;
  removeTrash(entryIds: string[]): Promise<void>;
  getSyncMeta(): Promise<SyncMeta | null>;
  putSyncMeta(meta: SyncMeta | null): Promise<void>;
}

/** The entry without its bytes. */
export function trashInfoOf(entry: TrashEntry): TrashInfo {
  const { blob, ...rest } = entry;
  return { ...rest, size: blob.byteLength };
}

/**
 * The validation a store runs before it writes, so a commit is all or
 * nothing: the shapes of the ids and the presence of the byte fields. A
 * value that fails throws before anything is written.
 */
export function validateCommit(change: VaultCommit): void {
  if (typeof change.vaultId !== "string" || change.vaultId.length === 0) {
    throw new Error("commit: vaultId must be a non-empty string");
  }
  if (change.cursor !== undefined && (!Number.isSafeInteger(change.cursor) || change.cursor < 0)) {
    throw new Error("commit: cursor must be a safe integer of 0 or more");
  }
  if (change.reAsk !== undefined && (!Array.isArray(change.reAsk) || change.reAsk.some((id) => typeof id !== "string" || id.length === 0))) {
    throw new Error("commit: reAsk must be a list of non-empty strings");
  }
  for (const vault of change.items ?? []) {
    if (typeof vault.vaultId !== "string" || vault.vaultId.length === 0) throw new Error("commit: item vaultId must be a non-empty string");
    if (vault.vaultId !== change.vaultId) throw new Error("commit: item vaultId must match the commit's vaultId");
    if (typeof vault.id !== "string" || vault.id.length === 0) throw new Error("commit: item id must be a non-empty string");
    if (vault.pending !== null) {
      if (!(vault.pending.blob instanceof Uint8Array)) throw new Error("commit: pending blob must be bytes");
      if (typeof vault.pending.dekWrapped !== "string" || vault.pending.dekWrapped.length === 0) throw new Error("commit: pending dekWrapped must be a string");
    }
    if (vault.base !== null && !(vault.base.blob instanceof Uint8Array)) throw new Error("commit: base blob must be bytes");
    if (vault.aside !== null && !(vault.aside.blob instanceof Uint8Array)) throw new Error("commit: aside blob must be bytes");
  }
  for (const entry of change.trash ?? []) {
    if (typeof entry.entryId !== "string" || entry.entryId.length === 0) throw new Error("commit: trash entryId must be a non-empty string");
    if (typeof entry.vaultId !== "string" || entry.vaultId.length === 0) throw new Error("commit: trash vaultId must be a non-empty string");
    if (typeof entry.itemId !== "string" || entry.itemId.length === 0) throw new Error("commit: trash itemId must be a non-empty string");
    if (!(entry.blob instanceof Uint8Array)) throw new Error("commit: trash blob must be bytes");
    if (typeof entry.dekWrapped !== "string" || entry.dekWrapped.length === 0) throw new Error("commit: trash dekWrapped must be a string");
  }
}
