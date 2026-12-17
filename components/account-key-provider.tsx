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
import { auth } from "@/lib/firebase/client";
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
    configureAccountKeySession({
      fetch: authFetch,
      // The signed-in account read straight from the SDK: a flow's checks
      // compare it with the account the flow started under, even when the
      // user-change callback has not been delivered yet.
      currentUserUid: () => auth.currentUser?.uid ?? null,
    });
    configured = true;
  }
}

// The activity and pagehide listeners live for the whole tab, not for the lifetime
// of one provider mount: after a client-side navigation away from the dashboard or
// the editor, a pagehide must still lock the keys. Installed once, never removed.
let pageListenersInstalled = false;
function installPageListeners() {
  if (pageListenersInstalled || typeof window === "undefined") return;
  pageListenersInstalled = true;
  const onActivity = () => notifyAccountKeyActivity();
  const onPageHidden = () => notifyAccountKeyPageHidden();
  const activityOptions = { capture: true, passive: true } as const;
  window.addEventListener("keydown", onActivity, activityOptions);
  window.addEventListener("pointerdown", onActivity, activityOptions);
  window.addEventListener("touchstart", onActivity, activityOptions);
  window.addEventListener("pagehide", onPageHidden);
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
    installPageListeners();
    refresh().catch(() => {
      // The status stays "unknown"; the Encryption section offers a retry.
    });
    installAutoLock();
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

/**
 * The account-key state outside a provider: null where no provider is mounted
 * (a signed-out visitor's editor, or any page that never frames one). The
 * editor's publish bar and shell read it, so plain editing keeps working with
 * no provider at all.
 */
export function useOptionalAccountKey(): AccountKeyApi | null {
  return useContext(AccountKeyContext);
}
