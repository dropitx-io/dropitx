"use client";

import { useEffect, useRef, useState } from "react";
import type { RefObject } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import type { VaultClient } from "@/lib/vault/client";
import type { SyncCode } from "@/lib/vault/sync";
import { pokeReload, pokeSync } from "@/components/vault/sync-poke";
import { restoreRefusedText, restoreWords } from "@/components/vault/vault-trash";

/** What the delete asks of an open editor, so no typed text is lost and nothing writes the note again. */
export interface EditorDeleteHandle {
  /** The draft differs from what is saved on this device. */
  unsaved(): boolean;
  /**
   * Locks the text and saves it. Answers why the delete must not run, or null.
   * The lock stays until `release`, so after a delete nothing writes the note.
   */
  hold(): Promise<string | null>;
  /** The delete did not happen: typing and saving go on. */
  release(): void;
}

/** True for a trash that takes 30 days to empty, and for a share that a restore does not give back (server rule). */
const QUESTION =
  "Delete this note? A copy stays in the trash on this device for 30 days. If you shared the note with people, their access ends when the delete reaches the server, and restoring the note does not give it back.";
const UNSAVED = "Your unsaved changes are saved into that copy first.";
const REFUSED: Partial<Record<SyncCode, string>> = {
  "trash-full": "Not deleted. The trash on this device could not take a copy (it may be full). The note is still here.",
  "unreadable":
    "Not deleted. A version of this note on this device does not open, so it cannot be copied to the trash. The note is still here.",
  "not-found": "This note is not on this device any more.",
};
const FAILED = "Not deleted. Try again. The note is still here.";

/**
 * The confirm step of a note delete. Mounted while it asks. The delete itself
 * is the engine's `deleteNote`; an open editor saves its text first, so the
 * trash copy holds what the user last saw. The sync that sends the delete is
 * not part of this step: offline or failing, it is the status line's to show.
 */
export function VaultNoteDelete({
  vaultId,
  noteId,
  unsaved,
  client,
  editor,
  onClose,
  onDeleted,
}: {
  vaultId: string;
  noteId: string;
  /** The editor held unsaved text when the delete was asked. */
  unsaved: boolean;
  client: VaultClient;
  editor: RefObject<EditorDeleteHandle | null>;
  onClose(): void;
  /** `onScreen` is false when the user left the note while the delete waited. */
  onDeleted(onScreen: boolean): void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** The save before the delete refused it: asking again would delete what the user has not seen. */
  const [stopped, setStopped] = useState(false);
  /** False once the dialog left the screen: a delete can wait behind a slow sync. */
  const onScreenRef = useRef(true);
  useEffect(() => {
    onScreenRef.current = true;
    return () => {
      onScreenRef.current = false;
    };
  }, []);

  /** Why nothing was deleted: in the dialog, or as a message when the user has left. */
  const refuse = (text: string): void => {
    if (onScreenRef.current) setError(text);
    else toast(text);
  };

  /**
   * The delete's Undo (NEX-73): the engine's restore of the copy the delete
   * made, the result kind in words, the screen read again. The toast holds
   * the action for 10 seconds; after that, the trash is the way back.
   */
  async function undo(entryId: string): Promise<void> {
    try {
      const result = await client.engine.restoreFromTrash(vaultId, entryId);
      if (!result.ok) {
        toast(restoreRefusedText(result.code));
        return;
      }
      toast(restoreWords(result.value));
      pokeSync(client, vaultId);
      // The screen that is open now reads again at once, offline included
      // (NEX-163): a failed sync never fires onSynced, so the undo carries
      // the re-read itself.
      pokeReload(client);
    } catch {
      // A thrown restore still answers (NEX-73 review): the person is never left with a silent Undo.
      toast(restoreRefusedText("internal"));
    }
  }

  async function confirm(): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError(null);
    const open = editor.current;
    let deleted = false;
    try {
      const stop = open === null ? null : await open.hold();
      if (stop !== null) {
        refuse(stop);
        setStopped(true);
        return;
      }
      const result = await client.engine.deleteNote(vaultId, noteId);
      if (!result.ok) {
        refuse(REFUSED[result.code] ?? FAILED);
        return;
      }
      deleted = true;
      // The delete commits into the store here; the sync that sends it is
      // not part of this step (the header comment). If the user has left the
      // note — or the vault section — nothing else asks for a run in time
      // (fix N-1): poke the live runner, or sync this vault directly when
      // no runner is mounted.
      pokeSync(client, vaultId);
      const entryId = result.value.trashEntryId;
      if (entryId !== null) {
        toast("Note deleted. A copy stays in the trash on this device for 30 days.", {
          duration: 10_000,
          action: { label: "Undo", onClick: () => void undo(entryId) },
        });
      }
      onDeleted(onScreenRef.current);
    } catch {
      refuse(FAILED);
    } finally {
      if (!deleted) {
        open?.release();
        setBusy(false);
      }
    }
  }

  return (
    <Dialog open onOpenChange={(value) => (value || busy ? undefined : onClose())}>
      <DialogContent className="max-w-sm" onOpenAutoFocus={(event) => event.preventDefault()}>
        <DialogTitle>Delete note</DialogTitle>
        <DialogDescription>{unsaved ? `${QUESTION} ${UNSAVED}` : QUESTION}</DialogDescription>
        {error !== null && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        <div className="grid gap-2">
          {!stopped && (
            <Button variant="destructive" onClick={() => void confirm()} disabled={busy}>
              {busy ? "Deleting…" : "Delete note"}
            </Button>
          )}
          <Button variant="ghost" onClick={onClose} disabled={busy} autoFocus>
            Cancel
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
