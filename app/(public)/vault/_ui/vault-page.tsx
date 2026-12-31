import { cookies } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { getSessionUser } from "@/lib/firebase/server";
import { loginRedirectHref } from "@/lib/login-redirect";
import { vaultEnabledFor } from "@/lib/vault-access";
import { DashboardShell } from "@/components/dashboard-shell";
import { AccountKeyProvider } from "@/components/account-key-provider";
import { VaultGuard } from "@/components/vault/vault-guard";
import { VaultProvider } from "@/components/vault/vault-provider";
import { VaultScreen } from "@/components/vault/vault-screen";
import { loadShellProps } from "@/components/app-shell/load-shell-props";
import { VAULT_SHEET, VaultPlainFrame } from "./vault-frame";

/**
 * The body of the four vault pages: a session, then the per-account switch,
 * then the screen in the shell. `path` is the address sign-in returns to.
 */
export async function VaultPageBody({
  path,
  variant,
  vaultId,
  itemId,
}: {
  path: string;
  variant?: "vault" | "list";
  vaultId?: string;
  itemId?: string;
}) {
  const session = await getSessionUser(await cookies());
  if (!session) redirect(loginRedirectHref(path));
  if (!vaultEnabledFor(session.uid, process.env.VAULT_ACCOUNT_IDS)) notFound();

  const shell = await loadShellProps(session).catch(() => null);
  // The list scrolls like any page; the columns fill a fixed-height sheet.
  const sheet = variant === "list" ? undefined : VAULT_SHEET;
  const screen = (
    <VaultGuard uid={session.uid}>
      <AccountKeyProvider>
        <VaultProvider>
          <VaultScreen variant={variant} vaultId={vaultId} itemId={itemId} />
        </VaultProvider>
      </AccountKeyProvider>
    </VaultGuard>
  );

  if (shell) {
    return (
      <DashboardShell
        user={shell.user}
        teams={shell.teams}
        storageUsedBytes={shell.storageUsedBytes}
        sheetClassName={sheet}
        vaultEnabled={shell.vaultEnabled}
      >
        {screen}
      </DashboardShell>
    );
  }
  return <VaultPlainFrame sheetClassName={sheet}>{screen}</VaultPlainFrame>;
}
