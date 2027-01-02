"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { cn } from "@/lib/utils";
import { markName, noteMark } from "@/lib/vault/ui-marks";
import type { MarkInput } from "@/lib/vault/ui-marks";
import type { NoteTextView, NoteView } from "@/lib/vault/read";
import type { VaultClient } from "@/lib/vault/client";
import { Bar } from "@/components/app-shell/shell-skeleton";
import { Button } from "@/components/ui/button";
import { NoteReader } from "@/components/vault/note-reader";
import { VaultNoteDelete } from "@/components/vault/vault-note-delete";
import type { EditorDeleteHandle } from "@/components/vault/vault-note-delete";
import { VaultNoteEditor } from "@/components/vault/vault-note-editor";
import { peekPendingCopySave, takePendingCopySave } from "@/components/vault/pending-copy-save";

/**
 * The note column below its 40px head: Back (a link to the vault, below
 * 1024 only), the path as folders › file in mono 13px with the mark's name
 * after it when the note has one (round 1, F5), Edit and Delete at the
 * right — then the editor, the note in Read, the deleted or not-found box,
 * or flat bars while it opens.
 */
export function VaultNotePane({
  vaultId,
  note,
  noteMissing,
  client,
  onNavigate,
  onRegisterLeaveGate,
  itemId,
  onDeleted,
  onChanged,
  copies,
  knownIds,
  offline,
}: {
  vaultId: string;
  note: NoteTextView | null;
  noteMissing: boolean;
  client?: VaultClient | null;
  /** A move inside the vault: a URL write and a state change, never a router navigation (NEX-170). */
  onNavigate?(href: string, opts?: { replace?: boolean }): void;
  onRegisterLeaveGate?(gate: ((href: string | null) => Promise<boolean>) | null): void;
  /** The note the URL names: tells "deleted while open" from a note still loading. */
  itemId?: string | null;
  /** This pane deleted the note. */
  onDeleted?(): void;
  /** The note's state on this device is not what the screen read: read and sync again. */
  onChanged?(): void;
  /** The notes that name this one under `dx-conflict-copy-of` (NEX-73): the copies of the open note. */
  copies?: NoteView[] | null;
  /** The ids of the vault's notes: a copy links to its original only while that note is still here (NEX-73 review). */
  knownIds?: ReadonlySet<string>;
  /** The sync is offline (NEX-72): the editor names the unsent text and offers a copy. */
  offline?: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const [movedTo, setMovedTo] = useState<string | null>(null);
  /** The window's carried typing (N-1), with whether Save was pressed. */
  const [pressedDraft, setPressedDraft] = useState<{ draft: string; press: boolean } | null>(null);
  /** The last note this pane showed. */
  const [shownId, setShownId] = useState<string | null>(note?.id ?? null);
  /** The delete that is being asked about. */
  const [ask, setAsk] = useState<{ id: string; unsaved: boolean } | null>(null);
  const deleteRef = useRef<EditorDeleteHandle | null>(null);
  /** The note the URL names now, for a delete that ends after the user moved on. */
  const itemIdRef = useRef(itemId);
  useEffect(() => {
    itemIdRef.current = itemId;
  });
  // The committed handover clears the entry (never during render): the press
  // or typing now lives in this pane's state and rides to the editor.
  useEffect(() => {
    if (pressedDraft !== null && note !== null) takePendingCopySave(vaultId, note.id);
  });
  // The copy of a conflict move keeps the editor on it (R3); a note that is
  // gone on this device for the moment — loading, or deleted elsewhere —
  // never closes a dirty editor (R5, fixes 1 and 3). Another note does.
  if (note !== null && note.id !== shownId) {
    setShownId(note.id);
    if (note.id !== movedTo) {
      setEditing(false);
      setAsk(null);
    }
    setMovedTo(null);
  }
  // The remount road of N-1: the pane is what exists after the move's
  // completion replaced the route, so the pane opens the editor on the copy
  // with the window's carried typing (render-phase, like the shownId block
  // above). The read peeks without clearing — React may throw a concurrent
  // render away, and the entry must survive that.
  const pendingPress =
    note !== null && !note.unreadable && client != null ? peekPendingCopySave(vaultId, note.id) : null;
  if (pendingPress !== null && pressedDraft === null) {
    setPressedDraft(pendingPress);
    setEditing(true);
  }
  const parts = note !== null && note.path !== null ? note.path.split("/") : [];
  const folders = parts.slice(0, -1).join(" › ");
  const file = parts.length > 0 ? parts[parts.length - 1] : (note?.title ?? "");
  const markLabel =
    note === null
      ? null
      : (() => {
          const input: MarkInput = {
            marks: note.marks,
            problems: note.problems,
            unreadable: note.unreadable,
            conflictCopy: note.conflictCopy,
            pending: note.pending,
            neverPush: note.neverPush,
          };
          const mark = noteMark(input);
          return mark === null ? null : markName(mark);
        })();
  const deleted = note !== null ? note.pendingDelete : noteMissing && shownId !== null && shownId === itemId;
  const canEdit = note !== null && !note.unreadable && client != null && !deleted;
  const canDelete = note !== null && !note.unreadable && client != null && (!deleted || editing);
  const askDelete = (id: string): void => setAsk({ id, unsaved: deleteRef.current?.unsaved() ?? false });
  const gone = (): void => {
    setEditing(false);
    onChanged?.();
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="flex h-10 shrink-0 items-center gap-2 border-b border-rule px-4">
        <Link
          href={`/vault/${vaultId}`}
          prefetch={false}
          className="inline-flex h-8 items-center gap-1 rounded-md px-2 text-sm text-muted-foreground transition-colors hover:bg-active hover:text-foreground lg:hidden"
          onClick={(event) => {
            if (onNavigate === undefined) return;
            event.preventDefault();
            onNavigate(`/vault/${vaultId}`);
          }}
        >
          <ArrowLeft className="size-4" strokeWidth={1.5} aria-hidden />
          Back
        </Link>
        {note !== null && (
          <span className="flex min-w-0 flex-1 items-center gap-2 font-mono text-[13px]">
            <span className="min-w-0 truncate text-muted-foreground max-md:hidden">{folders !== "" ? `${folders} › ` : ""}</span>
            <span className="min-w-0 truncate text-foreground">{file}</span>
            {markLabel !== null && (
              <span className="min-w-0 shrink-[2] truncate font-sans text-[12px] text-muted-foreground">{markLabel}</span>
            )}
          </span>
        )}
        {canEdit && !editing && (
          <Button variant="ghost" size="sm" className="ml-auto h-8 shrink-0 px-2" onClick={() => setEditing(true)}>
            Edit
          </Button>
        )}
        {canDelete && (
          <Button
            variant="ghost"
            size="sm"
            className={cn("h-8 shrink-0 px-2", (editing || !canEdit) && "ml-auto")}
            onClick={() => askDelete(note.id)}
          >
            Delete
          </Button>
        )}
      </header>
      {note !== null && note.copyOf !== null && (
        <div className="flex shrink-0 flex-wrap items-center gap-1 border-b border-rule px-4 py-1.5 text-xs">
          {knownIds !== undefined && knownIds.has(note.copyOf) ? (
            <>
              <span className="text-muted-foreground">This is a conflict copy.</span>
              <Link
                href={`/vault/${vaultId}/${note.copyOf}`}
                prefetch={false}
                className="min-w-0 truncate text-foreground underline underline-offset-2"
                onClick={(event) => {
                  if (onNavigate === undefined) return;
                  event.preventDefault();
                  onNavigate(`/vault/${vaultId}/${note.copyOf}`);
                }}
              >
                Open the original note
              </Link>
            </>
          ) : knownIds === undefined ? (
            // The vault's notes are still loading: say neither way yet.
            <span className="text-muted-foreground">This is a conflict copy.</span>
          ) : (
            <span className="text-muted-foreground">Conflict copy. The original note is not in this vault any more.</span>
          )}
        </div>
      )}
      {copies !== undefined && copies !== null && copies.length > 0 && (
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-rule px-4 py-1.5 text-xs">
          <span className="text-muted-foreground">Conflict copies:</span>
          {copies.map((copy) => (
            <Link
              key={copy.id}
              href={`/vault/${vaultId}/${copy.id}`}
              prefetch={false}
              className="min-w-0 truncate underline underline-offset-2"
              onClick={(event) => {
                if (onNavigate === undefined) return;
                event.preventDefault();
                onNavigate(`/vault/${vaultId}/${copy.id}`);
              }}
            >
              {copy.title || copy.path}
            </Link>
          ))}
        </div>
      )}
      {editing && client != null ? (
        <VaultNoteEditor
          vaultId={vaultId}
          note={note}
          client={client}
          onNavigate={onNavigate}
          pressedDraft={pressedDraft}
          onPressedDraftConsumed={() => setPressedDraft(null)}
          onMoved={setMovedTo}
          onDone={() => setEditing(false)}
          onRegisterLeaveGate={onRegisterLeaveGate}
          deletedElsewhere={deleted}
          onGone={gone}
          onRevived={onChanged}
          onDeleteAgain={() => {
            if (shownId !== null) askDelete(shownId);
          }}
          deleteRef={deleteRef}
          offline={offline}
        />
      ) : deleted ? (
        <div className="grid flex-1 place-items-center p-6">
          <p className="text-sm text-muted-foreground">This note was deleted.</p>
        </div>
      ) : note !== null ? (
        <NoteReader view={note} />
      ) : noteMissing ? (
        <div className="grid flex-1 place-items-center p-6">
          <p className="text-sm text-muted-foreground">This note could not be found on this device.</p>
        </div>
      ) : (
        <div className="grid flex-1 place-content-start gap-3 p-6">
          <Bar className="h-6 w-56" />
          {["w-full", "w-5/6", "w-2/3", "w-full", "w-1/2"].map((width, index) => (
            <Bar key={index} className={cn("block", width)} />
          ))}
        </div>
      )}
      {ask !== null && client != null && (
        <VaultNoteDelete
          key={ask.id}
          vaultId={vaultId}
          noteId={ask.id}
          unsaved={ask.unsaved}
          client={client}
          editor={deleteRef}
          onClose={() => setAsk(null)}
          onDeleted={(onScreen) => {
            if (onScreen) setAsk(null);
            // The user left the note while the delete waited: close nothing, move nowhere, only read again.
            if (!onScreen || itemIdRef.current !== ask.id) {
              onChanged?.();
              return;
            }
            setEditing(false);
            onDeleted?.();
          }}
        />
      )}
    </div>
  );
}
