import assert from "node:assert/strict";
import { test } from "node:test";
import { findAll, mount, part, runHooksOf, settle, standIn, textOf } from "../../lib/test-support/component-harness.mjs";

// The roads of NEX-170 (Kensa's PR #93 report), each pinned at the seam the
// one /vault route navigates through: history and state, never the router.
// Every road here is red on main 3b6336b — the components exist there and
// silently ignore the new props, so each failure lands on its own assert.

const router = { pushes: [], replaces: [], prefetches: [] };
standIn("next/navigation", {
  useRouter: () => ({
    push: (url) => router.pushes.push(url),
    replace: (url) => router.replaces.push(url),
    prefetch: (url) => router.prefetches.push(url),
  }),
});
const Link = part("Link");
standIn("next/link", { default: Link });
standIn("sonner", { toast: () => {} });
standIn("@/components/ui/dialog", {
  Dialog: part("Dialog"),
  DialogContent: part("DialogContent"),
  DialogTitle: part("DialogTitle"),
  DialogDescription: part("DialogDescription"),
});

let data = { failed: false, vaults: [], notes: null, trashCount: null, waitingDeletes: 0, note: null, noteMissing: false, progress: null };
let lastVaultId = null;
standIn("@/components/vault/use-vault-data", {
  readLastVaultId: () => lastVaultId,
  saveLastVaultId: () => {},
  useVaultData: () => data,
});
let syncState = { kind: "idle" };
standIn("@/components/vault/use-vault-sync", {
  useVaultSync: () => ({ state: syncState, syncNow() {}, requestAll() {} }),
  VaultSyncProvider: ({ children }) => children,
});
const GatePart = part("VaultClientGate");
const NotLoadedPart = part("VaultNotLoaded");
standIn("@/components/vault/vault-gate-boxes", {
  VaultClientGate: GatePart,
  VaultFirstRun: part("VaultFirstRun"),
  VaultNotLoaded: NotLoadedPart,
  VaultSkeleton: part("VaultSkeleton"),
});
const ColumnsPart = part("VaultColumns");
const ListViewPart = part("VaultListView");
const NewNoteDialogPart = part("NewNoteDialog");
const EditorPart = part("VaultNoteEditor");
standIn("@/components/vault/vault-columns", { VaultColumns: ColumnsPart });
standIn("@/components/vault/vault-dialogs", { VaultDialogs: part("VaultDialogs") });
standIn("@/components/vault/vault-list-view", { VaultListView: ListViewPart });
standIn("@/components/vault/vault-note-editor", { NewNoteDialog: NewNoteDialogPart, VaultNoteEditor: EditorPart });
standIn("@/components/vault/vault-note-delete", { VaultNoteDelete: part("VaultNoteDelete") });

standIn("@/hooks/use-vault-client", { useVaultClient: () => ({ state: "ready", uid: "uid-a", client: {}, retry() {} }) });
standIn("@/components/vault/vault-key-dialogs", { VaultKeyDialogs: part("VaultKeyDialogs") });
const ReadyPart = part("VaultReady");
standIn("@/components/vault/vault-ready", { VaultReady: ReadyPart });

runHooksOf(
  "components/vault/vault-ready.tsx",
  "components/vault/vault-screen.tsx",
  "components/vault/vault-note-pane.tsx",
  "components/vault/vault-switcher.tsx",
  "components/app-shell/use-dismiss.ts",
);
const { VaultReady } = await import("./vault-ready.tsx");
const screenModule = await import("./vault-screen.tsx");
const { VaultScreen } = screenModule;
const { VaultNotePane } = await import("./vault-note-pane.tsx");
const { VaultNoteList } = await import("./vault-note-list.tsx");
const { VaultSwitcher } = await import("./vault-switcher.tsx");
const { VaultSyncStatus } = await import("./vault-sync-status.tsx");

// use-dismiss's listeners need a document; nothing in this file reads one.
globalThis.document ??= { addEventListener() {}, removeEventListener() {} };

const navigations = [];
const onNavigate = (href, opts) => navigations.push([href, opts]);
const reset = () => {
  navigations.length = 0;
  router.pushes.length = 0;
  router.replaces.length = 0;
  router.prefetches.length = 0;
};
const vaultsReady = (over = {}) =>
  VaultReady({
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
    onNavigate,
    ...over,
  });

