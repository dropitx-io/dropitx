"use client";

/**
 * Mounts the account key session where signed-in pages are framed (the dashboard
 * layout and the editor page): configures the session once with authFetch, refreshes
 * the key state when a signed-in user opens the page, and installs the auto-lock
 * (15 minutes without keydown/pointerdown/touch, and at once on pagehide — the
 * back-forward cache included).
 */

import { createContext, useContext, useEffect, useMemo, useSyncExternalStore } from "react";
import { authFetch } from "@/lib/api-client";
import {
  changePassphrase,
  configureAccountKeySession,
  getAccountKeySnapshot,
  installAutoLock,
  lock,
  newRecoveryCode,
  notifyAccountKeyActivity,
  notifyAccountKeyPageHidden,
  recover,
  refresh,
  setup,
  subscribe,
  unlock,
  type AccountKeySnapshot,
} from "@/lib/account-key-session";

let configured = false;
function ensureConfigured() {
  if (!configured) {
    configureAccountKeySession({ fetch: authFetch });
    configured = true;
  }
}

interface AccountKeyApi {
  status: AccountKeySnapshot["status"];
  setup: typeof setup;
  unlock: typeof unlock;
  recover: typeof recover;
  changePassphrase: typeof changePassphrase;
  newRecoveryCode: typeof newRecoveryCode;
  lock: typeof lock;
}

const AccountKeyContext = createContext<AccountKeyApi | null>(null);

export function AccountKeyProvider({ children }: { children: React.ReactNode }) {
  ensureConfigured();
  const snapshot = useSyncExternalStore(subscribe, getAccountKeySnapshot, getAccountKeySnapshot);

  useEffect(() => {
    refresh().catch(() => {
      // The status stays "unknown"; the Encryption section offers a retry.
    });
    const onActivity = () => notifyAccountKeyActivity();
    const onPageHidden = () => notifyAccountKeyPageHidden();
    const activityOptions = { capture: true, passive: true } as const;
    window.addEventListener("keydown", onActivity, activityOptions);
    window.addEventListener("pointerdown", onActivity, activityOptions);
    window.addEventListener("touchstart", onActivity, activityOptions);
    window.addEventListener("pagehide", onPageHidden);
    installAutoLock();
    return () => {
      window.removeEventListener("keydown", onActivity, activityOptions);
      window.removeEventListener("pointerdown", onActivity, activityOptions);
      window.removeEventListener("touchstart", onActivity, activityOptions);
      window.removeEventListener("pagehide", onPageHidden);
    };
  }, []);

  const value = useMemo<AccountKeyApi>(
    () => ({ status: snapshot.status, setup, unlock, recover, changePassphrase, newRecoveryCode, lock }),
    [snapshot.status],
  );

  return <AccountKeyContext.Provider value={value}>{children}</AccountKeyContext.Provider>;
}

export function useAccountKey(): AccountKeyApi {
  const api = useContext(AccountKeyContext);
  if (!api) throw new Error("useAccountKey must be used inside AccountKeyProvider");
  return api;
}
