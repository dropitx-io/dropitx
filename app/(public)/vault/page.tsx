import type { Metadata } from "next";
import { VaultPageBody } from "./_ui/vault-page";
import { vaultMetadata } from "./_ui/vault-frame";

export const metadata: Metadata = {
  title: vaultMetadata.title,
  description: vaultMetadata.description,
};

// `/vault` opens the vault this device used last (the client screen changes the URL to it), else the first vault, else the gate.
export default function VaultPage() {
  return <VaultPageBody path="/vault" />;
}
