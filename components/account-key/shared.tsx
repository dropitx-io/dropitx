"use client";

/** Pieces the account-key dialogs share: password inputs, the error words, the one-time recovery code view. */

import { useState } from "react";
import { Check, Copy } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { CryptoError } from "@/lib/crypto";
import { AccountKeyError } from "@/lib/account-key-session";
import { PASSPHRASE_MIN_CODE_POINTS, PASSPHRASE_UNCHECKED_HINT } from "@/lib/passphrase-policy";
import type { PassphraseAssessment } from "@/lib/passphrase-policy";
import { Field, INPUT } from "@/components/team/settings-row";

/** The words for a write whose answer was lost or unconfirmable: it may have landed. */
const MAY_HAVE_LANDED_WORDS =
  "Could not reach the server. A change that was being saved may or may not have gone through — check the Encryption section before trying again.";

/** The words for a failed passphrase policy check. */
export function policyAssessmentWords(policy?: PassphraseAssessment): string {
  const hint = policy?.hint ?? "Try 4 or 5 unrelated words.";
  switch (policy?.reason) {
    case "too_short":
      return `That passphrase is too short — use at least ${PASSPHRASE_MIN_CODE_POINTS} characters. ${hint}`;
    case "too_long":
      return `That passphrase is too long — use at most 128 characters. ${hint}`;
    case "lone_surrogate":
      return `That passphrase holds a character this browser cannot encode safely. ${hint}`;
    case "common":
      return `That passphrase is on the list of common passwords. ${hint}`;
    case "unchecked":
      // The list could not be loaded: the one sentence, alone.
      return policy?.hint ?? PASSPHRASE_UNCHECKED_HINT;
    default:
      return `That passphrase does not meet the policy. ${hint}`;
  }
}

/** The words for a failure, exactly by its cause. Nothing else ever reaches the screen. */
export function accountKeyErrorWords(error: unknown): string {
  if (error instanceof CryptoError) {
    switch (error.code) {
      case "WRONG_PASSPHRASE":
        return "Wrong passphrase.";
      case "WRONG_RECOVERY_CODE":
        return "That recovery code does not match.";
      case "CORRUPT":
      case "BAD_FORMAT":
        return "Your account key record is damaged. Nothing was changed.";
      default:
        return "Could not reach the server. Nothing was changed.";
    }
  }
  if (error instanceof AccountKeyError) {
    switch (error.code) {
      case "CONFLICT":
        return "Your account key changed on another device. We loaded the new record; try again.";
      case "SERVER_REJECTED":
        return error.mayHaveLanded
          ? MAY_HAVE_LANDED_WORDS
          : "The server refused the record. Nothing was changed.";
      case "RATE_LIMITED":
        return "Too many attempts. Wait a minute and try again.";
      case "POLICY":
        return policyAssessmentWords(error.policy);
      case "INVALID_STATE":
        return error.userChanged
          ? "The signed-in account changed during the operation, so this page keeps nothing from the other account. If the step had already been saved, it was saved for that account — sign back in as that account to continue."
          : "The key locked during the operation. Nothing was changed.";
      case "EXISTS":
        return "An account key already exists. Unlock it instead.";
      case "NETWORK":
        return error.mayHaveLanded
          ? MAY_HAVE_LANDED_WORDS
          : "Could not reach the server. Nothing was changed.";
      default:
        return "Could not reach the server. Nothing was changed.";
    }
  }
  return "Could not reach the server. Nothing was changed.";
}

interface PassphraseFieldProps {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  /** autoComplete="current-password" instead of "new-password". */
  current?: boolean;
  error?: string | null;
  hint?: string;
  autoFocus?: boolean;
}

/** A passphrase input: password-typed, never spell-checked, never prefilled. */
export function PassphraseField({ id, label, value, onChange, current, error, hint, autoFocus }: PassphraseFieldProps) {
  return (
    <Field label={label} htmlFor={id} error={error} hint={hint}>
      <input
        id={id}
        type="password"
        value={value}
        onChange={(event) => onChange(event.target.value)}
        autoComplete={current ? "current-password" : "new-password"}
        spellCheck={false}
        autoFocus={autoFocus}
        aria-invalid={error ? true : undefined}
        className={INPUT}
      />
    </Field>
  );
}

/** The one-time recovery code, monospace in its six groups of four. */
export function RecoveryCodeView({ code }: { code: string }) {
  return (
    <div className="flex items-center justify-between gap-2 rounded-md border border-border bg-raised px-3 py-2">
      <code className="select-all font-mono text-[15px] tracking-wider text-card-foreground">{code}</code>
      <CopyButton value={code} />
    </div>
  );
}

function CopyButton({ value }: { value: string }) {
  const [copied, setCopied] = useState(false);
  function copy() {
    navigator.clipboard.writeText(value).then(
      () => {
        setCopied(true);
        toast.success("Copied");
        setTimeout(() => setCopied(false), 1500);
      },
      () => toast.error("Could not copy"),
    );
  }
  const Icon = copied ? Check : Copy;
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-xs"
      onClick={copy}
      aria-label="Copy the recovery code"
      className="text-muted-foreground"
    >
      <Icon className="size-4" strokeWidth={1.5} />
    </Button>
  );
}
