import type { Metadata } from "next";
import { VaultPageBody } from "../_ui/vault-page";
import { vaultMetadata } from "../_ui/vault-frame";

export const metadata: Metadata = {
  title: vaultMetadata.title,
  description: vaultMetadata.description,
};

// `/vault/all` is the vault list: a normal padded page in the sheet.
export default function VaultAllPage() {
  return <VaultPageBody path="/vault/all" variant="list" />;
}
