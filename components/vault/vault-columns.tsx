"use client";

import { useMemo, useState } from "react";
import { FolderOpen, Plus } from "lucide-react";
import { cn } from "@/lib/utils";
import { buildFolderTree, notesIn } from "@/lib/vault/tree";
import type { FolderNode } from "@/lib/vault/tree";
import type { NoteTextView, NoteView, VaultView } from "@/lib/vault/read";
import type { VaultClient } from "@/lib/vault/client";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Bar } from "@/components/app-shell/shell-skeleton";
import { Button } from "@/components/ui/button";
import { useVaultSync } from "@/components/vault/use-vault-sync";
import { useVaultExport } from "@/components/vault/use-vault-export";
import { VaultNoteList } from "@/components/vault/vault-note-list";
import { VaultNotePane } from "@/components/vault/vault-note-pane";
import { VaultSwitcher } from "@/components/vault/vault-switcher";
import { VaultSyncStatus } from "@/components/vault/vault-sync-status";
import { TRASH_FOLDER, VaultTree } from "@/components/vault/vault-tree";
import { VaultTrash } from "@/components/vault/vault-trash";

function folderAt(tree: FolderNode, path: string): FolderNode | null {
  if (tree.path === path) return tree;
  for (const folder of tree.folders) {
    const found = folderAt(folder, path);
    if (found !== null) return found;
  }
  return null;
}

/**
 * The vault screen's three columns: tree 232, notes 288, the note (1280
 * and up); notes 256 and the note with the tree in a popover (1024 to
 * 1199); one pane at a time below 1024. Each column has a 40px head with a
 * hairline under it and scrolls alone; a 1px rule separates them.
 */
