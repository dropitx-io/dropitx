"use client";

import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Field, INPUT } from "@/components/team/settings-row";
import type { VaultClient } from "@/lib/vault/client";

const NAME_LIMIT = 100;

function codePoints(value: string): number {
  return [...value].length;
}

/**
 * The three vault dialogs: "Create a vault", "Rename this vault" and the
 * plan's limit. Create and rename call the engine; an ok closes, reloads
 * and re-requests the whole sync; `invalid-name` shows a red line under the
 * field; `network` toasts; `locked` and `account-changed` just close (the
 * gate changes by itself).
 */
export function VaultDialogs({
  client,
  createOpen,
  onCloseCreate,
  renameVault,
  onCloseRename,
  limitOpen,
  onCloseLimit,
  vaultCount,
  onDone,
  onLimitReached,
}: {
  client: VaultClient;
  createOpen: boolean;
  onCloseCreate(): void;
  renameVault: StoredVaultName | null;
  onCloseRename(): void;
  limitOpen: boolean;
  onCloseLimit(): void;
  vaultCount: number;
  onDone(createdVaultId: string | null): void;
  onLimitReached(): void;
}) {
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [resetFor, setResetFor] = useState<{ create: boolean; renameId: string | null }>({ create: false, renameId: null });

  // Each time a dialog opens, its field starts from the vault's name, or empty (state adjusted when the props change).
  if (resetFor.create !== createOpen) {
    setResetFor((previous) => ({ ...previous, create: createOpen }));
    if (createOpen) {
      setName("");
      setError(null);
    }
  }
  const renameId = renameVault?.id ?? null;
  if (resetFor.renameId !== renameId) {
    setResetFor((previous) => ({ ...previous, renameId }));
    if (renameVault !== null) {
      setName(renameVault.name ?? "");
      setError(null);
    }
  }

  async function submit(kind: "create" | "rename"): Promise<void> {
    const trimmed = name.trim();
    if (trimmed !== "" && codePoints(trimmed) > NAME_LIMIT) {
      setError("A name is 1 to 100 characters.");
      return;
    }
    setBusy(true);
    try {
      const result =
        kind === "create"
          ? await client.engine.createVault(trimmed === "" ? null : trimmed)
          : renameVault !== null
            ? await client.engine.renameVault(renameVault.id, trimmed === "" ? null : trimmed)
            : null;
      if (result === null) return;
      setError(null);
      if (result.ok) {
        if (kind === "create") onCloseCreate();
        else onCloseRename();
        onDone(kind === "create" ? result.value.id : null);
      } else if (result.code === "invalid-name") {
        setError("A name is 1 to 100 characters.");
      } else if (result.code === "vault-full" && kind === "create") {
        onCloseCreate();
        onLimitReached();
      } else if (result.code === "network") {
        toast("You are offline. Nothing was changed.");
      } else if (result.code === "locked" || result.code === "account-changed") {
        if (kind === "create") onCloseCreate();
        else onCloseRename();
      } else {
        setError("This name could not be saved. Try another one.");
      }
    } finally {
      setBusy(false);
    }
  }

  const renameOpen = renameVault !== null;
  return (
    <>
      <Dialog open={createOpen} onOpenChange={(open) => (open ? undefined : onCloseCreate())}>
        <DialogContent className="max-w-sm">
          <DialogTitle>Create a vault</DialogTitle>
          <DialogDescription>A vault holds your notes. The name is optional.</DialogDescription>
          <form
            className="grid gap-3"
            onSubmit={(event) => {
              event.preventDefault();
              void submit("create");
            }}
          >
            <Field label="Name" htmlFor="vault-create-name" error={error} hint="Up to 100 characters.">
              <input
                id="vault-create-name"
                className={INPUT}
                value={name}
                maxLength={NAME_LIMIT + 20}
                onChange={(event) => setName(event.target.value)}
                autoFocus
                // The name is decrypted text: keep it out of the browser's saved form entries.
                autoComplete="off"
                spellCheck={false}
              />
            </Field>
            <Button type="submit" disabled={busy}>
              Create the vault
            </Button>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog open={renameOpen} onOpenChange={(open) => (open || renameVault === null ? undefined : onCloseRename())}>
        <DialogContent className="max-w-sm">
          <DialogTitle>Rename this vault</DialogTitle>
          <DialogDescription>The name is locked like a note and shows on every device.</DialogDescription>
          <form
            className="grid gap-3"
            onSubmit={(event) => {
              event.preventDefault();
              void submit("rename");
            }}
          >
            <Field label="Name" htmlFor="vault-rename-name" error={error} hint="Up to 100 characters.">
              <input
                id="vault-rename-name"
                className={INPUT}
                value={name}
                maxLength={NAME_LIMIT + 20}
                onChange={(event) => setName(event.target.value)}
                autoFocus
                // The name is decrypted text: keep it out of the browser's saved form entries.
                autoComplete="off"
                spellCheck={false}
              />
            </Field>
            <Button type="submit" disabled={busy}>
              Save
            </Button>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog open={limitOpen} onOpenChange={(open) => (open ? undefined : onCloseLimit())}>
        <DialogContent className="max-w-sm">
          <DialogTitle>You have all the vaults of your plan</DialogTitle>
          <DialogDescription>
            Your plan allows {vaultCount} {vaultCount === 1 ? "vault" : "vaults"} and you have {vaultCount}. You can still open a vault or
            change its name.
          </DialogDescription>
          <Button onClick={onCloseLimit}>Close</Button>
        </DialogContent>
      </Dialog>
    </>
  );
}

/** The vault a rename dialog edits: the id and the current name. */
export interface StoredVaultName {
  id: string;
  name: string | null;
}
