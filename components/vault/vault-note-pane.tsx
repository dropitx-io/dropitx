"use client";

import { useState } from "react";
import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { cn } from "@/lib/utils";
import { markName, noteMark } from "@/lib/vault/ui-marks";
import type { MarkInput } from "@/lib/vault/ui-marks";
import type { NoteTextView } from "@/lib/vault/read";
import type { VaultClient } from "@/lib/vault/client";
import { Bar } from "@/components/app-shell/shell-skeleton";
import { Button } from "@/components/ui/button";
import { NoteReader } from "@/components/vault/note-reader";
import { VaultNoteEditor } from "@/components/vault/vault-note-editor";

/**
 * The note column below its 40px head: Back (a link to the vault, below
 * 1024 only), the path as folders › file in mono 13px with the mark's name
 * after it when the note has one (round 1, F5), Edit at the right — then
 * the editor, the note in Read, the not-found box, or flat bars while it
 * opens.
 */
export function VaultNotePane({
  vaultId,
  note,
  noteMissing,
  client,
  onRegisterLeaveGate,
}: {
  vaultId: string;
  note: NoteTextView | null;
  noteMissing: boolean;
  client?: VaultClient | null;
  onRegisterLeaveGate?(gate: ((href: string | null) => Promise<boolean>) | null): void;
}) {
  const [editing, setEditing] = useState(false);
  const [movedTo, setMovedTo] = useState<string | null>(null);
  const [previousId, setPreviousId] = useState<string | null>(note?.id ?? null);
  // The copy of a conflict move keeps the editor on it (R3); a note that is
  // gone on this device for the moment — loading, or deleted elsewhere —
  // never closes a dirty editor (R5, fixes 1 and 3). Another note does.
  if ((note?.id ?? null) !== previousId) {
    setPreviousId(note?.id ?? null);
    if (note === null) {
      // a load in flight: keep the editor as it is
    } else if (note.id === movedTo) {
      setMovedTo(null);
    } else {
      setEditing(false);
      setMovedTo(null);
    }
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
  const canEdit = note !== null && !note.unreadable && client != null;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="flex h-10 shrink-0 items-center gap-2 border-b border-rule px-4">
        <Link
          href={`/vault/${vaultId}`}
          className="inline-flex h-8 items-center gap-1 rounded-md px-2 text-sm text-muted-foreground transition-colors hover:bg-active hover:text-foreground lg:hidden"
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
      </header>
      {editing && client != null ? (
        <VaultNoteEditor
          vaultId={vaultId}
          note={note}
          client={client}
          onMoved={setMovedTo}
          onDone={() => setEditing(false)}
          onRegisterLeaveGate={onRegisterLeaveGate}
        />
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
    </div>
  );
}
