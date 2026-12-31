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
import { watchAccount } from "@/lib/vault/account-watch";
import { dropClient } from "@/lib/vault/client-cache";
import { enteredByClientNavigation } from "@/lib/vault/document-guard";
import { isVaultPath } from "@/lib/vault-access";
import { VaultBlockedBox, VaultSkeleton } from "@/components/vault/vault-gate-boxes";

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

function VaultAccountGuard({ uid, children }: { uid: string; children: React.ReactNode }) {
  const { user } = useAuth();
  const [seenChange, setSeenChange] = useState(false);
  const changed = seenChange || (user !== null && user.uid !== uid);

  useEffect(() => {
    const apiKey = auth.app.options.apiKey ?? "";
    return watchAccount({ uid, apiKey, target: window, onChanged: () => setSeenChange(true) });
  }, [uid]);

  useEffect(() => {
    if (!changed) return;
    // Wipes the keys and stops an unlock that is still running.
    notifyAccountKeyPageHidden();
    dropClient(uid);
  }, [changed, uid]);

  if (!changed) return children;
  return (
    <VaultBlockedBox
      icon={UserRoundX}
      subtitle=""
      message="The account changed in another tab. Your notes were closed."
      action={
        <button
          type="button"
          onClick={() => window.location.reload()}
          className="inline-flex h-8 shrink-0 items-center rounded-md border border-input px-3 text-sm font-medium hover:bg-active"
        >
          Reload
        </button>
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
