"use client";

/** The Recover dialog: the recovery code proves who you are and sets a new passphrase. */

import { useState } from "react";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { useAccountKey } from "@/components/account-key-provider";
import { PassphraseField, accountKeyErrorWords, policyAssessmentWords } from "./shared";
import { Field, INPUT } from "@/components/team/settings-row";

interface RecoverDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function RecoverDialog({ open, onOpenChange }: RecoverDialogProps) {
  const { recover } = useAccountKey();
  const [code, setCode] = useState("");
  const [passphrase, setPassphrase] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  function change(next: boolean) {
    if (!next) {
      setCode("");
      setPassphrase("");
      setConfirm("");
      setError(null);
    }
    onOpenChange(next);
  }

  async function handleRecover(event: React.FormEvent) {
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
      await recover(code, passphrase);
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
        <DialogTitle className="text-lg font-semibold">Recover with a code</DialogTitle>
        <DialogDescription className="text-sm text-muted-foreground">
          The recovery code is a second way in, not a second factor. It proves the account is yours and lets you set a
          new passphrase.
        </DialogDescription>
        <form onSubmit={handleRecover} noValidate className="grid gap-4">
          <Field label="Recovery code" htmlFor="account-key-recovery-code" error={error}>
            <input
              id="account-key-recovery-code"
              value={code}
              onChange={(event) => {
                setCode(event.target.value);
                setError(null);
              }}
              autoComplete="off"
              spellCheck={false}
              autoFocus
              className={`${INPUT} font-mono`}
              placeholder="XXXX-XXXX-XXXX-XXXX-XXXX-XXXX"
            />
          </Field>
          <PassphraseField
            id="account-key-recover-passphrase"
            label="New passphrase"
            value={passphrase}
            onChange={(value) => {
              setPassphrase(value);
              setError(null);
            }}
            hint="Try 4 or 5 unrelated words."
          />
          <PassphraseField
            id="account-key-recover-confirm"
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
              Recover
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
