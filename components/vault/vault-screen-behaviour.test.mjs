import assert from "node:assert/strict";
import { test } from "node:test";
import { findAll, mount, part, runHooksOf, standIn } from "../../lib/test-support/component-harness.mjs";

let session = {};
let retried = 0;
const VaultClientGate = part("VaultClientGate");
const VaultSkeleton = part("VaultSkeleton");
const VaultReady = part("VaultReady");
const VaultSyncProvider = part("VaultSyncProvider");

standIn("@/hooks/use-vault-client", { useVaultClient: () => ({ retry: () => retried++, ...session }) });
standIn("@/components/vault/use-vault-sync", { VaultSyncProvider });
standIn("@/components/vault/vault-gate-boxes", { VaultClientGate, VaultSkeleton });
standIn("@/components/vault/vault-ready", { VaultReady });
standIn("@/components/vault/vault-key-dialogs", { VaultKeyDialogs: part("VaultKeyDialogs") });
runHooksOf("components/vault/vault-screen.tsx");
const { VaultScreen } = await import("./vault-screen.tsx");

const open = (state) => {
  session = state;
  return mount(() => VaultScreen({}));
};
const show = (state) => open(state).output;

test("with no user in the browser the screen waits for the guard, it does not say the vault is broken", () => {
  const out = show({ state: "signed-out", uid: null, client: null });
  assert.equal(findAll(out, VaultClientGate).length, 0);
  assert.equal(findAll(out, VaultSkeleton).length, 1);
});

test("the notes are mounted only in the ready state", () => {
  const out = show({ state: "locked", uid: "uid-a", client: { stale: true } });
  assert.equal(findAll(out, VaultReady).length, 0);
  assert.equal(findAll(out, VaultSyncProvider)[0].props.client, null);
  assert.equal(findAll(show({ state: "ready", uid: "uid-a", client: {} }), VaultReady).length, 1);
});

test("a retry from the ready screen opens the vault again and reads again", () => {
  const screen = open({ state: "ready", uid: "uid-a", client: {} });
  const [ready] = findAll(screen.output, VaultReady);
  ready.props.onRetry();
  assert.equal(retried, 1);
  const [after] = findAll(screen.render(), VaultReady);
  assert.equal(after.props.reloadKey, ready.props.reloadKey + 1);
});

test("a gate box is the only heading: the screen adds none of its own", () => {
  for (const state of ["locked", "no-key", "error"]) {
    const out = show({ state, uid: "uid-a", client: null });
    assert.equal(findAll(out, VaultClientGate).length, 1, state);
    assert.equal(findAll(out, "h1").length, 0, state);
  }
});
