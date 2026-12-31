import assert from "node:assert/strict";
import { test } from "node:test";
import { findAll, part, standIn } from "../../lib/test-support/component-harness.mjs";

const VaultGuard = part("VaultGuard");
let session = { uid: "uid-owner" };

standIn("next/headers", { cookies: async () => ({}) });
standIn("next/navigation", {
  notFound: () => {
    throw new Error("not-found");
  },
  redirect: (to) => {
    throw new Error(`redirect ${to}`);
  },
});
standIn("@/lib/firebase/server", { getSessionUser: async () => session });
standIn("@/components/dashboard-shell", { DashboardShell: part("DashboardShell") });
standIn("@/components/account-key-provider", { AccountKeyProvider: part("AccountKeyProvider") });
standIn("@/components/vault/vault-guard", { VaultGuard });
standIn("@/components/vault/vault-provider", { VaultProvider: part("VaultProvider") });
standIn("@/components/vault/vault-screen", { VaultScreen: part("VaultScreen") });
standIn("@/components/app-shell/load-shell-props", { loadShellProps: async () => null });
standIn("./vault-frame", { VAULT_SHEET: "sheet", VaultPlainFrame: part("VaultPlainFrame") });
const { VaultPageBody } = await import("../../app/(public)/vault/_ui/vault-page.tsx");

test("the guard watches the account the page was rendered for", async () => {
  process.env.VAULT_ACCOUNT_IDS = "uid-owner,uid-two";
  for (const uid of ["uid-owner", "uid-two"]) {
    session = { uid };
    const [guard] = findAll(await VaultPageBody({ path: "/vault" }), VaultGuard);
    assert.equal(guard.props.uid, uid);
  }
  session = { uid: "uid-other" };
  await assert.rejects(VaultPageBody({ path: "/vault" }), /not-found/);
});
