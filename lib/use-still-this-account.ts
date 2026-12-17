"use client";

import { useCallback } from "react";
import { useAuth } from "@/components/auth-provider";
import { auth } from "@/lib/firebase/client";
import { isSameAccount } from "@/lib/same-account";

/**
 * The account check of one component. `stillThisAccount()` is true while the auth SDK holds
 * the account this component is shown for (the auth context's user). It is read from the SDK
 * at the moment it is asked, never from the render: the SDK knows of a change made in another
 * tab before this component is replaced.
 *
 * A handler that waits checks it twice. As its first statement, so a click made while the SDK
 * already holds another account sends nothing. And again after each wait, before anything is
 * shown or leaves, so an action started by one account never ends under another.
 */
export function useStillThisAccount(): () => boolean {
  const { user } = useAuth();
  const shownFor = user?.uid ?? null;
  return useCallback(() => isSameAccount(auth.currentUser?.uid, shownFor), [shownFor]);
}
