"use client";

import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { formatRelativeTime } from "@/lib/format-relative-time";
import type { ReadResult, TrashEntryView, TrashTextView } from "@/lib/vault/read";
import type { RestoreResult, SyncCode } from "@/lib/vault/sync";
import type { VaultClient } from "@/lib/vault/client";

/** Module-level, like vault-note-list's: the render stays pure (the lint rule). */
function timeAgo(fromMs: number): string {
  return formatRelativeTime(fromMs, Date.now());
}

/** What a restore did, in words. The delete's Undo toast says the same. */
export function restoreWords(result: RestoreResult): string {
  switch (result.kind) {
    case "restored": return `The note is back at ${result.path}.`;
    case "cancelled": return "The delete was taken back. The note is back.";
    case "already-there": return "The note's text was already there. Nothing was restored.";
    case "conflict-copy": return "The text came back as a conflict copy of the note.";
  }
}

const RESTORE_REFUSED: Partial<Record<SyncCode, string>> = {
  "unreadable": "This copy does not open on this device. It stays in the trash.",
  "not-found": "This copy is already gone.",
};
const RESTORE_FAILED = "Not restored. Try again. The copy stays in the trash.";

/** Why a restore refused, in words; both restore buttons (trash and Undo) say the same. */
export function restoreRefusedText(code: SyncCode): string {
  return RESTORE_REFUSED[code] ?? RESTORE_FAILED;
}

/**
 * The trash of one vault: the copies of deleted notes and of versions kept
 * aside, newest first. A row opens its copy read-only (a trash copy is never
 * an editor), restores it, or deletes it for good — a confirm whose Cancel
 * holds the focus, because the purge destroys text with no way back. The
 * restore and the purge are the engine's own local rules; nothing here talks
 * to the server for the purge, and a restored copy stays in the trash for
 * the rest of its 30 days.
 */
