"use client";

import {
  createContext,
  useContext,
  useEffect,
  useState,
  useCallback,
  useRef,
  type ReactNode,
} from "react";
import { toast } from "sonner";
import type { User } from "firebase/auth";
import { useRouter } from "next/navigation";
import {
  onAuthStateChanged,
  signInWithGoogle as fbGoogle,
  signInWithGitHub as fbGitHub,
  signInWithEmail as fbEmail,
  signUpWithEmail as fbSignUp,
  signOut as fbSignOut,
  handleRedirectResult,
} from "@/lib/firebase/auth";
import { auth } from "@/lib/firebase/client";
import { authFetch } from "@/lib/api-client";
import { readSessionProfile } from "@/lib/session-profile";
import { notifyAccountKeyUserChanged } from "@/lib/account-key-session";
import { settleAccount, ownChangeMade, type SettledAccount } from "@/lib/account-settled";

export interface UserProfile {
  display_name: string | null;
  avatar_url: string | null;
  username: string | null;
  is_public: boolean;
}

interface AuthContextValue {
  user: User | null;
  profile: UserProfile | null;
  loading: boolean;
  signInWithGoogle: () => Promise<void>;
  signInWithGitHub: () => Promise<void>;
  signInWithEmail: (email: string, password: string) => Promise<void>;
  signUpWithEmail: (email: string, password: string, displayName?: string) => Promise<void>;
  ensureSession: () => Promise<void>;
  signOut: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue>({
  user: null,
  profile: null,
  loading: true,
  signInWithGoogle: async () => {},
  signInWithGitHub: async () => {},
  signInWithEmail: async () => {},
  signUpWithEmail: async () => {},
  ensureSession: async () => {},
  signOut: async () => {},
});

async function postSessionLogin(idToken: string): Promise<void> {
  await fetch("/api/auth/session-login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ idToken }),
  });
}

async function postSessionLogout(): Promise<void> {
  await fetch("/api/auth/session-logout", { method: "POST" });
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const router = useRouter();
  const [user, setUser] = useState<User | null>(null);
  const [profile, setProfile] = useState<UserProfile | null>(null);
  const [loading, setLoading] = useState(true);
  const lastProfileUid = useRef<string | null>(null);
  const lastSyncUid = useRef<string | null>(null);
  // The account the callbacks have settled on; null until this tab's first callback.
  const settledAccount = useRef<SettledAccount>(null);
  // True while a sign-in, sign-up or sign-out this tab made itself is in flight.
  const ownChange = useRef(false);

  const refreshProfile = useCallback(async () => {
    const current = auth.currentUser;
    if (!current) {
      setProfile(null);
      return;
    }
    if (lastProfileUid.current === current.uid && profile !== null) return;
    lastProfileUid.current = current.uid;
    try {
      const res = await authFetch("/api/auth/session");
      if (res.ok) {
        setProfile(readSessionProfile(await res.json()));
      } else {
        const detail = await res.text().catch(() => "");
        console.error(`Account provisioning failed: GET /api/auth/session returned ${res.status}`, detail);
        toast.error("We could not finish setting up your account. Dashboard pages may not load. Try signing in again.", { id: "provisioning-failed" });
      }
    } catch (error) {
      console.error("Account provisioning failed: GET /api/auth/session did not complete", error);
      toast.error("We could not reach the server to finish setting up your account. Try again in a moment.", { id: "provisioning-failed" });
    }
  }, [profile]);

  const ensureSession = useCallback(async () => {
    const current = auth.currentUser;
    if (!current) return;
    if (lastSyncUid.current === current.uid) {
      await refreshProfile();
      return;
    }
    lastSyncUid.current = current.uid;
    const idToken = await current.getIdToken();
    await postSessionLogin(idToken);
    await refreshProfile();
  }, [refreshProfile]);

  // A change made in another tab. The server-rendered parts of this page (the
  // signed-in person in the sidebar, the dashboard pages) were rendered for the
  // account of the session cookie when the page loaded, and nothing asks the
  // server to render again: the tab kept showing the first account. Make the
  // cookie the signed-in account's, then ask. The page stays: no reload, so what
  // the account key and the editor dropped in place stays dropped.
  const followAccountChangedElsewhere = useCallback(async (uid: string | null) => {
    if (uid === null) {
      // The other tab's sign-out cleared the cookie before this tab was told.
      lastSyncUid.current = null;
      router.refresh();
      return;
    }
    const current = auth.currentUser;
    if (!current || current.uid !== uid) return; // it moved again
    const idToken = await current.getIdToken();
    if (auth.currentUser?.uid !== uid) return; // it moved while the token was read
    try {
      await postSessionLogin(idToken);
    } catch {
      // Not minted here. The sign-in page mints it again if the refresh lands there.
      return;
    }
    lastSyncUid.current = uid;
    router.refresh();
  }, [router]);

  useEffect(() => {
    handleRedirectResult()
      .then((u) => (u ? ensureSession() : Promise.resolve()))
      .catch(() => {});
    const unsub = onAuthStateChanged((u) => {
      const uid = u?.uid ?? null;
      const own = ownChange.current;
      if (own) ownChange.current = false;
      const next = settleAccount(settledAccount.current, { uid, own });
      settledAccount.current = next.settled;
      setUser(u);
      setLoading(false);
      // The signed-in user left this tab — a sign-out here or in another tab, a
      // revoked session — so the account key locks at once; a user arriving
      // changes nothing.
      notifyAccountKeyUserChanged(u);
      if (u) void refreshProfile();
      else setProfile(null);
      if (next.follow) void followAccountChangedElsewhere(uid);
    });
    return () => unsub();
  }, [ensureSession, refreshProfile, followAccountChangedElsewhere]);

  const signInWithGoogle = useCallback(async () => {
    await ownChangeMade(ownChange, () => fbGoogle());
    await ensureSession();
  }, [ensureSession]);

  const signInWithGitHub = useCallback(async () => {
    await ownChangeMade(ownChange, () => fbGitHub());
    await ensureSession();
  }, [ensureSession]);

  const signInWithEmail = useCallback(async (email: string, password: string) => {
    await ownChangeMade(ownChange, () => fbEmail(email, password));
    await ensureSession();
  }, [ensureSession]);

  const signUpWithEmail = useCallback(async (email: string, password: string, displayName?: string) => {
    await ownChangeMade(ownChange, () => fbSignUp(email, password, displayName));
    await ensureSession();
  }, [ensureSession]);

  const signOut = useCallback(async () => {
    await postSessionLogout();
    lastSyncUid.current = null;
    lastProfileUid.current = null;
    setProfile(null);
    await ownChangeMade(ownChange, () => fbSignOut());
  }, []);

  return (
    <AuthContext.Provider
      value={{
        user,
        profile,
        loading,
        signInWithGoogle,
        signInWithGitHub,
        signInWithEmail,
        signUpWithEmail,
        ensureSession,
        signOut,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export const useAuth = () => useContext(AuthContext);
