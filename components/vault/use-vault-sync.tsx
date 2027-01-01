"use client";

/**
 * The sync runner over the vault client's engine, with the clock the runner
 * itself must not own: the online and visibility listeners and the two
 * minutes interval. Gives the sync state, `syncNow` and a full `requestAll`
 * to the screen through a context. Every listener is removed on cleanup, so
 * StrictMode's double mount leaves one runner and one set of listeners.
 */

import { createContext, useContext, useEffect, useMemo, useRef, useState } from "react";
import { createSyncRunner } from "@/lib/vault/sync-runner";
import type { SyncRunner, SyncState } from "@/lib/vault/sync-runner";
import type { VaultClient } from "@/lib/vault/client";
import { registerPoke } from "@/components/vault/sync-poke";

interface VaultSyncValue {
  state: SyncState;
  syncNow(): void;
  /** request(null): the vault list and every vault. */
  requestAll(): void;
}

const VaultSyncContext = createContext<VaultSyncValue | null>(null);

export function useVaultSync(): VaultSyncValue {
  const value = useContext(VaultSyncContext);
  if (value === null) throw new Error("useVaultSync must be used inside VaultSyncProvider");
  return value;
}

export function VaultSyncProvider({
  client,
  ready,
  currentVaultId,
  onSynced,
  children,
}: {
  client: VaultClient | null;
  ready: boolean;
  currentVaultId: string | null;
  onSynced: () => void;
  children: React.ReactNode;
}) {
  const [state, setState] = useState<SyncState>({ kind: "idle" });
  const runnerRef = useRef<SyncRunner | null>(null);
  // The client the runner was made for (round 1, F1): a runner belongs to one client.
  const madeForRef = useRef<VaultClient | null>(null);
  const clientRef = useRef<VaultClient | null>(null);
  const currentRef = useRef<string | null>(currentVaultId);
  const onSyncedRef = useRef(onSynced);

  useEffect(() => {
    if (client !== null) clientRef.current = client;
  }, [client]);
  useEffect(() => {
    currentRef.current = currentVaultId;
  }, [currentVaultId]);
  useEffect(() => {
    onSyncedRef.current = onSynced;
  }, [onSynced]);

  useEffect(() => {
    if (!ready || clientRef.current === null) return;
    // A runner belongs to one client (round 1, F1): when the client is
    // another object than the one the runner was made for (an account
    // change), the old runner is disposed and a new one starts with a full
    // request — its known vault ids belong to the old account. The same
    // client coming back (the key locked and unlocked) resumes what it had.
    if (runnerRef.current !== null && madeForRef.current !== clientRef.current) {
      runnerRef.current.dispose();
      runnerRef.current = null;
      madeForRef.current = null;
    }
    const existing = runnerRef.current;
    if (existing === null) {
      const runner = createSyncRunner({
        syncVaultList: async () => {
          const current = clientRef.current;
          if (current === null) return { ok: false as const, code: "locked" as const };
          const listed = await current.engine.syncVaultList();
          if (!listed.ok) return listed;
          const vaults = await current.store.listVaults();
          return { ok: true, value: vaults.map((vault) => vault.id) };
        },
        syncVault: (vaultId) => {
          const current = clientRef.current;
          if (current === null) return Promise.resolve({ ok: false as const, code: "locked" as const });
          return current.engine.syncVault(vaultId);
        },
        onState: (next) => {
          setState(next);
          if (next.kind === "synced") onSyncedRef.current();
        },
      });
      runnerRef.current = runner;
      madeForRef.current = clientRef.current;
      runner.request(null);
    } else {
      existing.resume();
      existing.request(currentRef.current);
    }

    // A delete that commits while this provider is mounted (fix N-1) asks
    // this runner for its vault at once. The registration follows the
    // runner: one client, one poke; the cleanup takes it back.
    const unregisterPoke = registerPoke(clientRef.current, (vaultId) => {
      runnerRef.current?.request(vaultId);
    });

    const onOnline = (): void => {
      runnerRef.current?.request(null);
    };
    const onVisibility = (): void => {
      if (document.visibilityState !== "visible") return;
      const sync = runnerRef.current?.state();
      const at = sync !== undefined && sync.kind === "synced" ? sync.at : null;
      if (at === null || Date.now() - at > 60_000) runnerRef.current?.request(currentRef.current);
    };
    window.addEventListener("online", onOnline);
    document.addEventListener("visibilitychange", onVisibility);
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") runnerRef.current?.request(currentRef.current);
    }, 120_000);
    return () => {
      unregisterPoke();
      window.removeEventListener("online", onOnline);
      document.removeEventListener("visibilitychange", onVisibility);
      window.clearInterval(timer);
    };
  }, [ready, client]);

  useEffect(
    () => () => {
      runnerRef.current?.dispose();
      runnerRef.current = null;
    },
    [],
  );

  const value = useMemo<VaultSyncValue>(
    () => ({
      state,
      syncNow: () => runnerRef.current?.syncNow(),
      requestAll: () => runnerRef.current?.request(null),
    }),
    [state],
  );

  return <VaultSyncContext.Provider value={value}>{children}</VaultSyncContext.Provider>;
}
