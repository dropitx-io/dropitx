import type { Metadata } from "next";
import { VaultPageBody } from "../_ui/vault-page";
import { vaultMetadata } from "../_ui/vault-frame";

export const metadata: Metadata = {
  title: vaultMetadata.title,
  description: vaultMetadata.description,
};

// `/vault/<vaultId>` opens that vault; an id the store does not know shows the vault list.
export default async function VaultIdPage({ params }: { params: Promise<{ vaultId: string }> }) {
  const { vaultId } = await params;
  return <VaultPageBody path={`/vault/${vaultId}`} vaultId={vaultId} />;
}
