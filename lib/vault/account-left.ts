/**
 * Whether this browser has left the account the vault was opened for, given the
 * account that is signed in now. The vault asks it about the SDK's user
 * (`useAuth`) and about the stored user (account-watch).
 */
export type AccountLeft = "signed-out" | "other-account" | null;

export function accountLeft(uid: string, loading: boolean, userUid: string | null): AccountLeft {
  if (loading || userUid === uid) return null;
  return userUid === null ? "signed-out" : "other-account";
}
