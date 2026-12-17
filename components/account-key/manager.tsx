"use client";

/**
 * The Encryption section of the profile page: the account key's status and the
 * actions that fit it. Change passphrase and a new recovery code are offered only
 * while the tab holds the keys (unlocked).
 */

import { useLayoutEffect, useRef, useState } from "react";
import { CircleAlert, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useAccountKey } from "@/components/account-key-provider";
import { useAuth } from "@/components/auth-provider";
import { refresh } from "@/lib/account-key-session";
import { SetupDialog } from "./setup-dialog";
import { UnlockDialog } from "./unlock-dialog";
import { RecoverDialog } from "./recover-dialog";
import { ChangePassphraseDialog } from "./change-passphrase-dialog";
import { NewRecoveryCodeDialog } from "./new-recovery-code-dialog";

type DialogName = "setup" | "unlock" | "recover" | "change" | "new-code";

const STATUS_WORDS: Record<string, string> = {
  unknown: "Checking…",
  none: "Not set up",
  locked: "Locked",
  unlocked: "Unlocked",
};

export function AccountKeyManager() {
  const { status, lock } = useAccountKey();
  const { user } = useAuth();
  const uid = user?.uid ?? null;
  const [dialog, setDialog] = useState<DialogName | null>(null);
  const [retrying, setRetrying] = useState(false);
  const close = () => setDialog(null);

  // Every change of the signed-in account closes every dialog from outside, a
  // sign-out included: nothing of one account's recovery code or typed
  // passphrase stays on screen under the next account. The layout effect
  // closes before the browser paints, and each dialog is keyed on its own
  // name and the uid, so React drops the dialog's own state in the same
  // commit as the change. No two dialogs share a key: React mounts a second
  // copy of a sibling whose key another sibling has, and leaves the first in
  // place (measured 17 Dec on React 19.2.4: the row's change of state doubled
  // the open dialog). The tab's own lock closes the code dialogs inside the
  // dialogs, which hold a flow in flight open until its answer is on screen;
  // Unlock stays open while locked (it is the way back in). The editor shell
  // keeps its own, different rule for its own state.
  const lastUid = useRef(uid);
  useLayoutEffect(() => {
    if (lastUid.current === uid) return;
    lastUid.current = uid;
    setDialog(null);
  }, [uid]);

  async function retry() {
    setRetrying(true);
    try {
      await refresh();
    } catch {
      // the status stays "unknown"; the row stays as it is
    } finally {
      setRetrying(false);
    }
  }

  const actions: React.ReactNode[] = [];
  if (status === "none") {
    actions.push(
      <Button key="setup" type="button" size="sm" onClick={() => setDialog("setup")}>
        Set up encryption
      </Button>,
    );
  } else if (status === "locked") {
    actions.push(
      <Button key="unlock" type="button" size="sm" onClick={() => setDialog("unlock")}>
        Unlock
      </Button>,
    );
  } else if (status === "unlocked") {
    actions.push(
      <Button key="lock" type="button" variant="outline" size="sm" onClick={() => lock()}>
        Lock
      </Button>,
      <Button key="change" type="button" variant="outline" size="sm" onClick={() => setDialog("change")}>
        Change passphrase
      </Button>,
      <Button key="new-code" type="button" variant="outline" size="sm" onClick={() => setDialog("new-code")}>
        New recovery code
      </Button>,
    );
  } else {
    actions.push(
      <Button key="retry" type="button" variant="outline" size="sm" onClick={retry} disabled={retrying}>
        {retrying ? <Loader2 className="size-4 animate-spin" /> : null}
        Retry
      </Button>,
    );
  }

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="grid gap-0.5">
          <span className="text-sm font-medium text-card-foreground">{STATUS_WORDS[status] ?? STATUS_WORDS.unknown}</span>
          <span className="text-xs text-muted-foreground">
            The keys live in this browser tab and lock after 15 minutes away. The server keeps only wrapped copies.
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-2">{actions}</div>
      </div>

      {status === "unknown" && (
        <div className="flex items-center gap-2.5 rounded-lg border border-border px-3.5 py-3 text-sm">
          <CircleAlert className="size-4 shrink-0 text-muted-foreground" strokeWidth={1.5} />
          <span className="flex-1 text-muted-foreground">
            The account key state could not be loaded. Nothing was changed.
          </span>
        </div>
      )}

      <SetupDialog key={`setup:${uid ?? "signed-out"}`} open={dialog === "setup"} onOpenChange={(next) => (next ? setDialog("setup") : close())} />
      <UnlockDialog
        key={`unlock:${uid ?? "signed-out"}`}
        open={dialog === "unlock"}
        onOpenChange={(next) => (next ? setDialog("unlock") : close())}
        onRecover={() => setDialog("recover")}
      />
      <RecoverDialog key={`recover:${uid ?? "signed-out"}`} open={dialog === "recover"} onOpenChange={(next) => (next ? setDialog("recover") : close())} />
      <ChangePassphraseDialog
        key={`change:${uid ?? "signed-out"}`}
        open={dialog === "change"}
        onOpenChange={(next) => (next ? setDialog("change") : close())}
      />
      <NewRecoveryCodeDialog
        key={`new-code:${uid ?? "signed-out"}`}
        open={dialog === "new-code"}
        onOpenChange={(next) => (next ? setDialog("new-code") : close())}
      />
    </>
  );
}
