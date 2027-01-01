"use client";

/**
 * What stands around the vault screen. It shows the screen only in a document
 * that was loaded from a vault address (the document carries the vault's
 * Content-Security-Policy), and only while the browser is still signed in to
 * the account the page was rendered for. Otherwise the screen is unmounted:
 * no note, name or dialog of the account stays.
 */

import { useEffect, useState, useSyncExternalStore } from "react";
import { UserRoundX } from "lucide-react";
import { useAuth } from "@/components/auth-provider";
import { auth } from "@/lib/firebase/client";
import { notifyAccountKeyPageHidden } from "@/lib/account-key-session";
import { accountLeft, type AccountLeft } from "@/lib/vault/account-left";
import { SETTLE_MS, watchAccount } from "@/lib/vault/account-watch";
import { dropClient } from "@/lib/vault/client-cache";
import { enteredByClientNavigation } from "@/lib/vault/document-guard";
import { isVaultPath } from "@/lib/vault-access";
import { loginRedirectHref } from "@/lib/login-redirect";
import { VaultBlockedBox, VaultSkeleton } from "@/components/vault/vault-gate-boxes";
import { clearBackSave } from "@/components/vault/back-save";
import { clearPendingCopySave } from "@/components/vault/pending-copy-save";

const never = () => () => {};
const ownDocument = () => !enteredByClientNavigation(performance.getEntriesByType("navigation")[0]?.name);
const onServer = () => false;

function VaultOwnDocument({ children }: { children: React.ReactNode }) {
  const own = useSyncExternalStore(never, ownDocument, onServer);
  useEffect(() => {
    if (!ownDocument()) {
      window.location.reload();
      return;
    }
    // Leaving for another screen: load it, so the vault's policy does not stay on it.
    return () => {
      if (!isVaultPath(window.location.pathname)) window.location.reload();
    };
  }, []);
  return own ? children : <VaultSkeleton label="Opening your vault…" />;
}

const blockedButton = "inline-flex h-8 shrink-0 items-center rounded-md border border-input px-3 text-sm font-medium hover:bg-active";

function VaultAccountGuard({ uid, children }: { uid: string; children: React.ReactNode }) {
  const { user, loading } = useAuth();
  // Once the account has left, the screen stays closed until the page is loaded again.
  const [left, setLeft] = useState<AccountLeft>(null);
  // Another account closes the screen at once. A missing user does not: it is
  // missing for a moment while another tab loads (see the two effects below).
  // The account key locks at once either way (AuthProvider).
  const now = accountLeft(uid, loading, user?.uid ?? null);
  if (now === "other-account" && now !== left) setLeft(now);
  const changed = left !== null;

  // Still no user after that moment, also one this browser never had (a session
  // cookie that outlived it): ask for a sign-in.
  useEffect(() => {
    if (now !== "signed-out") return;
    const timer = setTimeout(() => setLeft("signed-out"), SETTLE_MS);
    return () => clearTimeout(timer);
  }, [now]);

  // The stored user as well: the SDK can miss another tab's sign-out or switch.
  useEffect(() => {
    const apiKey = auth.app.options.apiKey ?? "";
    return watchAccount({ uid, apiKey, target: window, onChanged: (stored) => setLeft(accountLeft(uid, false, stored)) });
  }, [uid]);

  useEffect(() => {
    if (!changed) return;
    // Wipes the keys, stops a running unlock, disarms the editor's Back save (Low-1).
    clearBackSave();
    notifyAccountKeyPageHidden();
    dropClient(uid);
    // A stale pressed Save or window typing must not fire after the vault closed (N-1).
    clearPendingCopySave();
  }, [changed, uid]);

  if (left === null) return loading ? <VaultSkeleton label="Opening your vault…" /> : children;
  const signedOut = left === "signed-out";
  return (
    <VaultBlockedBox
      icon={UserRoundX}
      subtitle=""
      message={signedOut ? "You are signed out. Your notes were closed." : "The account changed in another tab. Your notes were closed."}
      action={
        signedOut ? (
          // A plain link: the sign-in page is loaded as a new document.
          <a href={loginRedirectHref("/vault")} className={blockedButton}>
            Sign in
          </a>
        ) : (
          <button type="button" onClick={() => window.location.reload()} className={blockedButton}>
            Reload
          </button>
        )
      }
    />
  );
}

export function VaultGuard({ uid, children }: { uid: string; children: React.ReactNode }) {
  return (
    <VaultOwnDocument>
      <VaultAccountGuard uid={uid}>{children}</VaultAccountGuard>
    </VaultOwnDocument>
  );
}