/** A window whose history is a real entry array: moves write entries, a Back press moves the cursor and fires popstate. */
function fakeWindow(initialPath) {
  const entries = [{ path: initialPath, state: null }];
  let at = 0;
  const listeners = new Map();
  const resolvePath = (url) => url.split(/[?#]/)[0];
  const win = {
    history: {
      get state() {
        return entries[at].state;
      },
      pushState(state, _unused, url) {
        entries.splice(at + 1);
        entries.push({ path: resolvePath(url), state });
        at += 1;
      },
      replaceState(state, _unused, url) {
        entries[at] = { path: resolvePath(url), state };
      },
    },
    location: {
      get pathname() {
        return entries[at].path;
      },
    },
    addEventListener(type, fn) {
      (listeners.get(type) ?? listeners.set(type, []).get(type)).push(fn);
    },
    removeEventListener(type, fn) {
      const list = listeners.get(type);
      const at2 = list === undefined ? -1 : list.indexOf(fn);
      if (list !== undefined && at2 !== -1) list.splice(at2, 1);
    },
  };
  win.popstate = () => {
    for (const fn of listeners.get("popstate") ?? []) fn({});
  };
  win.back = () => {
    at -= 1;
    win.popstate();
  };
  win.forward = () => {
    at += 1;
    win.popstate();
  };
  return win;
}

test("the one route's URL table: ids only, nothing else", () => {
  const routeOf = screenModule.vaultRouteFromPath;
  assert.equal(typeof routeOf, "function", "the screen exposes the URL parser");
  assert.deepEqual(routeOf("/vault"), { variant: "vault" });
  assert.deepEqual(routeOf("/vault/all"), { variant: "list" });
  assert.deepEqual(routeOf("/vault/v-1"), { variant: "vault", vaultId: "v-1" });
  assert.deepEqual(routeOf("/vault/v-1/n-1"), { variant: "vault", vaultId: "v-1", itemId: "n-1" });
  for (const path of ["/dashboard", "/vaults", "/", "/s/x"]) assert.equal(routeOf(path), null, path);
});

test("road 1 — long dwell offline: the switcher's vault move is history and state, the router is never asked", async () => {
  reset();
  data = { ...data, vaults: [{ id: "v-1" }, { id: "v-2" }] };
  const screen = mount(() => vaultsReady());
  const [columns] = findAll(screen.output, ColumnsPart);
  assert.equal(typeof columns.props.onSelectVault, "function", "the guarded select is wired");
  columns.props.onSelectVault("v-2");
  await settle();
  assert.deepEqual(navigations, [["/vault/v-2", undefined]], "the move went through the app's own navigate");
  assert.deepEqual(router.pushes, [], "the router never moved");
  assert.deepEqual(router.replaces, []);
});

test("road 2 — a note created offline moves to it without the router", () => {
  reset();
  data = { ...data, vaults: [{ id: "v-1" }] };
  const screen = mount(() => vaultsReady());
  const [dialog] = findAll(screen.output, NewNoteDialogPart);
  assert.notEqual(dialog, undefined, "the new-note dialog is mounted");
  dialog.props.onCreated("n-9");
  screen.render();
  assert.deepEqual(navigations, [["/vault/v-1/n-9", undefined]], "the created note opened in the app");
  assert.deepEqual(router.pushes, [], "the router never moved");
});

test("road 3 — an offline conflict copy: its links move in the app, the router is never asked", () => {
  reset();
  const out = mount(() =>
    VaultNotePane({
      vaultId: "v-1",
      note: null,
      noteMissing: false,
      client: null,
      itemId: "n-1",
      copies: [{ id: "copy-1", title: "The copy", path: null }],
      onNavigate,
    }),
  ).output;
  const links = findAll(out, Link);
  const back = links.find((one) => one.props.href === "/vault/v-1");
  const copy = links.find((one) => one.props.href === "/vault/v-1/copy-1");
  assert.notEqual(back, undefined, "the Back link is on the pane");
  assert.notEqual(copy, undefined, "the copy's link is on the pane");
  assert.equal(typeof back.props.onClick, "function", "the Back click is the app's own move");
  const prevented = [];
  back.props.onClick({ preventDefault: () => prevented.push("back") });
  copy.props.onClick({ preventDefault: () => prevented.push("copy") });
  assert.deepEqual(navigations, [["/vault/v-1", undefined], ["/vault/v-1/copy-1", undefined]]);
  assert.deepEqual(prevented, ["back", "copy"], "the Link's own navigation is held");
  assert.deepEqual(router.pushes, []);
});

test("road 4 — All vaults moves in the app, the router is never asked", () => {
  reset();
  const moves = [];
  const screen = mount(() =>
    VaultSwitcher({
      vaults: [{ id: "v-1" }],
      currentVaultId: "v-1",
      onSelect() {},
      onAllVaults: () => moves.push("/vault/all"),
      onNew() {},
      onRename() {},
    }),
  );
  const trigger = findAll(screen.output, "button").find((one) => one.props["aria-haspopup"] === "menu");
  assert.notEqual(trigger, undefined, "the switcher's button is on screen");
  trigger.props.onClick();
  const out = screen.render();
  const all = findAll(out, Link).find((one) => one.props.href === "/vault/all");
  assert.notEqual(all, undefined, "All vaults is on the menu");
  all.props.onClick({ preventDefault() {} });
  assert.deepEqual(moves, ["/vault/all"], "the move went through the app's own callback");
  assert.deepEqual(router.pushes, [], "the router never moved");
});

test("road 4b — with no vault at all the offline gate shows, and nothing moves", () => {
  reset();
  data = { ...data, vaults: [] };
  syncState = { kind: "offline" };
  const screen = mount(() => vaultsReady());
  assert.equal(findAll(screen.output, NotLoadedPart).length, 1, "the offline empty gate is on screen");
  assert.deepEqual(navigations, [], "no navigation happened");
  assert.deepEqual(router.pushes, [], "the router never moved");
  assert.deepEqual(router.replaces, []);
});

test("road 5 — the storage-full link offline: no dashboard navigation is offered", () => {
  reset();
  const offline = mount(() => VaultSyncStatus({ state: { kind: "storage-full" }, waiting: 2, onTryNow() {}, offline: true })).output;
  assert.equal(findAll(offline, Link).length, 0, "the dashboard link is shut offline");
  assert.match(textOf(offline), /offline/i);
  const online = mount(() => VaultSyncStatus({ state: { kind: "storage-full" }, waiting: 2, onTryNow() {} })).output;
  const [dash] = findAll(online, Link);
  assert.equal(dash.props.href, "/dashboard", "online the link stays");
});

test("road 6 — Back and Forward restore the view from the URL, the router never moves", () => {
  reset();
  const win = fakeWindow("/vault/v-1");
  globalThis.window = win;
  const screen = mount(() => VaultScreen({ variant: "vault", vaultId: "v-1" }));
  const [ready] = findAll(screen.output, ReadyPart);
  assert.equal(ready.props.itemId, null);
  assert.equal(typeof ready.props.onNavigate, "function", "the screen hands the app's own move down");
  ready.props.onNavigate("/vault/v-1/n-1");
  const [noteReady] = findAll(screen.render(), ReadyPart);
  assert.equal(noteReady.props.vaultId, "v-1");
  assert.equal(noteReady.props.itemId, "n-1", "the note view is state now");
  assert.equal(win.location.pathname, "/vault/v-1/n-1");
  win.back();
  const [backReady] = findAll(screen.render(), ReadyPart);
  assert.equal(backReady.props.itemId, null, "Back restored the vault view");
  assert.equal(win.location.pathname, "/vault/v-1");
  win.forward();
  const [fwdReady] = findAll(screen.render(), ReadyPart);
  assert.equal(fwdReady.props.itemId, "n-1", "Forward restored the note view");
  assert.deepEqual(router.pushes, [], "the router never moved");
  assert.deepEqual(router.replaces, []);
  assert.deepEqual(router.prefetches, []);
});

test("road 7 — /vault with vaults: the last vault is taken with a replace, the router is never asked", async () => {
  reset();
  data = { ...data, vaults: [{ id: "v-1" }, { id: "v-2" }] };
  lastVaultId = null;
  const picked = [];
  mount(() => vaultsReady({ vaultId: undefined, currentVaultId: null, onSelectVault: (id) => picked.push(id) }));
  await settle();
  assert.deepEqual(picked, ["v-1"]);
  assert.deepEqual(navigations, [["/vault/v-1", { replace: true }]], "the replace was the app's own move");
  assert.deepEqual(router.replaces, [], "the router never moved");
});

test("road 8 — a note row opens in the app, the Link's own navigation is held", () => {
  reset();
  const out = mount(() =>
    VaultNoteList({
      vaultId: "v-1",
      notes: [
        {
          id: "n-1",
          path: "notes/plan.md",
          title: "Plan",
          updatedAt: 0,
          marks: [],
          problems: [],
          unreadable: false,
          conflictCopy: false,
          pending: false,
          neverPush: false,
        },
      ],
      openItemId: null,
      onNavigate,
    }),
  ).output;
  const [row] = findAll(out, Link);
  assert.notEqual(row, undefined, "the row is on the list");
  assert.equal(typeof row.props.onClick, "function", "the row's click is the app's own move");
  const prevented = [];
  row.props.onClick({ preventDefault: () => prevented.push(true) });
  assert.deepEqual(navigations, [["/vault/v-1/n-1", undefined]]);
  assert.deepEqual(prevented, [true], "the Link's own navigation is held");
  assert.deepEqual(router.pushes, []);
});
