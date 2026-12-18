/**
 * The one module the vault pages call: store, transport, adapters, engine
 * and the reads, as one object. This file never imports `lib/api-client.ts`
 * (it throws at load when NEXT_PUBLIC_API_URL is not set) — the fetch
 * function comes in as an option.
 */

import { createVaultTransport } from "./transport-http.ts";
import { createSyncEngine } from "./sync.ts";
import type { SyncEngine, SyncSession, VaultCrypto } from "./sync.ts";
import type { VaultStore } from "./store.ts";
import { createAppVaultCrypto, createAppSyncSession } from "./app-adapters.ts";
import { ReadStopped, readNoteViews, readNoteText, readTrashViews, readVaultViews } from "./read.ts";
import type { NoteTextView, NoteView, ReadContext, ReadResult, TrashView, VaultView } from "./read.ts";

export interface VaultClientOptions {
  uid: string;
  store: VaultStore;
  fetchFn: (path: string, init: RequestInit) => Promise<Response>;
  timeoutMs?: number;
  now?: () => number;
  /** Default: createAppVaultCrypto(). */
  crypto?: VaultCrypto;
  /** Default: createAppSyncSession(). */
  session?: SyncSession;
}

export interface VaultClient {
  readonly uid: string;
  readonly store: VaultStore;
  readonly engine: SyncEngine;
  vaults(): Promise<ReadResult<VaultView[]>>;
  notes(vaultId: string, onProgress?: (done: number, total: number) => void): Promise<ReadResult<NoteView[]>>;
  noteText(vaultId: string, id: string): Promise<ReadResult<NoteTextView | { code: "not-found" }>>;
  trash(vaultId: string): Promise<ReadResult<TrashView[]>>;
}

export async function openVaultClient(options: VaultClientOptions): Promise<VaultClient> {
  const crypto = options.crypto ?? createAppVaultCrypto();
  const session = options.session ?? createAppSyncSession();
  const transport = createVaultTransport({ fetchFn: options.fetchFn, timeoutMs: options.timeoutMs });
  const engine = createSyncEngine({ store: options.store, transport, crypto, session, now: options.now });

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
    trash: (vaultId) => readTrashViews(readContext(), vaultId),
  };
}
