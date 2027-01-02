import type { Metadata } from "next";
import { VaultPageBody } from "../_ui/vault-page";
import { vaultMetadata } from "../_ui/vault-frame";

export const metadata: Metadata = {
  title: vaultMetadata.title,
  description: vaultMetadata.description,
};

/**
 * The one vault route: `/vault`, `/vault/all`, `/vault/<vaultId>` and
 * `/vault/<vaultId>/<itemId>` all land here. This page names the view on a
 * hard load, a refresh or an old link; a move inside the vault is a history
 * write in the client and never comes back to the server (NEX-170).
 */
export default async function VaultPage({ params }: { params: Promise<{ rest?: string[] }> }) {
  const { rest = [] } = await params;
  const [first, second] = rest;
  const variant = first === "all" && second === undefined ? "list" : "vault";
  return (
    <VaultPageBody
      path={["/vault", ...rest].join("/")}
      variant={variant}
      vaultId={first !== undefined && first !== "all" ? first : undefined}
      itemId={second}
    />
  );
}
