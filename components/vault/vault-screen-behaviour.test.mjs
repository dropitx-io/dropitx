import assert from "node:assert/strict";
import { test } from "node:test";
import { findAll, mount, part, runHooksOf, standIn } from "../../lib/test-support/component-harness.mjs";

let session = {};
let retried = 0;
const VaultClientGate = part("VaultClientGate");
const VaultSkeleton = part("VaultSkeleton");
const VaultReady = part("VaultReady");
const VaultSyncProvider = part("VaultSyncProvider");

standIn("next/navigation", { useRouter: () => ({ replace() {}, push() {} }) });
standIn("@/hooks/use-vault-client", { useVaultClient: () => ({ retry: () => retried++, ...session }) });
standIn("@/components/vault/use-vault-sync", { VaultSyncProvider });
standIn("@/components/vault/vault-gate-boxes", { VaultClientGate, VaultSkeleton });
standIn("@/components/vault/vault-ready", { VaultReady });
standIn("@/components/vault/vault-key-dialogs", { VaultKeyDialogs: part("VaultKeyDialogs") });
runHooksOf("components/vault/vault-screen.tsx");
const { VaultScreen } = await import("./vault-screen.tsx");

// The screen clears the editor's armed Back save through back-save.ts, whose
// listener needs the window surfaces a node process does not have.
const winListeners = new Map();
function track(map, type, fn) {
  (map.get(type) ?? map.set(type, []).get(type)).push(fn);
}
function untrack(map, type, fn) {
  const list = map.get(type);
  const at = list ? list.indexOf(fn) : -1;
  if (list && at !== -1) list.splice(at, 1);
}
globalThis.window = {
  addEventListener: (type, fn) => track(winListeners, type, fn),
  removeEventListener: (type, fn) => untrack(winListeners, type, fn),
};
const fireWin = (type, event) => {
  for (const fn of winListeners.get(type) ?? []) fn(event);
};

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

test("S1 (fix 14 under the screen): the Back remount's not-ready screen does not disarm the armed Back save", async () => {
  const { armBackSave } = await import("./back-save.ts");
  const ran = [];
  armBackSave(() => ran.push(true));
  // "loading" is the state the provider holds right after browser Back
  // remounts the page, before the popstate dispatch reaches the module
  // listener: a clear on this mount loses the typed line (the P-1 regression
  // on 7fe7d52 and e5ee27a — red there, green once the clear waits for a
  // ready screen that stopped being ready).
  const screen = open({ state: "loading", uid: null, client: null });
  screen.render();
  fireWin("popstate", {});
  assert.deepEqual(ran, [true], "the remount's not-ready render cleared the armed Back save");
});

test("S2 (Low-1 under the screen): a lock or a sign-out in a screen that was ready disarms the armed Back save", async () => {
  const { armBackSave } = await import("./back-save.ts");
  const screen = open({ state: "ready", uid: "uid-a", client: {} });
  screen.render(); // the dirty editor would have armed the save here
  const ran = [];
  armBackSave(() => ran.push(true));
  session.state = "locked"; // the account key locked: the same instance stops being ready
  screen.render();
  fireWin("popstate", {});
  assert.deepEqual(ran, [], "the locked screen left the armed Back save alive");
});
