// NEX-170: offline, a move inside the vault stays in the app. Every road's
// target is prefetched while online — the switcher's roads through the
// router (the screen's full-prefetch effect), the list, note rows and pane
// links through their prefetch prop — so the navigation can be served from
// Next's segment cache without the network. What this proves: every target
// is prefetched and every vault-internal link asks for it. What it cannot
// prove: that Next serves the payload offline — that is the real-browser
// walk on the PR head (an unprefetched navigation fails offline and Next
// falls back to the browser's error page).
import assert from "node:assert/strict";
import { test } from "node:test";
import { findAll, mount, part, runHooksOf, standIn } from "../../lib/test-support/component-harness.mjs";

const Link = part("Link");
standIn("next/link", { default: Link });

const prefetched = [];
const pushed = [];
standIn("next/navigation", {
  useRouter: () => ({
    push: (href) => pushed.push(href),
    replace: (href) => pushed.push(href),
    prefetch: (href, options) => prefetched.push([href, options]),
  }),
});
standIn("@/components/vault/use-vault-data", {
  readLastVaultId: () => null,
  saveLastVaultId: () => {},
  useVaultData: () => ({
    failed: false,
    vaults: [vaultView("v-1"), vaultView("v-2")],
    notes: [],
    trashCount: 0,
    waitingDeletes: [],
    note: null,
    noteMissing: false,
    progress: null,
  }),
});
standIn("@/components/vault/use-vault-sync", { useVaultSync: () => ({ state: {}, syncNow() {}, requestAll() {} }) });
standIn("@/components/vault/vault-gate-boxes", {
  VaultClientGate: () => null,
  VaultFirstRun: () => null,
  VaultNotLoaded: () => null,
  VaultSkeleton: () => null,
});
standIn("@/components/vault/vault-columns", { VaultColumns: () => null });
standIn("@/components/vault/vault-dialogs", { VaultDialogs: () => null });
standIn("@/components/vault/vault-list-view", { VaultListView: () => null });
runHooksOf("components/vault/vault-ready.tsx", "components/vault/vault-switcher.tsx", "components/vault/vault-note-pane.tsx");
standIn("@/components/app-shell/use-dismiss", { useDismiss: () => {} });
const { VaultReady } = await import("./vault-ready.tsx");
const { VaultList } = await import("./vault-list.tsx");
const { VaultNoteList } = await import("./vault-note-list.tsx");
const { VaultSwitcher } = await import("./vault-switcher.tsx");
const { VaultNotePane } = await import("./vault-note-pane.tsx");

function vaultView(id) {
  return { id, name: `Vault ${id}`, nameUnreadable: false, items: 1, updatedAt: 0, goneOnServer: false };
}

function noteView(id, path) {
  return {
    id,
    path,
    title: path === null ? "Could not be opened" : path,
    marks: [],
    problems: [],
    unreadable: false,
    conflictCopy: false,
    pending: false,
    neverPush: false,
    updatedAt: 0,
  };
}

function textView(id, path, copyOf) {
  return { ...noteView(id, path), copyOf, text: "body" };
}

const readyProps = {
  variant: "vault",
  vaultId: "v-1",
  itemId: null,
  uid: "uid-a",
  client: {},
  currentVaultId: "v-1",
  onSelectVault() {},
  reload() {},
  reloadKey: 0,
  onRetry() {},
};

test("the screen prefetches the vault routes and the list, full, for the offline roads", () => {
  prefetched.length = 0;
  mount(() => VaultReady(readyProps));
  assert.deepEqual(prefetched.map(([href]) => href), ["/vault/all", "/vault/v-1", "/vault/v-2"]);
  for (const [, options] of prefetched) assert.deepEqual(options, { kind: "full" });
});

test("the note rows carry prefetch", () => {
  const out = mount(() => VaultNoteList({ vaultId: "v-1", notes: [noteView("n-a", "plan.md"), noteView("n-b", "idea.md")], openItemId: null })).output;
  const rows = findAll(out, Link);
  assert.deepEqual(rows.map((row) => row.props.href), ["/vault/v-1/n-a", "/vault/v-1/n-b"]);
  for (const row of rows) assert.equal(row.props.prefetch, true);
});

test("the vault list's Open link carries prefetch", () => {
  const out = mount(() => VaultList({ vaults: [vaultView("v-1")], onRename() {} })).output;
  const links = findAll(out, Link);
  assert.deepEqual(links.map((link) => link.props.href), ["/vault/v-1"]);
  assert.equal(links[0].props.prefetch, true);
});

test("the switcher's All vaults link carries prefetch", () => {
  const screen = mount(() => VaultSwitcher({ vaults: [vaultView("v-1")], currentVaultId: "v-1", onSelect() {}, onNew() {}, onRename() {} }));
  const trigger = findAll(screen.output, "button").find((button) => button.props["aria-haspopup"] === "menu");
  assert.ok(trigger, "the switcher trigger is there");
  trigger.props.onClick({});
  screen.render();
  const links = findAll(screen.output, Link);
  assert.deepEqual(links.map((link) => link.props.href), ["/vault/all"]);
  assert.equal(links[0].props.prefetch, true);
});

test("the pane's Back link and the conflict-copy links carry prefetch", () => {
  const screen = mount(() =>
    VaultNotePane({
      vaultId: "v-1",
      note: textView("n-a", "plan.md", "c-1"),
      noteMissing: false,
      client: null,
      itemId: "n-a",
      copies: [noteView("c-1", "copy.md")],
      knownIds: new Set(["c-1"]),
      offline: false,
    }),
  );
  const links = findAll(screen.output, Link);
  assert.deepEqual(links.map((link) => link.props.href), ["/vault/v-1", "/vault/v-1/c-1", "/vault/v-1/c-1"]);
  for (const link of links) assert.equal(link.props.prefetch, true);
});