export function VaultColumns({
  vaultId,
  itemId,
  vaults,
  notes,
  trashCount,
  waitingDeletes = 0,
  note,
  noteMissing,
  progress,
  onRename,
  onCreate,
  onCreateNote,
  onSelectVault,
  onNavigate,
  onRegisterLeaveGate,
  onDeleted,
  onChanged,
  client,
  offline,
}: {
  vaultId: string;
  itemId: string | null;
  vaults: VaultView[];
  notes: NoteView[] | null;
  trashCount: number | null;
  /** Deletes that wait to be pushed: their notes are not in `notes`. */
  waitingDeletes?: number;
  note: NoteTextView | null;
  noteMissing: boolean;
  progress: { done: number; total: number } | null;
  onRename(vault: VaultView): void;
  onCreate(): void;
  onCreateNote?(): void;
  onSelectVault(id: string): void;
  /** A move inside the vault: a URL write and a state change, never a router navigation (NEX-170). */
  onNavigate?(href: string, opts?: { replace?: boolean }): void;
  onRegisterLeaveGate?(gate: ((href: string | null) => Promise<boolean>) | null): void;
  onDeleted?(): void;
  onChanged?(): void;
  client?: VaultClient | null;
  /** The sync is offline (NEX-72): the editor names the unsent text and offers a copy. */
  offline?: boolean;
}) {
  const sync = useVaultSync();
  const [folder, setFolder] = useState<string | null>(null);
  const exporter = useVaultExport(client ?? null, vaultId, vaults.find((vault) => vault.id === vaultId)?.name ?? null);

  // A new vault in the URL clears the folder selection (state adjusted when the prop changes).
  const [previousVault, setPreviousVault] = useState(vaultId);
  if (previousVault !== vaultId) {
    setPreviousVault(vaultId);
    setFolder(null);
  }

  const tree = useMemo(() => buildFolderTree(notes ?? []), [notes]);
  // A folder lists what its count in the tree counts: its subfolders' notes too.
  const inTrash = folder === TRASH_FOLDER;
  const rows = useMemo(() => {
    if (inTrash) return [];
    if (folder === null) return notes ?? [];
    const node = folderAt(tree, folder);
    return node === null ? [] : notesIn(node);
  }, [tree, folder, inTrash, notes]);
  const folderName = folder === null ? "All notes" : inTrash ? "Trash" : (folder.split("/").pop() ?? folder);
  const waiting = (notes ?? []).filter((view) => view.pending || view.pendingDelete).length + waitingDeletes;
  const copies = itemId === null || notes === null ? null : notes.filter((view) => view.copyOf === itemId);
  // Undefined while the list is still loading: the pane must not claim the
  // original is gone before the vault's notes are known (NEX-73 review 2).
  const knownIds = useMemo(() => (notes === null ? undefined : new Set(notes.map((view) => view.id))), [notes]);
  const switcher = (
    <VaultSwitcher
      vaults={vaults}
      currentVaultId={vaultId}
      onSelect={onSelectVault}
      onAllVaults={onNavigate ? () => onNavigate("/vault/all") : undefined}
      onNew={onCreate}
      onRename={onRename}
    />
  );
  const status = (hidden: string) => (
    <div className={hidden}>
      <VaultSyncStatus state={sync.state} waiting={waiting} onTryNow={sync.syncNow} offline={offline} />
    </div>
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <h1 className="sr-only">Vault</h1>
      <div className="flex min-h-0 flex-1">
        <nav aria-label="Folders" className="hidden min-h-0 w-[232px] shrink-0 flex-col border-r border-rule xl:flex">
          <div className="flex h-10 shrink-0 items-center px-2">{switcher}</div>
          <div className="min-h-0 flex-1 overflow-y-auto p-2">
            <VaultTree root={tree} trashCount={trashCount} selected={folder} onSelect={setFolder} />
          </div>
          {status("shrink-0 border-t border-rule")}
        </nav>

        <nav
          aria-label="Notes"
          className={cn(
            "flex min-h-0 flex-col border-r border-rule max-lg:flex-1 lg:w-[256px] lg:shrink-0 xl:w-[288px]",
            itemId === null ? "w-full" : "max-lg:hidden",
          )}
        >
          <div className="flex h-10 shrink-0 items-center gap-1.5 border-b border-rule px-2 xl:hidden">
            {switcher}
            <Popover>
              <PopoverTrigger
                aria-label="Folders"
                className="grid size-8 shrink-0 place-items-center rounded-md text-muted-foreground transition-colors hover:bg-active hover:text-foreground max-md:size-10"
              >
                <FolderOpen className="size-4" strokeWidth={1.5} aria-hidden />
              </PopoverTrigger>
              <PopoverContent align="start" className="max-h-[60svh] w-64 gap-0 overflow-y-auto p-2">
                <VaultTree root={tree} trashCount={trashCount} selected={folder} onSelect={setFolder} />
              </PopoverContent>
            </Popover>
            {client != null && !inTrash && (
              <Button
                variant="outline"
                size="sm"
                className="ml-auto mr-1 h-7 shrink-0 gap-1 px-2 text-xs"
                onClick={exporter.exportZip}
                disabled={exporter.packing}
              >
                {exporter.packing ? "Packing…" : "Export"}
              </Button>
            )}
          </div>
          <div className="hidden h-10 shrink-0 items-center gap-2 border-b border-rule px-4 xl:flex">
            <span className="min-w-0 truncate text-sm font-medium">{folderName}</span>
            <span className="ml-auto shrink-0 text-xs tabular-nums text-muted-foreground">
              {inTrash ? (
                <>
                  {trashCount ?? 0} {trashCount === 1 ? "copy" : "copies"}
                </>
              ) : (
                <>
                  {rows.length} {rows.length === 1 ? "note" : "notes"}
                </>
              )}
            </span>
            {onCreateNote && !inTrash && (
              <Button variant="outline" size="sm" className="ml-2 h-7 shrink-0 gap-1 px-2 text-xs" onClick={onCreateNote}>
                <Plus className="size-3.5" strokeWidth={1.5} aria-hidden />
                New note
              </Button>
            )}
            {client != null && !inTrash && (
              <Button
                variant="outline"
                size="sm"
                className="ml-2 h-7 shrink-0 gap-1 px-2 text-xs"
                onClick={exporter.exportZip}
                disabled={exporter.packing}
              >
                {exporter.packing ? "Packing…" : "Export"}
              </Button>
            )}
          </div>
          {status("border-b border-rule xl:hidden")}
          <div className="min-h-0 flex-1 overflow-y-auto">
            {inTrash && client != null ? (
              <VaultTrash vaultId={vaultId} client={client} trashCount={trashCount} onChanged={onChanged} />
            ) : notes === null ? (
              <div className="grid gap-3 p-3">
                {[0, 1, 2, 3, 4].map((index) => (
                  <Bar key={index} className="block h-8 rounded-md" />
                ))}
              </div>
            ) : rows.length === 0 ? (
              <div className="p-4 text-sm text-muted-foreground">
                <p className="font-medium text-foreground">{folder === null ? "No notes yet" : "This folder has no notes."}</p>
                {folder === null ? (
                  <>
                    <p className="mt-1">Write the first note — it stays encrypted on this device until it syncs.</p>
                    {onCreateNote && (
                      <Button className="mt-3" onClick={onCreateNote}>
                        Write the first note
                      </Button>
                    )}
                  </>
                ) : (
                  <p className="mt-1">Notes in this folder show up here.</p>
                )}
              </div>
            ) : (
              <VaultNoteList vaultId={vaultId} notes={rows} openItemId={itemId} onNavigate={onNavigate} />
            )}
            {progress !== null && progress.done < progress.total && (
              <p className="px-3 pb-2 text-xs tabular-nums text-muted-foreground">
                Opening {progress.done} of {progress.total}…
              </p>
            )}
            {exporter.progress !== null && (
              <p className="px-3 pb-2 text-xs tabular-nums text-muted-foreground">
                Packing {exporter.progress.done} of {exporter.progress.total}…
              </p>
            )}
          </div>
        </nav>

        <section aria-label="Note" className={cn("min-h-0 flex-1 flex-col", itemId === null ? "hidden lg:flex" : "flex")}>
          {itemId === null ? null : (
            <VaultNotePane
              vaultId={vaultId}
              note={note}
              noteMissing={noteMissing}
              client={client}
              onNavigate={onNavigate}
              onRegisterLeaveGate={onRegisterLeaveGate}
              itemId={itemId}
              onDeleted={onDeleted}
              onChanged={onChanged}
              copies={copies}
              knownIds={knownIds}
              offline={offline}
            />
          )}
        </section>
      </div>
    </div>
  );
}
