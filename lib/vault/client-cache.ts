/**
 * One vault client per signed-in account for the whole tab: uid → the
 * promise of its client. No React here, so the cache runs — and is tested —
 * under Node. A promise that rejects is dropped at once, so the next call
 * opens again; a promise still in flight is handed to every caller of the
 * same uid, never started twice.
 */

import type { VaultClient } from "./client.ts";

/** Opens the client of one account (the provider hands it the store and client opens). */
export type ClientOpener = (uid: string) => Promise<VaultClient>;

const clients = new Map<string, Promise<VaultClient>>();

export function getClient(uid: string, open: ClientOpener): Promise<VaultClient> {
  const known = clients.get(uid);
  if (known !== undefined) return known;
  const promise = open(uid);
  clients.set(uid, promise);
  // A rejection drops its own entry, and only while it is still the one
  // stored: the next call (a retry, or a later mount) opens again.
  promise.catch(() => {
    if (clients.get(uid) === promise) clients.delete(uid);
  });
  return promise;
}

/** Drops one account's entry; the next getClient opens again. */
export function dropClient(uid: string): void {
  clients.delete(uid);
}

/** Drops every account's entry but this one (a null uid drops all). */
export function keepOnlyAccount(uid: string | null): void {
  for (const key of [...clients.keys()]) {
    if (key !== uid) clients.delete(key);
  }
}

/** Tests only: empty the cache. */
export function __resetClientCache(): void {
  clients.clear();
}
