"use client";

import { Library } from "lucide-react";
import type { VaultView } from "@/lib/vault/read";
import { VaultList } from "@/components/vault/vault-list";

/**
 * The vault list. On `/vault/all` the sheet pads it; at an address of no vault it
 * stands in the column sheet, which pads only what carries `data-vault-box`.
 */
export function VaultListView({
  vaults,
  onCreate,
  onRename,
  onNavigate,
}: {
  vaults: VaultView[];
  onCreate(): void;
  onRename(vault: VaultView): void;
  /** A move inside the vault: a URL write and a state change, never a router navigation (NEX-170). */
  onNavigate?(href: string, opts?: { replace?: boolean }): void;
}) {
  return (
    <div data-vault-box className="min-h-0 flex-1 overflow-y-auto pb-5">
      <h1 className="text-2xl font-semibold tracking-[-0.01em] text-card-foreground max-sm:text-[22px]">Vaults</h1>
      <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-2">
        <p className="text-sm text-muted-foreground">
          Each vault is a separate box of notes. You have {vaults.length} {vaults.length === 1 ? "vault" : "vaults"}.
        </p>
        <button
          type="button"
          onClick={onCreate}
          className="ml-auto inline-flex h-9 shrink-0 items-center gap-1.5 rounded-md bg-primary px-3.5 text-sm font-medium text-primary-foreground"
        >
          <Library className="size-4" strokeWidth={1.5} aria-hidden />
          New vault
        </button>
      </div>
      <div className="mt-5">
        <VaultList vaults={vaults} onRename={onRename} onNavigate={onNavigate} />
      </div>
    </div>
  );
}
