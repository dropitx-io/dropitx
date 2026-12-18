import type { Metadata } from "next";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { getSessionUser } from "@/lib/firebase/server";
import { DashboardShell } from "@/components/dashboard-shell";
import { AccountKeyProvider } from "@/components/account-key-provider";
import { VaultProvider } from "@/components/vault/vault-provider";
import { VaultScreen } from "@/components/vault/vault-screen";
import { loadShellProps } from "@/components/app-shell/load-shell-props";
import { VAULT_SHEET, VaultPlainFrame, vaultMetadata } from "../../_ui/vault-frame";

export const metadata: Metadata = {
  title: vaultMetadata.title,
  description: vaultMetadata.description,
};

// `/vault/<vaultId>/<itemId>` opens that vault and that note.
export default async function VaultItemPage({ params }: { params: Promise<{ vaultId: string; itemId: string }> }) {
  const { vaultId, itemId } = await params;
  const session = await getSessionUser(await cookies());
  if (!session) redirect(`/auth/login?next=${encodeURIComponent(`/vault/${vaultId}/${itemId}`)}`);

  const shell = await loadShellProps(session).catch(() => null);
  const screen = (
    <AccountKeyProvider>
      <VaultProvider>
        <VaultScreen vaultId={vaultId} itemId={itemId} />
      </VaultProvider>
    </AccountKeyProvider>
  );

  if (shell) {
    return (
      <DashboardShell user={shell.user} teams={shell.teams} storageUsedBytes={shell.storageUsedBytes} sheetClassName={VAULT_SHEET}>
        {screen}
      </DashboardShell>
    );
  }
  return <VaultPlainFrame sheetClassName={VAULT_SHEET}>{screen}</VaultPlainFrame>;
}
