import type { Metadata } from "next";
import { VaultPageBody } from "../../_ui/vault-page";
import { vaultMetadata } from "../../_ui/vault-frame";

export const metadata: Metadata = {
  title: vaultMetadata.title,
  description: vaultMetadata.description,
};

// `/vault/<vaultId>/<itemId>` opens that vault and that note.
export default async function VaultItemPage({ params }: { params: Promise<{ vaultId: string; itemId: string }> }) {
  const { vaultId, itemId } = await params;
  return <VaultPageBody path={`/vault/${vaultId}/${itemId}`} vaultId={vaultId} itemId={itemId} />;
}
