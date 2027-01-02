/**
 * The one module the vault pages call: store, transport, adapters, engine
 * and the reads, as one object. This file never imports `lib/api-client.ts`
 * (it throws at load when NEXT_PUBLIC_API_URL is not set) — the fetch
 * function comes in as an option.
 *
 * One client serves one account. Its store, its key session, its tab locks
 * and its requests are all bound to `uid`.
 */

import { createVaultTransport } from "./transport-http.ts";
import { createSyncEngine } from "./sync.ts";
import type { CrossTabLocks, SyncEngine, SyncSession, VaultCrypto } from "./sync.ts";
import type { VaultStore } from "./store.ts";
import { createAppVaultCrypto, createAppSyncSession } from "./app-adapters.ts";
import { ReadStopped, readNoteViews, readNoteText, readTrashCount, readTrashText, readTrashViews, readVaultViews, readWaitingDeletes } from "./read.ts";
import type { NoteTextView, NoteView, ReadContext, ReadResult, TrashEntryView, TrashTextView, VaultView } from "./read.ts";

export interface VaultClientOptions {
  uid: string;
  /** The account signed in now. A request of another account is never sent. */
  currentUid: () => string | null;
  /** Opened for `uid`. */
  store: VaultStore;
  fetchFn: (path: string, init: RequestInit) => Promise<Response>;
  timeoutMs?: number;
  now?: () => number;
  /** Default: createAppVaultCrypto(). */
  crypto?: VaultCrypto;
  /** Default: createAppSyncSession(uid). */
  session?: SyncSession;
  /** The locks of this browser's tabs. Default: navigator.locks, where the browser has it. */
  locks?: CrossTabLocks;
}

export interface VaultClient {
  readonly uid: string;
  readonly store: VaultStore;
  readonly engine: SyncEngine;
  vaults(): Promise<ReadResult<VaultView[]>>;
  notes(vaultId: string, onProgress?: (done: number, total: number) => void): Promise<ReadResult<NoteView[]>>;
  noteText(vaultId: string, id: string): Promise<ReadResult<NoteTextView | { code: "not-found" }>>;
  trashCount(vaultId: string): Promise<ReadResult<number>>;
  /** The vault's trash as views (no bytes, no text), newest first. */
  trashViews(vaultId: string): Promise<ReadResult<TrashEntryView[]>>;
  /** The text of one trash copy, opened on demand. */
  trashText(vaultId: string, entryId: string): Promise<ReadResult<TrashTextView | { code: "not-found" }>>;
  waitingDeletes(vaultId: string): Promise<ReadResult<number>>;
}

function browserLocks(): CrossTabLocks | undefined {
  const manager = globalThis.navigator?.locks;
  if (manager === undefined) return undefined;
  return { request: <T>(name: string, fn: () => Promise<T>) => manager.request(name, () => fn()) as Promise<T> };
}

export async function openVaultClient(options: VaultClientOptions): Promise<VaultClient> {
  const crypto = options.crypto ?? createAppVaultCrypto();
  const session = options.session ?? createAppSyncSession(options.uid);
  // No await between the check and the call: the app's fetch reads the signed-in user at once.
  const fetchFn: VaultClientOptions["fetchFn"] = (path, init) =>
    options.currentUid() === options.uid ? options.fetchFn(path, init) : Promise.reject(new Error("the signed-in account changed"));
  const transport = createVaultTransport({ fetchFn, timeoutMs: options.timeoutMs });
  const locks = options.locks ?? browserLocks();
  const engine = createSyncEngine({
    store: options.store,
    transport,
    crypto,
    session,
    now: options.now,
    ...(locks === undefined ? {} : { locks, lockScope: options.uid }),
  });

  // One guard per read call: captured once at the start, checked after every
  // await by the reads — `locked` when the key locked, `account-changed` when
  // the signed-in account moved.
  const readContext = (): ReadContext => {
    const guard = session.capture();
    return {
      store: options.store,
      crypto,
      check() {
        if (!session.isUnlocked()) throw new ReadStopped("locked");
        try {
          session.assert(guard);
        } catch {
          throw new ReadStopped("account-changed");
        }
      },
    };
  };

  return {
    uid: options.uid,
    store: options.store,
    engine,
    vaults: () => readVaultViews(readContext()),
    notes: (vaultId, onProgress) => readNoteViews(readContext(), vaultId, onProgress),
    noteText: (vaultId, id) => readNoteText(readContext(), vaultId, id),
    trashCount: (vaultId) => readTrashCount(readContext(), vaultId),
    trashViews: (vaultId) => readTrashViews(readContext(), vaultId),
    trashText: (vaultId, entryId) => readTrashText(readContext(), vaultId, entryId),
    waitingDeletes: (vaultId) => readWaitingDeletes(readContext(), vaultId),
  };
}
