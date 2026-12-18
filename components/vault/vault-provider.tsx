"use client";

/**
 * Mounts the vault client where signed-in pages are framed: one client per
 * signed-in account for the whole tab, built on the account key session's
 * status. The provider holds no decrypted data — no note text, no path, no
 * title; the client decrypts only while a read runs.
 */

import { createContext, useEffect, useMemo, useState } from "react";
import { authFetch } from "@/lib/api-client";
import { useAuth } from "@/components/auth-provider";
import { useOptionalAccountKey } from "@/components/account-key-provider";
import { openVaultClient } from "@/lib/vault/client";
import type { VaultClient } from "@/lib/vault/client";
import { openVaultStore } from "@/lib/vault/indexeddb-store";

export type VaultClientState = "signed-out" | "loading" | "no-key" | "locked" | "ready";

export interface VaultClientStateValue {
  state: VaultClientState;
  uid: string | null;
  /** Set only in the "ready" state. */
  client: VaultClient | null;
}

export const VaultClientContext = createContext<VaultClientStateValue | null>(null);

// One client per signed-in account for the whole tab: uid → the promise of
// its client. A second mount with the same uid gets the same client.
const clients = new Map<string, Promise<VaultClient>>();

function openClientFor(uid: string): Promise<VaultClient> {
  const known = clients.get(uid);
  if (known !== undefined) return known;
  const promise = openVaultStore(uid).then((store) => openVaultClient({ uid, store, fetchFn: authFetch }));
  clients.set(uid, promise);
  return promise;
}

export function VaultProvider({ children }: { children: React.ReactNode }) {
  const { user } = useAuth();
  const accountKey = useOptionalAccountKey();
  const uid = user?.uid ?? null;
  const keyStatus = accountKey?.status ?? "unknown";
  // The account whose client opened last, held with its uid: a client of
  // another account is never shown for this one while its store opens.
  const [opened, setOpened] = useState<{ uid: string; client: VaultClient } | null>(null);

  // When the signed-in account changes, the entry of the account that left is
  // dropped, so its store is never opened for the new account.
  useEffect(() => {
    for (const key of [...clients.keys()]) {
      if (key !== uid) clients.delete(key);
    }
  }, [uid]);

  useEffect(() => {
    if (uid === null) return;
    let live = true;
    openClientFor(uid).then(
      (client) => {
        if (live) setOpened({ uid, client });
      },
      () => {
        // A store that fails to open is dropped, so a later mount tries again.
        if (live) clients.delete(uid);
      },
    );
    return () => {
      live = false;
    };
  }, [uid]);

  const value = useMemo<VaultClientStateValue>(() => {
    if (uid === null) return { state: "signed-out", uid: null, client: null };
    const client = opened !== null && opened.uid === uid ? opened.client : null;
    if (keyStatus === "unknown" || (keyStatus === "unlocked" && client === null)) {
      return { state: "loading", uid, client: null };
    }
    if (keyStatus === "none") return { state: "no-key", uid, client: null };
    if (keyStatus === "locked") return { state: "locked", uid, client: null };
    return { state: "ready", uid, client };
  }, [uid, keyStatus, opened]);

  return <VaultClientContext.Provider value={value}>{children}</VaultClientContext.Provider>;
}
