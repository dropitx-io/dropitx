"use client";

/** The Unlock dialog, with the way into recovery when the passphrase is gone. */

import { useState } from "react";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { useAccountKey } from "@/components/account-key-provider";
import { PassphraseField, accountKeyErrorWords } from "./shared";

interface UnlockDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Opens the Recover dialog; this one closes first. */
  onRecover: () => void;
}

export function UnlockDialog({ open, onOpenChange, onRecover }: UnlockDialogProps) {
  const { unlock } = useAccountKey();
  const [passphrase, setPassphrase] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  function change(next: boolean) {
    if (!next) {
      setPassphrase("");
      setError(null);
    }
    onOpenChange(next);
  }

  async function handleUnlock(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await unlock(passphrase);
      change(false);
    } catch (err) {
      setError(accountKeyErrorWords(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={change}>
      <DialogContent className="w-[min(480px,calc(100vw-32px))] rounded-xl border-border bg-sheet text-card-foreground shadow-none">
        <DialogTitle className="text-lg font-semibold">Unlock your account key</DialogTitle>
        <DialogDescription className="text-sm text-muted-foreground">
          Type your passphrase to hold the keys in this tab again. The passphrase never leaves this browser.
        </DialogDescription>
        <form onSubmit={handleUnlock} noValidate className="grid gap-4">
          <PassphraseField
            id="account-key-unlock-passphrase"
            label="Passphrase"
            value={passphrase}
            onChange={(value) => {
              setPassphrase(value);
              setError(null);
            }}
            current
            error={error}
            autoFocus
          />
          <div className="flex items-center justify-between gap-2 pt-2">
            <Button
              type="button"
              variant="link"
              size="sm"
              className="px-0"
              onClick={() => {
                change(false);
                onRecover();
              }}
            >
              Recover with a code
            </Button>
            <div className="flex gap-2">
              <Button type="button" variant="outline" size="sm" onClick={() => change(false)}>
                Cancel
              </Button>
              <Button type="submit" size="sm" disabled={busy}>
                {busy && <Loader2 className="size-4 animate-spin" />}
                Unlock
              </Button>
            </div>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
