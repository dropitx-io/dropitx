/**
 * Who sees the vault screens. A run-time, server-only list of account ids
 * (`VAULT_ACCOUNT_IDS`, comma-separated); unset or empty is off for everyone.
 * It only hides the screens: the API keeps doing the real access checks.
 */

export function vaultEnabledFor(uid: string | null | undefined, accountIds: string | undefined): boolean {
  if (!uid || !accountIds) return false;
  return accountIds.split(",").some((id) => id.trim() === uid);
}

export function isVaultPath(pathname: string): boolean {
  return pathname === "/vault" || pathname.startsWith("/vault/");
}
