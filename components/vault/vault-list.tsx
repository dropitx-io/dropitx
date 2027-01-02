"use client";

import Link from "next/link";
import { Library } from "lucide-react";
import { formatRelativeTime } from "@/lib/format-relative-time";
import type { VaultView } from "@/lib/vault/read";
import { vaultDisplayName } from "@/components/vault/vault-switcher";

function timeAgo(fromMs: number): string {
  return formatRelativeTime(fromMs, Date.now());
}

/** The vault list: one row per vault, "New vault" stays with the page above the rows. */
export function VaultList({
  vaults,
  onRename,
  onNavigate,
}: {
  vaults: VaultView[];
  onRename(vault: VaultView): void;
  /** A move inside the vault: a URL write and a state change, never a router navigation (NEX-170). */
  onNavigate?(href: string, opts?: { replace?: boolean }): void;
}) {
  return (
    <div className="grid gap-3">
      {vaults.map((vault) => (
        <div
          key={vault.id}
          className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-lg border border-border bg-surface px-4 py-3 max-sm:grid max-sm:grid-cols-[auto_minmax(0,1fr)]"
        >
          <Library className="size-4 shrink-0 text-muted-foreground" strokeWidth={1.5} aria-hidden />
          <div className="min-w-0 flex-1">
            <p className="truncate text-[15px] font-medium text-foreground">{vaultDisplayName(vault)}</p>
            <p className="mt-0.5 text-[13px] text-muted-foreground">
              {vault.items} {vault.items === 1 ? "note" : "notes"} · changed {timeAgo(vault.updatedAt)}
            </p>
            {vault.goneOnServer && <p className="mt-0.5 text-[13px] text-muted-foreground">Not on the server any more.</p>}
          </div>
          <div className="flex shrink-0 items-center gap-1.5 max-sm:col-span-2">
            <button
              type="button"
              onClick={() => onRename(vault)}
              className="inline-flex h-8 items-center rounded-md px-3 text-sm font-medium text-foreground transition-colors hover:bg-active"
            >
              Rename
            </button>
            <Link
              href={`/vault/${vault.id}`}
              prefetch={false}
              className="inline-flex h-8 items-center rounded-md border border-input bg-surface-warm px-3 text-sm font-medium text-foreground transition-colors hover:bg-active"
              onClick={(event) => {
                if (onNavigate === undefined) return;
                event.preventDefault();
                onNavigate(`/vault/${vault.id}`);
              }}
            >
              Open
            </Link>
          </div>
        </div>
      ))}
    </div>
  );
}
