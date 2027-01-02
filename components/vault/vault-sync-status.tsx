"use client";

import Link from "next/link";
import { ArrowUpCircle, HardDrive, Loader2, PauseCircle, TriangleAlert } from "lucide-react";
import type { SyncState } from "@/lib/vault/sync-runner";

const timeFormat = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });

/**
 * The one sync row. Quiet when all is in sync (idle, synced and stopped show
 * nothing). A screen reader says the change without moving the focus.
 */
export function VaultSyncStatus({
  state,
  waiting,
  onTryNow,
  offline,
}: {
  state: SyncState;
  waiting: number;
  onTryNow(): void;
  /** The sync is offline (NEX-170): the dashboard link stays shut, it cannot load a document now. */
  offline?: boolean;
}) {
  if (state.kind === "syncing") {
    return (
      <div role="status" className="flex items-center gap-2 px-2 py-1 text-[13px] text-muted-foreground">
        <Loader2 className="size-3.5 shrink-0 animate-spin motion-reduce:animate-none" strokeWidth={1.5} aria-hidden />
        Syncing…
      </div>
    );
  }
  if (state.kind === "offline") {
    return (
      <div role="status" className="flex items-center gap-2 px-2 py-1 text-[13px] text-muted-foreground">
        <ArrowUpCircle className="size-3.5 shrink-0" strokeWidth={1.5} aria-hidden />
        {waiting > 0 ? `Offline. ${waiting} changes wait in this vault.` : "Offline."}
      </div>
    );
  }
  if (state.kind === "paused") {
    return (
      <div role="status" className="flex flex-wrap items-center gap-x-2 gap-y-1 px-2 py-1 text-[13px] text-muted-foreground">
        <PauseCircle className="size-3.5 shrink-0" strokeWidth={1.5} aria-hidden />
        <span className="min-w-0 flex-1">Sync is paused until {timeFormat.format(new Date(state.until))}. The server asked us to wait.</span>
        <button
          type="button"
          onClick={onTryNow}
          className="inline-flex h-7 shrink-0 items-center rounded-md border border-input px-2.5 text-xs font-medium text-foreground hover:bg-active"
        >
          Try now
        </button>
      </div>
    );
  }
  if (state.kind === "storage-full") {
    return (
      <div role="status" className="flex flex-wrap items-center gap-x-2 gap-y-1 px-2 py-1 text-[13px] text-muted-foreground">
        <HardDrive className="size-3.5 shrink-0" strokeWidth={1.5} aria-hidden />
        <span className="min-w-0 flex-1">Storage is full. New changes stay on this device.</span>
        {offline ? (
          <span className="min-w-0 shrink-0 text-xs">You are offline. Open it when you are back online.</span>
        ) : (
          <Link
            href="/dashboard"
            className="inline-flex h-7 shrink-0 items-center rounded-md border border-input px-2.5 text-xs font-medium text-foreground hover:bg-active"
          >
            Review storage
          </Link>
        )}
      </div>
    );
  }
  if (state.kind === "error") {
    return (
      <div role="status" className="flex flex-wrap items-center gap-x-2 gap-y-1 px-2 py-1 text-[13px] text-muted-foreground">
        <TriangleAlert className="size-3.5 shrink-0 text-warning" strokeWidth={1.5} aria-hidden />
        <span className="min-w-0 flex-1">Sync did not finish. DropItX tries again by itself.</span>
        <button
          type="button"
          onClick={onTryNow}
          className="inline-flex h-7 shrink-0 items-center rounded-md border border-input px-2.5 text-xs font-medium text-foreground hover:bg-active"
        >
          Try now
        </button>
      </div>
    );
  }
  return null;
}
