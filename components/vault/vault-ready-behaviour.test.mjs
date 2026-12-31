import assert from "node:assert/strict";
import { test } from "node:test";
import { findAll, mount, part, runHooksOf, standIn } from "../../lib/test-support/component-harness.mjs";

const VaultClientGate = part("VaultClientGate");

standIn("next/navigation", { useRouter: () => ({ replace() {}, push() {} }) });
standIn("@/components/vault/use-vault-data", {
  readLastVaultId: () => null,
  saveLastVaultId: () => {},
  useVaultData: () => ({ failed: true, vaults: null }),
});
standIn("@/components/vault/use-vault-sync", { useVaultSync: () => ({ state: {}, syncNow() {}, requestAll() {} }) });
standIn("@/components/vault/vault-gate-boxes", {
  VaultClientGate,
  VaultFirstRun: part("VaultFirstRun"),
  VaultNotLoaded: part("VaultNotLoaded"),
  VaultSkeleton: part("VaultSkeleton"),
});
standIn("@/components/vault/vault-columns", { VaultColumns: part("VaultColumns") });
standIn("@/components/vault/vault-dialogs", { VaultDialogs: part("VaultDialogs") });
standIn("@/components/vault/vault-list-view", { VaultListView: part("VaultListView") });
runHooksOf("components/vault/vault-ready.tsx");
const { VaultReady } = await import("./vault-ready.tsx");

test("a read that threw shows the error box as the only heading", () => {
  const out = mount(() =>
    VaultReady({
      variant: "vault",
      vaultId: "vault-1",
      itemId: null,
      uid: "uid-a",
      client: {},
      currentVaultId: "vault-1",
      onSelectVault() {},
      reload() {},
      reloadKey: 0,
      onRetry() {},
    }),
  ).output;
  assert.equal(out.type, VaultClientGate);
  assert.equal(out.props.kind, "error");
  assert.equal(findAll(out, "h1").length, 0);
});
