"use client";

/**
 * Mounts the vault client where signed-in pages are framed: one client per
 * signed-in account for the whole tab, built on the account key session's
 * status. The provider holds no decrypted data — no note text, no path, no
 * title; the client decrypts only while a read runs.
 */

import { createContext, useCallback, useEffect, useMemo, useState } from "react";
import { authFetch } from "@/lib/api-client";
import { auth } from "@/lib/firebase/client";
import { useAuth } from "@/components/auth-provider";
import { useOptionalAccountKey } from "@/components/account-key-provider";
import { openVaultClient } from "@/lib/vault/client";
import type { VaultClient } from "@/lib/vault/client";
import { getClient, dropClient, keepOnlyAccount } from "@/lib/vault/client-cache";
import { openVaultStore } from "@/lib/vault/indexeddb-store";

export type VaultClientState = "signed-out" | "loading" | "no-key" | "locked" | "error" | "ready";

export interface VaultClientStateValue {
  state: VaultClientState;
  uid: string | null;
  /** Set only in the "ready" state. */
  client: VaultClient | null;
  /** Opens the store again after the "error" state. */
  retry: () => void;
}

export const VaultClientContext = createContext<VaultClientStateValue | null>(null);

function openClientFor(uid: string): Promise<VaultClient> {
  const currentUid = () => auth.currentUser?.uid ?? null;
  return getClient(uid, (id) => openVaultStore(id).then((store) => openVaultClient({ uid: id, currentUid, store, fetchFn: authFetch })));
}

export function VaultProvider({ children }: { children: React.ReactNode }) {
  const { user } = useAuth();
  const accountKey = useOptionalAccountKey();
  const uid = user?.uid ?? null;
  const keyStatus = accountKey?.status ?? "unknown";
  // The account whose client opened last, held with its uid: a client of
  // another account is never shown for this one while its store opens. The
  // failed uid is kept the same way, so an account change drops the error.
  const [opened, setOpened] = useState<{ uid: string; client: VaultClient } | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  // When the signed-in account changes, every other account's entry is
  // dropped, so its store is never opened for the new account.
  useEffect(() => {
    keepOnlyAccount(uid);
  }, [uid]);

  useEffect(() => {
    if (uid === null) return;
    let live = true;
    openClientFor(uid).then(
      (client) => {
        if (live) {
          setOpened({ uid, client });
          setFailed((f) => (f === uid ? null : f));
        }
      },
      () => {
        // The failed entry is dropped, so the retry opens again.
        if (live) {
          dropClient(uid);
          setFailed(uid);
        }
      },
    );
    return () => {
      live = false;
    };
  }, [uid, attempt]);

  const retry = useCallback(() => {
    if (uid === null) return;
    dropClient(uid);
    setFailed((f) => (f === uid ? null : f));
    setAttempt((n) => n + 1);
  }, [uid]);

  // The first that applies wins: signed-out, then the key status, then the
  // store's failure, then the store still opening.
  const value = useMemo<VaultClientStateValue>(() => {
    if (uid === null) return { state: "signed-out", uid: null, client: null, retry };
    const client = opened !== null && opened.uid === uid ? opened.client : null;
    if (keyStatus === "unknown") return { state: "loading", uid, client: null, retry };
    if (keyStatus === "none") return { state: "no-key", uid, client: null, retry };
    if (keyStatus === "locked") return { state: "locked", uid, client: null, retry };
    if (failed === uid) return { state: "error", uid, client: null, retry };
    if (client === null) return { state: "loading", uid, client: null, retry };
    return { state: "ready", uid, client, retry };
  }, [uid, keyStatus, opened, failed, retry]);

  return <VaultClientContext.Provider value={value}>{children}</VaultClientContext.Provider>;
}
