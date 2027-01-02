"use client";

import { useCallback, useRef, useState } from "react";
import Link from "next/link";
import { Check, ChevronsUpDown, Library } from "lucide-react";
import { useDismiss } from "@/components/app-shell/use-dismiss";
import type { VaultView } from "@/lib/vault/read";

const itemClass =
  "flex h-8 w-full items-center gap-2.5 rounded-md px-2 text-left text-sm text-card-foreground transition-colors duration-150 hover:bg-raised max-md:h-11";

export function vaultDisplayName(vault: VaultView | null | undefined): string {
  if (vault === undefined || vault === null) return "Vaults";
  if (vault.nameUnreadable) return "A vault whose name could not be opened";
  return vault.name ?? "Untitled vault";
}

/**
 * The vault button and its menu, with the look and the behaviour of the
 * account menu: every vault with a check on the current one, then "All
 * vaults", "New vault", "Rename this vault".
 */
export function VaultSwitcher({
  vaults,
  currentVaultId,
  onSelect,
  onAllVaults,
  onNew,
  onRename,
}: {
  vaults: VaultView[];
  currentVaultId: string | null;
  onSelect(vaultId: string): void;
  /** The All-vaults move: a URL write and a state change, never a router navigation (NEX-170). */
  onAllVaults?(): void;
  onNew(): void;
  onRename(vault: VaultView): void;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setOpen(false), []);
  useDismiss(open, rootRef, close);
  const current = vaults.find((vault) => vault.id === currentVaultId) ?? null;

  return (
    <div className="relative min-w-0 flex-1" ref={rootRef}>
      {open && (
        <div role="menu" className="absolute inset-x-0 top-full z-30 mt-1 rounded-lg border border-border bg-popover p-1">
          {vaults.map((vault) => (
            <button
              key={vault.id}
              type="button"
              role="menuitem"
              className={itemClass}
              onClick={() => {
                close();
                onSelect(vault.id);
              }}
            >
              <Library className="size-4 shrink-0 text-muted-foreground" strokeWidth={1.5} aria-hidden />
              <span className="min-w-0 flex-1 truncate">{vaultDisplayName(vault)}</span>
              {vault.id === currentVaultId && <Check className="size-4 shrink-0 text-muted-foreground" strokeWidth={1.5} aria-hidden />}
            </button>
          ))}
          <Link
            href="/vault/all"
            prefetch={false}
            role="menuitem"
            className={itemClass}
            onClick={(event) => {
              close();
              if (onAllVaults === undefined) return;
              event.preventDefault();
              onAllVaults();
            }}
          >
            All vaults
          </Link>
          <button
            type="button"
            role="menuitem"
            className={itemClass}
            onClick={() => {
              close();
              onNew();
            }}
          >
            New vault
          </button>
          <button
            type="button"
            role="menuitem"
            className={itemClass}
            disabled={current === null}
            onClick={() => {
              close();
              if (current !== null) onRename(current);
            }}
          >
            Rename this vault
          </button>
        </div>
      )}
      <button
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className="flex h-8 w-full min-w-0 items-center gap-2 rounded-lg px-2 text-left text-sm transition-colors duration-150 hover:bg-active aria-expanded:bg-active max-md:h-10"
      >
        <Library className="size-4 shrink-0 text-muted-foreground" strokeWidth={1.5} aria-hidden />
        <span className="min-w-0 flex-1 truncate font-medium text-foreground">{vaultDisplayName(current)}</span>
        <ChevronsUpDown className="size-4 shrink-0 text-muted-foreground" strokeWidth={1.5} aria-hidden />
      </button>
    </div>
  );
}
