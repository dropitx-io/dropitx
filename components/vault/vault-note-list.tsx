"use client";

import Link from "next/link";
import { cn } from "@/lib/utils";
import { formatRelativeTime } from "@/lib/format-relative-time";
import type { NoteView } from "@/lib/vault/read";
import { MarkIcon } from "@/components/vault/note-marks";
import type { MarkInput } from "@/lib/vault/ui-marks";

function timeAgo(fromMs: number): string {
  return formatRelativeTime(fromMs, Date.now());
}

/**
 * The rows of the selected folder, or of "All notes". A row links to the
 * note, carries the selected pill of the file list, and shows the mark
 * icon, the name, the time and the path. The notes without a path (they
 * come last from `notes()`) show "Could not be opened" and the first 8
 * characters of the id.
 */
export function VaultNoteList({
  vaultId,
  notes,
  openItemId,
  onNavigate,
}: {
  vaultId: string;
  notes: NoteView[];
  openItemId: string | null;
  /** A move inside the vault: a URL write and a state change, never a router navigation (NEX-170). */
  onNavigate?(href: string, opts?: { replace?: boolean }): void;
}) {
  return (
    <div className="grid grid-cols-1 gap-1 p-2">
      {notes.map((view) => {
        const active = view.id === openItemId;
        const input: MarkInput = {
          marks: view.marks,
          problems: view.problems,
          unreadable: view.unreadable,
          conflictCopy: view.conflictCopy,
          pending: view.pending,
          neverPush: view.neverPush,
        };
        const pathless = view.path === null;
        return (
          <Link
            key={view.id}
            href={`/vault/${vaultId}/${view.id}`}
            prefetch={false}
            aria-current={active ? "true" : undefined}
            onClick={(event) => {
              if (onNavigate === undefined) return;
              event.preventDefault();
              onNavigate(`/vault/${vaultId}/${view.id}`);
            }}
            className={cn(
              "flex min-h-10 w-full items-start gap-2.5 rounded-md p-2.5 text-left transition-colors max-md:min-h-11",
              active ? "bg-background" : "hover:bg-active",
            )}
          >
            <MarkIcon input={input} className="mt-0.5" />
            <span className="min-w-0 flex-1">
              <span className="flex items-baseline gap-2">
                <span className={cn("truncate text-[14px]", active ? "font-medium text-foreground" : "text-foreground/80")}>
                  {pathless ? "Could not be opened" : view.title}
                </span>
                <span className="ml-auto shrink-0 text-xs tabular-nums text-muted-foreground">{timeAgo(view.updatedAt)}</span>
              </span>
              <span className="mt-0.5 block truncate font-mono text-[11px] text-muted-foreground">
                {pathless ? view.id.slice(0, 8) : view.path}
              </span>
            </span>
          </Link>
        );
      })}
    </div>
  );
}
