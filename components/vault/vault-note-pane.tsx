"use client";

import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { cn } from "@/lib/utils";
import type { NoteTextView } from "@/lib/vault/read";
import { Bar } from "@/components/app-shell/shell-skeleton";
import { NoteReader } from "@/components/vault/note-reader";

/**
 * The note column below its 40px head: Back (a link to the vault, below
 * 1024 only), the path as folders › file in mono 13px, then the note in
 * Read — or the not-found box, or flat bars while it opens.
 */
export function VaultNotePane({
  vaultId,
  note,
  noteMissing,
}: {
  vaultId: string;
  note: NoteTextView | null;
  noteMissing: boolean;
}) {
  const parts = note !== null && note.path !== null ? note.path.split("/") : [];
  const folders = parts.slice(0, -1).join(" › ");
  const file = parts.length > 0 ? parts[parts.length - 1] : (note?.title ?? "");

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
          <span className="min-w-0 truncate font-mono text-[13px]">
            {folders !== "" && <span className="text-muted-foreground max-md:hidden">{folders} › </span>}
            <span className="text-foreground">{file}</span>
          </span>
        )}
      </header>
      {note !== null ? (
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
