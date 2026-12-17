"use client";

import { useEffect, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { Loader2Icon } from "lucide-react";
import { useAuth } from "@/components/auth-provider";
import { Wordmark } from "@/components/brand-mark";
import { Button } from "@/components/ui/button";
import { accountFenceOpen, type FenceAccount } from "@/lib/account-fence";

const GAVE_UP_AFTER_MS = 8000;

/**
 * Stands in for the dashboard's shell while the browser's signed-in account is
 * not the one the server rendered the page for. `router.refresh()` renders the
 * server parts again but keeps client state, so the shell is shown only for the
 * rendered account; otherwise nothing of either account is on screen, and the
 * client parts mount again with the second account's server props once the
 * fence opens.
 */
export function AccountFence({ account, children }: { account: FenceAccount; children: ReactNode }) {
  const { user, loading, ensureSession, signOut } = useAuth();
  const router = useRouter();
  const uid = user?.uid ?? null;
  if (accountFenceOpen(loading, uid, account)) return <>{children}</>;

  async function retry() {
    try {
      await ensureSession();
      router.refresh();
    } catch {
      // The frame stays; its words say so.
    }
  }

  async function signInAgain() {
    try {
      await signOut();
    } finally {
      // A full navigation, not router.push: the sign-out ends as the menu's does,
      // with nothing of the page left in memory. replace() keeps this page out of
      // the history behind the sign-in page.
      window.location.replace("/auth/login");
    }
  }

  return <NeutralFrame key={uid ?? "signed-out"} uid={uid} onRetry={retry} onSignInAgain={signInAgain} />;
}

/**
 * The same rule for a page's own parts that stand around a page keeping its own
 * in-place rules: the shell's sidebar, its bell and its phone navigation on
 * `/editor`. While the browser's account is not the one the server rendered them
 * for, they stand hidden and give way to `fallback`; the page between them stays
 * mounted.
 */
export function AccountGate({
  account,
  fallback = null,
  children,
}: {
  account: FenceAccount;
  fallback?: ReactNode;
  children: ReactNode;
}) {
  const { user, loading } = useAuth();
  if (accountFenceOpen(loading, user?.uid ?? null, account)) return <>{children}</>;
  return <>{fallback}</>;
}

/**
 * The neutral frame: it receives only the uid and the two actions, no prop of
 * the page, and it is keyed on the uid so its state starts again for each
 * account. First "Switching account…", then, after GAVE_UP_AFTER_MS, the words
 * that it could not finish, with the ways out.
 */
function NeutralFrame({
  uid,
  onRetry,
  onSignInAgain,
}: {
  uid: FenceAccount;
  onRetry: () => void;
  onSignInAgain: () => void;
}) {
  const [gaveUp, setGaveUp] = useState(false);

  useEffect(() => {
    const timer = setTimeout(() => setGaveUp(true), GAVE_UP_AFTER_MS);
    return () => clearTimeout(timer);
  }, []);

  return (
    <div className="grid min-h-svh place-items-center bg-background px-4">
      <div className="flex flex-col items-center gap-5 text-center">
        <Wordmark />
        {gaveUp ? (
          <div role="alert" className="flex flex-col items-center gap-1.5">
            <p className="text-sm font-medium text-foreground">This tab could not finish switching accounts.</p>
            <p className="text-sm text-muted-foreground">Nothing of either account is shown here.</p>
            <div className="mt-3 flex items-center gap-2">
              {uid && (
                <Button size="sm" onClick={onRetry}>
                  Try again
                </Button>
              )}
              <Button size="sm" variant="outline" onClick={onSignInAgain}>
                Sign in again
              </Button>
            </div>
          </div>
        ) : (
          <div role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2Icon className="size-4 animate-spin" aria-hidden />
            Switching account…
          </div>
        )}
      </div>
    </div>
  );
}
