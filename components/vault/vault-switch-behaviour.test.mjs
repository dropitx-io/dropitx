import assert from "node:assert/strict";
import { test } from "node:test";
import { findAll, part, standIn } from "../../lib/test-support/component-harness.mjs";

const Link = part("Link");
standIn("server-only", {});
standIn("@/lib/dashboard-data", {
  AccountNotProvisionedError: class extends Error {},
  getTeams: async () => [],
  getShareTotals: async () => ({ total_size: 0 }),
});
standIn("next/link", { default: Link });
standIn("next/navigation", { usePathname: () => "/dashboard" });
const { loadShellProps } = await import("../app-shell/load-shell-props.ts");
const { DashboardSidebarNav } = await import("../dashboard-sidebar-nav.tsx");

test("the shell says the vault is on only for a listed account", async () => {
  process.env.VAULT_ACCOUNT_IDS = "uid-owner";
  assert.equal((await loadShellProps({ uid: "uid-owner" })).vaultEnabled, true);
  assert.equal((await loadShellProps({ uid: "uid-other" })).vaultEnabled, false);
  delete process.env.VAULT_ACCOUNT_IDS;
  assert.equal((await loadShellProps({ uid: "uid-owner" })).vaultEnabled, false);
});

test("the sidebar leaves the Vault entry out when the switch is off", () => {
  const links = (vaultEnabled) => findAll(DashboardSidebarNav({ teams: [], vaultEnabled }), Link).map((link) => link.props.href);
  assert.ok(links(true).includes("/vault"));
  assert.ok(!links(false).includes("/vault"));
  assert.ok(!links(undefined).includes("/vault"));
});
