"use client";

/** The New recovery code dialog: rotates the code and shows it exactly once. */

import { useState } from "react";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { useAccountKey } from "@/components/account-key-provider";
import { RecoveryCodeView, accountKeyErrorWords } from "./shared";

interface NewRecoveryCodeDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function NewRecoveryCodeDialog({ open, onOpenChange }: NewRecoveryCodeDialogProps) {
  const { newRecoveryCode } = useAccountKey();
  const [recoveryCode, setRecoveryCode] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  function change(next: boolean) {
    if (!next && recoveryCode) return; // "I have saved it" is the only way out of the code stage
    if (!next) {
      setRecoveryCode(null);
      setError(null);
    }
    onOpenChange(next);
  }

  async function handleGenerate() {
    setBusy(true);
    setError(null);
    try {
      const code = await newRecoveryCode();
      setRecoveryCode(code);
    } catch (err) {
      setError(accountKeyErrorWords(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={change}>
      <DialogContent className="w-[min(480px,calc(100vw-32px))] rounded-xl border-border bg-sheet text-card-foreground shadow-none">
        {recoveryCode ? (
          <>
            <DialogTitle className="text-lg font-semibold">Your new recovery code</DialogTitle>
            <DialogDescription className="text-sm text-muted-foreground">
              The recovery code is a second way in, not a second factor. The old code stopped working. A copy of the
              record taken before this change, with the old code, still opens the items sealed before it. We cannot
              show this code again. We cannot reset your passphrase.
            </DialogDescription>
            <RecoveryCodeView code={recoveryCode} />
            <div className="flex justify-end pt-2">
              <Button type="button" size="sm" onClick={() => change(false)}>
                I have saved it
              </Button>
            </div>
          </>
        ) : (
          <>
            <DialogTitle className="text-lg font-semibold">New recovery code</DialogTitle>
            <DialogDescription className="text-sm text-muted-foreground">
              A new code replaces the old one at once: the old code stops working. A copy of the record taken before
              this change, with the old code, still opens the items sealed before it. The recovery code is a second way
              in, not a second factor.
            </DialogDescription>
            {error && (
              <p role="alert" className="text-xs text-destructive">
                {error}
              </p>
            )}
            <div className="flex justify-end gap-2 pt-2">
              <Button type="button" variant="outline" size="sm" onClick={() => change(false)}>
                Cancel
              </Button>
              <Button type="button" size="sm" onClick={handleGenerate} disabled={busy}>
                {busy && <Loader2 className="size-4 animate-spin" />}
                Generate a new code
              </Button>
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