export function VaultTrash({
  vaultId,
  client,
  trashCount,
  onChanged,
}: {
  vaultId: string;
  client: VaultClient;
  /** The tree's count: a change of it means the trash changed somewhere, and the list reads again. */
  trashCount: number | null;
  /** The screen reads its data again after a restore or a purge changed notes. */
  onChanged?(): void;
}) {
  const [rows, setRows] = useState<TrashEntryView[] | null>(null);
  /** The last read refused or threw: the old rows stay and the screen says so — an empty answer would read as "gone for good". */
  const [loadFailed, setLoadFailed] = useState(false);
  const [openEntryId, setOpenEntryId] = useState<string | null>(null);
  const [openText, setOpenText] = useState<string | null>(null);
  /** The copy the Delete-forever confirm asks about. */
  const [purge, setPurge] = useState<TrashEntryView | null>(null);
  const [busy, setBusy] = useState(false);
  const runId = useRef(0);
  const readKey = useRef("");
  const openRunId = useRef(0);

  /** What one trash read does to the screen: ok sets the rows and clears the flag; a refusal or a throw keeps the old rows and raises the flag. */
  const takeRows = (result: ReadResult<TrashEntryView[]>): void => {
    if (result.ok) {
      setRows(result.value);
      setLoadFailed(false);
    } else {
      setLoadFailed(true);
    }
  };

  useEffect(() => {
    // One counter for all three roads (effect, reload, retry — NEX-73 review
    // 2): the last asked read wins. The key keeps a re-run for the same vault
    // and count from bumping it.
    const key = `${client.uid}:${vaultId}:${trashCount ?? "x"}`;
    const my = readKey.current === key ? runId.current : ++runId.current;
    readKey.current = key;
    let live = true;
    void client
      .trashViews(vaultId)
      .then((result) => {
        if (!live || my !== runId.current) return;
        takeRows(result);
      })
      .catch(() => {
        if (live && my === runId.current) setLoadFailed(true);
      });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the read rides this effect's client, vault and count
  }, [client, vaultId, trashCount]);

  const askRows = (): number => {
    const my = ++runId.current;
    readKey.current = `${client.uid}:${vaultId}:${trashCount ?? "x"}`;
    void client
      .trashViews(vaultId)
      .then((result) => {
        if (my !== runId.current) return;
        takeRows(result);
      })
      .catch(() => {
        if (my === runId.current) setLoadFailed(true);
      });
    return my;
  };

  const reload = (): void => {
    askRows();
    onChanged?.();
  };

  const retry = (): void => {
    askRows();
  };

  const open = async (row: TrashEntryView): Promise<void> => {
    if (openEntryId === row.entryId) {
      setOpenEntryId(null);
      setOpenText(null);
      return;
    }
    const my = ++openRunId.current;
    setOpenEntryId(row.entryId);
    setOpenText(null);
    let result: ReadResult<TrashTextView | { code: "not-found" }>;
    try {
      result = await client.trashText(vaultId, row.entryId);
    } catch {
      // A rejected read still answers: the panel never sits on "Opening…".
      if (my === openRunId.current) setOpenText("");
      return;
    }
    // A stale answer never lands under a newer row (the review's race): the
    // open text is this row's only while its open is still the last one asked.
    if (my !== openRunId.current) return;
    if (!result.ok || "code" in result.value) {
      setOpenText("");
      return;
    }
    setOpenText(result.value.unreadable ? "" : result.value.text);
  };

  const restore = async (row: TrashEntryView): Promise<void> => {
    if (busy) return;
    setBusy(true);
    try {
      const result = await client.engine.restoreFromTrash(vaultId, row.entryId);
      if (!result.ok) {
        toast(restoreRefusedText(result.code));
        return;
      }
      toast(restoreWords(result.value));
      reload();
    } finally {
      setBusy(false);
    }
  };

  const purgeConfirmed = async (): Promise<void> => {
    const row = purge;
    if (row === null || busy) return;
    setBusy(true);
    try {
      const result = await client.engine.removeFromTrash(vaultId, row.entryId);
      setPurge(null);
      if (!result.ok) {
        if (result.code === "not-found") {
          // The store already lost the copy: the row goes with this answer.
          setRows((old) => (old === null ? old : old.filter((one) => one.entryId !== row.entryId)));
        }
        toast(result.code === "not-found" ? "This copy is already gone." : "Not deleted. Try again. The copy stays in the trash.");
        return;
      }
      // The row leaves on the purge's own answer, not on the reload that
      // follows: on a full trash the reload is thrown away when the count
      // changes and a second full read has to finish first (CI run
      // 53177730392).
      setRows((old) => (old === null ? old : old.filter((one) => one.entryId !== row.entryId)));
      toast("The copy was deleted for good.");
      reload();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="grid grid-cols-1 gap-1 p-2">
      {loadFailed && (rows === null || rows.length === 0) ? (
        <div className="p-4 text-sm">
          <p className="font-medium text-foreground">The trash could not be read.</p>
          <p className="mt-1 text-muted-foreground">Your copies were not changed. Try again to see the copies.</p>
          <Button className="mt-3" onClick={retry}>
            Try again
          </Button>
        </div>
      ) : rows !== null && rows.length > 0 ? (
        <>
          {loadFailed && (
            <div role="alert" className="flex items-center gap-2 px-3 pb-2 text-xs text-destructive">
              <span className="min-w-0 flex-1">A read failed just now. The copies below may be out of date.</span>
              <Button variant="ghost" size="sm" className="h-6 shrink-0 px-2 text-xs" onClick={retry}>
                Try again
              </Button>
            </div>
          )}
          {rows.map((row) => (
            <div key={row.entryId} className="rounded-md p-2.5">
            <div className="flex min-h-10 items-start gap-2.5">
              <span className="min-w-0 flex-1">
                <span className="flex items-baseline gap-2">
                  <span className="truncate text-[14px] text-foreground/80">{row.unreadable ? "Could not be opened" : row.title || row.path}</span>
                  <span className="ml-auto shrink-0 text-xs tabular-nums text-muted-foreground">{timeAgo(row.deletedAt)}</span>
                </span>
                <span className="mt-0.5 block truncate font-mono text-[11px] text-muted-foreground">{row.path ?? row.itemId.slice(0, 8)}</span>
              </span>
            </div>
            {row.unreadable && <p className="mt-1 text-xs text-muted-foreground">This copy does not open on this device.</p>}
            <div className="mt-1.5 flex items-center gap-1.5">
              {row.keptAside && (
                <span className="rounded-full bg-active px-2 py-0.5 text-[11px] text-muted-foreground">kept aside</span>
              )}
              {!row.unreadable && (
                <Button variant="ghost" size="sm" className="h-7 px-2 text-xs" onClick={() => void open(row)}>
                  {openEntryId === row.entryId ? "Hide" : "Open"}
                </Button>
              )}
              <Button variant="outline" size="sm" className="h-7 px-2 text-xs" onClick={() => void restore(row)} disabled={busy}>
                Restore
              </Button>
              <Button variant="ghost" size="sm" className="h-7 px-2 text-xs text-destructive" onClick={() => setPurge(row)} disabled={busy}>
                Delete forever
              </Button>
            </div>
            {openEntryId === row.entryId &&
              (openText === null ? (
                <p className="mt-2 text-xs text-muted-foreground">Opening…</p>
              ) : openText === "" ? (
                <p className="mt-2 text-xs text-muted-foreground">This copy does not open on this device.</p>
              ) : (
                <textarea
                  aria-label="Trashed copy"
                  readOnly
                  value={openText}
                  spellCheck={false}
                  className="mt-2 h-40 w-full resize-none rounded-md border border-rule bg-background p-2 font-mono text-xs leading-relaxed text-foreground outline-none"
                />
              ))}
          </div>
          ))}
        </>
      ) : rows === null ? (
        <div className="grid gap-3 p-3">
          {[0, 1, 2].map((index) => (
            <div key={index} className="h-8 animate-pulse rounded-md bg-active" />
          ))}
        </div>
      ) : (
        <div className="p-4 text-sm text-muted-foreground">
          <p className="font-medium text-foreground">The trash is empty.</p>
          <p className="mt-1">Deleted notes stay here for 30 days, then go for good.</p>
        </div>
      )}
      {purge !== null && (
        <Dialog open onOpenChange={(value) => (value || busy ? undefined : setPurge(null))}>
          <DialogContent className="max-w-sm" onOpenAutoFocus={(event) => event.preventDefault()}>
            <DialogTitle>Delete this copy?</DialogTitle>
            <DialogDescription>This copy of {purge.path ?? "the note"} is gone for good. No one can bring it back.</DialogDescription>
            <div className="grid gap-2">
              <Button variant="destructive" onClick={() => void purgeConfirmed()} disabled={busy}>
                {busy ? "Deleting…" : "Delete forever"}
              </Button>
              <Button variant="ghost" onClick={() => setPurge(null)} disabled={busy} autoFocus>
                Cancel
              </Button>
            </div>
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}
