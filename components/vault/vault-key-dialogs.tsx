"use client";

/**
 * The account key dialogs of the vault screen. They are mounted beside the
 * screen in every state: creating or recovering a key turns the screen ready
 * while the dialog still holds the recovery code, which is shown only once.
 */

import { SetupDialog } from "@/components/account-key/setup-dialog";
import { UnlockDialog } from "@/components/account-key/unlock-dialog";
import { RecoverDialog } from "@/components/account-key/recover-dialog";

export type VaultKeyDialog = "setup" | "unlock" | "recover" | null;

export function VaultKeyDialogs({
  dialog,
  onChange,
  uid,
}: {
  dialog: VaultKeyDialog;
  onChange: (dialog: VaultKeyDialog) => void;
  uid: string | null;
}) {
  return (
    <>
      <SetupDialog open={dialog === "setup"} onOpenChange={(next) => onChange(next ? "setup" : null)} />
      <UnlockDialog
        open={dialog === "unlock"}
        onOpenChange={(next) => onChange(next ? "unlock" : null)}
        onRecover={() => onChange("recover")}
      />
      <RecoverDialog
        key={`recover:${uid ?? "signed-out"}`}
        open={dialog === "recover"}
        onOpenChange={(next) => onChange(next ? "recover" : null)}
      />
    </>
  );
}
