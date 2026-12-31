"use client";

import { useCallback, useState } from "react";
import { useVaultClient } from "@/hooks/use-vault-client";
import { SetupDialog } from "@/components/account-key/setup-dialog";
import { UnlockDialog } from "@/components/account-key/unlock-dialog";
import { VaultSyncProvider } from "@/components/vault/use-vault-sync";
import { VaultClientGate, VaultSkeleton } from "@/components/vault/vault-gate-boxes";
import { VaultReady } from "@/components/vault/vault-ready";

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
  const [keyDialog, setKeyDialog] = useState<"setup" | "unlock" | null>(null);
  const reload = useCallback(() => setReloadKey((key) => key + 1), []);

  // A new vault id in the URL resets the screen's own current vault (the React pattern of adjusting state when a prop changes).
  const [previousVaultId, setPreviousVaultId] = useState<string | undefined>(vaultId);
  if (previousVaultId !== vaultId) {
    setPreviousVaultId(vaultId);
    setCurrentVaultId(vaultId ?? null);
  }

  const ready = clientState === "ready" && client !== null && uid !== null;
  const title = variant === "list" ? "Vaults" : "Vault";

  if (clientState === "loading") return <VaultSkeleton label="Opening your vault…" />;
  const gate = (
    <div className="flex min-h-0 flex-1 flex-col">
      <h1 className={clientState === "error" ? undefined : "sr-only"}>{title}</h1>
      <VaultClientGate
        kind={clientState === "signed-out" ? "error" : (clientState as "error" | "no-key" | "locked")}
        onRetry={retry}
        onSetUp={() => setKeyDialog("setup")}
        onUnlock={() => setKeyDialog("unlock")}
      />
      <SetupDialog open={keyDialog === "setup"} onOpenChange={(next) => setKeyDialog(next ? "setup" : null)} />
      <UnlockDialog
        open={keyDialog === "unlock"}
        onOpenChange={(next) => setKeyDialog(next ? "unlock" : null)}
        onRecover={() => setKeyDialog(null)}
      />
    </div>
  );
  return (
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
        />
      ) : (
        gate
      )}
    </VaultSyncProvider>
  );
}
