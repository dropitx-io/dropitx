"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useVaultClient } from "@/hooks/use-vault-client";
import { VaultSyncProvider } from "@/components/vault/use-vault-sync";
import { VaultClientGate, VaultSkeleton } from "@/components/vault/vault-gate-boxes";
import { VaultReady } from "@/components/vault/vault-ready";
import { clearBackSave } from "@/components/vault/back-save";
import { clearPendingCopySave } from "@/components/vault/pending-copy-save";
import { VaultKeyDialogs, type VaultKeyDialog } from "@/components/vault/vault-key-dialogs";

/**
 * The vault screen: the gate boxes by the state of the account key and of
 * the store, then the vault list or the three columns. Mounted inside
 * `AccountKeyProvider` and `VaultProvider` by the pages.
 */
export function VaultScreen({
  variant = "vault",
  vaultId,
  itemId,
}: {
  variant?: "vault" | "list";
  vaultId?: string;
  itemId?: string;
}) {
  const { state: clientState, uid, client, retry } = useVaultClient();
  const [currentVaultId, setCurrentVaultId] = useState<string | null>(vaultId ?? null);
  const [reloadKey, setReloadKey] = useState(0);
  const [keyDialog, setKeyDialog] = useState<VaultKeyDialog>(null);
  const reload = useCallback(() => setReloadKey((key) => key + 1), []);

  // A new vault id in the URL resets the screen's own current vault (the React pattern of adjusting state when a prop changes).
  const [previousVaultId, setPreviousVaultId] = useState<string | undefined>(vaultId);
  if (previousVaultId !== vaultId) {
    setPreviousVaultId(vaultId);
    setCurrentVaultId(vaultId ?? null);
  }

  const ready = clientState === "ready" && client !== null && uid !== null;

  // The locked, signed-out and errored states show the gate instead of the
  // editor: its armed Back save must not outlive the closing (Low-1). It
  // clears only when this screen instance was ready and stopped being:
  // browser Back remounts the page while the provider is still loading, and
  // a clear on that first mount would disarm fix 14's save before the
  // popstate reaches it (the P-1 regression on 7fe7d52).
  const wasReady = useRef(false);
  useEffect(() => {
    if (ready) {
      wasReady.current = true;
      return;
    }
    if (wasReady.current) clearBackSave();
    if (wasReady.current) clearPendingCopySave();
  }, [ready]);

  // No user in this browser is not a broken vault: the guard around the screen
  // waits for a loading tab, then offers sign-in.
  const gate =
    clientState === "loading" ? null : clientState === "signed-out" ? (
      <VaultSkeleton label="Opening your vault…" />
    ) : (
      // The box carries the page's one heading.
      <VaultClientGate
        kind={clientState as "error" | "no-key" | "locked"}
        onRetry={retry}
        onSetUp={() => setKeyDialog("setup")}
        onUnlock={() => setKeyDialog("unlock")}
      />
    );
  const body =
    clientState === "loading" ? (
      <VaultSkeleton label="Opening your vault…" />
    ) : (
      <VaultSyncProvider client={ready ? client : null} ready={ready} currentVaultId={currentVaultId} onSynced={reload}>
        {ready && client !== null && uid !== null ? (
          <VaultReady
            variant={variant}
            vaultId={vaultId}
            itemId={itemId ?? null}
            uid={uid}
            client={client}
            currentVaultId={currentVaultId}
            onSelectVault={setCurrentVaultId}
            reload={reload}
            reloadKey={reloadKey}
            onRetry={() => {
              retry();
              reload();
            }}
          />
        ) : (
          gate
        )}
      </VaultSyncProvider>
    );
  // The dialogs keep their place while the body changes, so what they hold stays.
  return (
    <>
      {body}
      <VaultKeyDialogs dialog={keyDialog} onChange={setKeyDialog} uid={uid} />
    </>
  );
}
