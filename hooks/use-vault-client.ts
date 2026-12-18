"use client";

import { useContext } from "react";
import { VaultClientContext } from "@/components/vault/vault-provider";
import type { VaultClientStateValue } from "@/components/vault/vault-provider";

export function useVaultClient(): VaultClientStateValue {
  const value = useContext(VaultClientContext);
  if (value === null) throw new Error("useVaultClient must be used inside VaultProvider");
  return value;
}
