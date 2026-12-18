import type { Metadata } from "next";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { getSessionUser } from "@/lib/firebase/server";
import { DashboardShell } from "@/components/dashboard-shell";
import { AccountKeyProvider } from "@/components/account-key-provider";
import { VaultProvider } from "@/components/vault/vault-provider";
import { VaultScreen } from "@/components/vault/vault-screen";
import { loadShellProps } from "@/components/app-shell/load-shell-props";
import { VaultPlainFrame, vaultMetadata } from "../_ui/vault-frame";

export const metadata: Metadata = {
  title: vaultMetadata.title,
  description: vaultMetadata.description,
};

// `/vault/all` is the vault list: a normal padded page in the sheet.
export default async function VaultAllPage() {
  const session = await getSessionUser(await cookies());
  if (!session) redirect("/auth/login?next=/vault/all");

  const shell = await loadShellProps(session).catch(() => null);
  const screen = (
    <AccountKeyProvider>
      <VaultProvider>
        <VaultScreen variant="list" />
      </VaultProvider>
    </AccountKeyProvider>
  );

  if (shell) {
    return (
      <DashboardShell user={shell.user} teams={shell.teams} storageUsedBytes={shell.storageUsedBytes}>
        {screen}
      </DashboardShell>
    );
  }
  return <VaultPlainFrame>{screen}</VaultPlainFrame>;
}
