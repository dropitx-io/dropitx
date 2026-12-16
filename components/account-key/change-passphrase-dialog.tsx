"use client";

/** The Change passphrase dialog: proves the current one, rewraps the same master key. */

import { useState } from "react";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { useAccountKey } from "@/components/account-key-provider";
import { PassphraseField, accountKeyErrorWords, policyAssessmentWords } from "./shared";

interface ChangePassphraseDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function ChangePassphraseDialog({ open, onOpenChange }: ChangePassphraseDialogProps) {
  const { changePassphrase } = useAccountKey();
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  function change(nextOpen: boolean) {
    if (!nextOpen) {
      setCurrent("");
      setNext("");
      setConfirm("");
      setError(null);
    }
    onOpenChange(nextOpen);
  }

  async function handleChange(event: React.FormEvent) {
    event.preventDefault();
    if (next !== confirm) {
      setError("The new passphrases do not match.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      // The policy import and its check sit inside the try: a failed blocklist
      // load shows the one sentence instead of an unhandled rejection.
      const { assessPassphrase } = await import("@/lib/passphrase-policy");
      const verdict = await assessPassphrase(next);
      if (!verdict.ok) {
        setError(policyAssessmentWords(verdict));
        return;
      }
      await changePassphrase(current, next);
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
        <DialogTitle className="text-lg font-semibold">Change your passphrase</DialogTitle>
        <DialogDescription className="text-sm text-muted-foreground">
          A passphrase change protects copies of your account record made from now on. A copy taken before, with the old
          passphrase, still opens your items.
        </DialogDescription>
        <form onSubmit={handleChange} noValidate className="grid gap-4">
          <PassphraseField
            id="account-key-current-passphrase"
            label="Current passphrase"
            value={current}
            onChange={(value) => {
              setCurrent(value);
              setError(null);
            }}
            current
            autoFocus
          />
          <PassphraseField
            id="account-key-next-passphrase"
            label="New passphrase"
            value={next}
            onChange={(value) => {
              setNext(value);
              setError(null);
            }}
            error={error}
            hint="Try 4 or 5 unrelated words."
          />
          <PassphraseField
            id="account-key-next-confirm"
            label="Confirm the new passphrase"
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
              Change passphrase
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
