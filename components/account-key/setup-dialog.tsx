"use client";

/** The Setup dialog: creates the account key and shows the recovery code exactly once. */

import { mayCloseCodeDialog } from "./code-stage";
import { useCallback, useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { useAccountKey } from "@/components/account-key-provider";
import { PassphraseField, RecoveryCodeView, accountKeyErrorWords, policyAssessmentWords } from "./shared";

interface SetupDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function SetupDialog({ open, onOpenChange }: SetupDialogProps) {
  const { setup } = useAccountKey();
  const [passphrase, setPassphrase] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [recoveryCode, setRecoveryCode] = useState<string | null>(null);

  function change(next: boolean) {
    // The Dialog's own close attempts (Escape, the overlay, its close control)
    // never close the code stage; "I have saved it" below is the only way out.
    if (!next && !mayCloseCodeDialog(Boolean(recoveryCode), "dialog")) return;
    if (!next) {
      setPassphrase("");
      setConfirm("");
      setError(null);
      setRecoveryCode(null);
    }
    onOpenChange(next);
  }

  // The button's own way out of the code stage: drop everything the dialog
  // holds, then close through the same onOpenChange the Dialog got.
  function saveCode() {
    if (!mayCloseCodeDialog(Boolean(recoveryCode), "button")) return;
    setPassphrase("");
    setConfirm("");
    setError(null);
    setRecoveryCode(null);
    onOpenChange(false);
  }

  // Whoever closes the dialog, a closed dialog holds nothing: the recovery
  // code leaves the screen even when the close came from outside this file
  // (the tab locked, or a different account signed in).
  const clearDialog = useCallback(() => {
    setPassphrase("");
    setConfirm("");
    setError(null);
    setRecoveryCode(null);
  }, []);

  useEffect(() => {
    if (open) return;
    // The close arrived from the parent (the tab locked, or the account
    // changed): a closed dialog must not keep the recovery code.
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the clear must run when open lands false, whoever closed it
    clearDialog();
  }, [open, clearDialog]);

  async function handleSetup(event: React.FormEvent) {
    event.preventDefault();
    if (passphrase !== confirm) {
      setError("The passphrases do not match.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      // The policy import and its check sit inside the try: a failed blocklist
      // load shows the one sentence instead of an unhandled rejection.
      const { assessPassphrase } = await import("@/lib/passphrase-policy");
      const verdict = await assessPassphrase(passphrase);
      if (!verdict.ok) {
        setError(policyAssessmentWords(verdict));
        return;
      }
      const code = await setup(passphrase);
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
            <DialogTitle className="text-lg font-semibold">Your recovery code</DialogTitle>
            <DialogDescription className="text-sm text-muted-foreground">
              The recovery code is a second way in, not a second factor. We cannot show this code again. We cannot reset
              your passphrase.
            </DialogDescription>
            <RecoveryCodeView code={recoveryCode} />
            <div className="flex justify-end pt-2">
              <Button type="button" size="sm" onClick={saveCode}>
                I have saved it
              </Button>
            </div>
          </>
        ) : (
          <>
            <DialogTitle className="text-lg font-semibold">Set up your account key</DialogTitle>
            <DialogDescription className="text-sm text-muted-foreground">
              Your passphrase never leaves this browser. The server keeps only wrapped copies of the key that unlock it.
            </DialogDescription>
            <form onSubmit={handleSetup} noValidate className="grid gap-4">
              <PassphraseField
                id="account-key-new-passphrase"
                label="Passphrase"
                value={passphrase}
                onChange={(value) => {
                  setPassphrase(value);
                  setError(null);
                }}
                error={error}
                hint="Try 4 or 5 unrelated words."
                autoFocus
              />
              <PassphraseField
                id="account-key-confirm-passphrase"
                label="Confirm the passphrase"
                value={confirm}
                onChange={(value) => {
                  setConfirm(value);
                  setError(null);
                }}
              />
              <div className="flex justify-end gap-2 pt-2">
                <Button type="button" variant="outline" size="sm" onClick={() => change(false)}>
                  Cancel
                </Button>
                <Button type="submit" size="sm" disabled={busy}>
                  {busy && <Loader2 className="size-4 animate-spin" />}
                  Create the account key
                </Button>
              </div>
            </form>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
