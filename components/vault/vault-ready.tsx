"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import type { VaultView } from "@/lib/vault/read";
import type { VaultClient } from "@/lib/vault/client";
import { vaultGate } from "@/lib/vault/ui-marks";
import { readLastVaultId, saveLastVaultId, useVaultData } from "@/components/vault/use-vault-data";
import { useVaultSync } from "@/components/vault/use-vault-sync";
import { VaultClientGate, VaultFirstRun, VaultNotLoaded, VaultSkeleton } from "@/components/vault/vault-gate-boxes";
import { VaultColumns } from "@/components/vault/vault-columns";
import { VaultDialogs } from "@/components/vault/vault-dialogs";
import { NewNoteDialog } from "@/components/vault/vault-note-editor";
import { VaultListView } from "@/components/vault/vault-list-view";
import { registerReload } from "@/components/vault/sync-poke";

/**
 * The signed-in vault screen once its client is ready: the gate of the sync
 * state and vault count, then the vault list or the three columns.
 */
export function VaultReady({
  variant,
  vaultId,
  itemId,
  uid,
  client,
  currentVaultId,
  onSelectVault,
  reload,
  reloadKey,
  onRetry,
}: {
  variant: "vault" | "list";
  vaultId: string | undefined;
  itemId: string | null;
  uid: string;
  client: VaultClient;
  currentVaultId: string | null;
  onSelectVault(id: string | null): void;
  reload(): void;
  reloadKey: number;
  /** After a read that threw: opens the vault again. */
  onRetry(): void;
}) {
  const router = useRouter();
  const data = useVaultData(client, uid, vaultId ?? null, itemId, reloadKey);
  const { state: syncState, syncNow, requestAll } = useVaultSync();
  // NEX-170: offline, a move inside the vault must stay in the app. Next
  // serves a fulfilled full prefetch from the segment cache without
  // fetching; the roads the switcher's vault buttons and the dialogs push
  // (each vault route and the list) are prefetched here, online, before
  // they are needed. The note rows and the pane links carry their own
  // prefetch; a target that was never prefetched (a copy made offline)
  // still falls back to the browser's error page — Next's own fallback.
  const vaultIds = data.vaults === null ? null : data.vaults.map((vault) => vault.id).join(",");
  useEffect(() => {
    if (vaultIds === null) return;
    router.prefetch("/vault/all", { kind: "full" });
    for (const id of vaultIds.split(",")) router.prefetch(`/vault/${id}`, { kind: "full" });
  }, [router, vaultIds]);
  // This mounted screen's reload, for an undo that outlives the pane that
  // showed the delete (NEX-163): the toast's action runs it after the
  // restore, offline included. The registration follows the client and the
  // screen: unmounting takes it back, like the sync provider's poke.
  useEffect(() => registerReload(client, reload), [client, reload]);
  const [createOpen, setCreateOpen] = useState(false);
  const [renameVault, setRenameVault] = useState<VaultView | null>(null);
  const [limitOpen, setLimitOpen] = useState(false);
  const [noteDialogOpen, setNoteDialogOpen] = useState(false);
  // While the editor is dirty it registers its leave ask here; every
  // navigation the vault screen owns — the switcher's vault buttons, the
  // New note button — holds on it (fix 6). Note rows are anchors and the
  // editor's own click guard holds those.
  const leaveGateRef = useRef<((href: string | null) => Promise<boolean>) | null>(null);
  const maybeLeave = useCallback(
    (href: string | null): Promise<boolean> => {
      const gate = leaveGateRef.current;
      return gate !== null ? gate(href) : Promise.resolve(true);
    },
    [],
  );
  const guardedSelect = useCallback(
    (id: string) => {
      void maybeLeave(`/vault/${id}`).then((leave) => {
        if (leave) {
          onSelectVault(id);
          router.push(`/vault/${id}`);
        }
      });
    },
    [maybeLeave, onSelectVault, router],
  );
  // "New vault" opens a dialog whose done() moves to the created vault, so the
  // dirty editor's ask comes first, exactly like New note — text typed while
  // the ask is open rides the same save-and-leave answer (Low-1's neighbour).
  const guardedCreate = useCallback(() => {
    void maybeLeave(null).then((leave) => {
      if (leave) setCreateOpen(true);
    });
  }, [maybeLeave]);
  const title = variant === "list" ? "Vaults" : "Vault";
  const gate = vaultGate("ready", syncState, data.vaults === null ? null : data.vaults.length);

  // `/vault` with no vault of its own in the URL: the last vault, else the first. The URL then names the vault.
  useEffect(() => {
    if (variant !== "vault" || vaultId !== undefined || data.vaults === null) return;
    const last = readLastVaultId(uid);
    const pick = (last !== null && data.vaults.some((vault) => vault.id === last) ? last : (data.vaults[0]?.id ?? null)) ?? null;
    if (pick === null) return;
    onSelectVault(pick);
    router.replace(`/vault/${pick}`);
  }, [variant, vaultId, data.vaults, uid, router, onSelectVault]);

  // The last vault id is kept on the device: a vault id, nothing else (rule 16).
  useEffect(() => {
    if (variant === "vault" && currentVaultId !== null) saveLastVaultId(uid, currentVaultId);
  }, [variant, currentVaultId, uid]);

  const done = useCallback(
    (createdVaultId: string | null) => {
      setCreateOpen(false);
      setRenameVault(null);
      reload();
      requestAll();
      if (createdVaultId !== null) {
        onSelectVault(createdVaultId);
        router.push(`/vault/${createdVaultId}`);
      }
    },
    [reload, requestAll, router, onSelectVault],
  );

  const unknownId = vaultId !== undefined && data.vaults !== null && !data.vaults.some((vault) => vault.id === vaultId);
  const dialogs = (
    <VaultDialogs
      client={client}
      createOpen={createOpen}
      onCloseCreate={() => setCreateOpen(false)}
      renameVault={renameVault}
      onCloseRename={() => setRenameVault(null)}
      limitOpen={limitOpen}
      onCloseLimit={() => setLimitOpen(false)}
      vaultCount={data.vaults?.length ?? 0}
      onDone={done}
      onLimitReached={() => {
        setCreateOpen(false);
        setLimitOpen(true);
      }}
    />
  );

  if (data.failed) {
    return <VaultClientGate kind="error" onRetry={onRetry} onSetUp={() => {}} onUnlock={() => {}} />;
  }
  if (gate.state === "loading") {
    return <VaultSkeleton label="Opening your vault…" />;
  }
  if (gate.state === "first-run") {
    return (
      <>
        <VaultFirstRun title={title} onCreate={guardedCreate} />
        {dialogs}
      </>
    );
  }
  if (gate.state === "offline-empty" || gate.state === "not-loaded") {
    return (
      <>
        <VaultNotLoaded gate={gate.state} title={title} onTryAgain={() => { reload(); syncNow(); }} />
        {dialogs}
      </>
    );
  }
  if (variant === "list" || unknownId) {
    return (
      <>
        <VaultListView vaults={data.vaults ?? []} onCreate={guardedCreate} onRename={setRenameVault} />
        {dialogs}
      </>
    );
  }
  return (
    <>
      <VaultColumns
        vaultId={vaultId as string}
        itemId={itemId}
        vaults={data.vaults ?? []}
        notes={data.notes}
        trashCount={data.trashCount}
        waitingDeletes={data.waitingDeletes}
        note={data.note}
        noteMissing={data.noteMissing}
        progress={data.progress}
        onRename={setRenameVault}
        onCreate={guardedCreate}
        onCreateNote={() => {
          void maybeLeave(null).then((leave) => {
            if (leave) setNoteDialogOpen(true);
          });
        }}
        onSelectVault={guardedSelect}
        onRegisterLeaveGate={(gate) => {
          leaveGateRef.current = gate;
        }}
        onDeleted={() => {
          reload();
          requestAll();
          router.replace(`/vault/${vaultId}`);
        }}
        onChanged={() => {
          reload();
          requestAll();
        }}
        client={client}
        offline={syncState.kind === "offline"}
      />
      {dialogs}
      <NewNoteDialog
        client={client}
        vaultId={vaultId as string}
        open={noteDialogOpen}
        onClose={() => setNoteDialogOpen(false)}
        onCreated={(noteId) => {
          setNoteDialogOpen(false);
          reload();
          router.push(`/vault/${vaultId}/${noteId}`);
        }}
      />
    </>
  );
}
