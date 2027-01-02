// T8's red side throws inside the void open; keep the process alive to see the red.
process.on("unhandledRejection", () => {});

// The trash of a vault on the web (NEX-73): the tree's Trash row, the list of
// copies, Open, Restore and Delete forever, through the real screen:
// VaultReady with its columns, tree, list, status line and note pane. The
// engine's trash rules live in sync.test.mjs; these tests hold what the
// screen does around them, and one rule of its own: Delete forever never
// talks to the server.
import { test } from "node:test";
import assert from "node:assert/strict";
import "fake-indexeddb/auto";
import { mount, standIn, settle, findAll, textOf, runHooksOf } from "../../lib/test-support/component-harness.mjs";
import { createFakeVaultServer } from "../../lib/vault/testing/fake-vault-server.ts";
import { openVaultStore } from "../../lib/vault/indexeddb-store.ts";
import { openVaultClient } from "../../lib/vault/client.ts";
import { createSyncRunner } from "../../lib/vault/sync-runner.ts";
import { registerPoke } from "./sync-poke.ts";
import { encryptItem, decryptItem } from "../../lib/crypto/item.ts";
import { b64urlEncode, b64urlDecode, concatBytes } from "../../lib/crypto/bytes.ts";

// --- the page's edges, as stand-ins -----------------------------------------

const toasts = [];
const toastOptions = [];
const router = { replaces: [], pushes: [] };
standIn("sonner", {
  toast: (message, options) => {
    toasts.push(message);
    if (options !== undefined) toastOptions.push(options);
  },
});
standIn("next/navigation", {
  useRouter: () => ({
    replace: (url) => router.replaces.push(url),
    push: (url) => router.pushes.push(url),
    back() {},
    prefetch() {},
  }),
});
standIn("next/link", {
  default: ({ href, children, ...rest }) => ({ type: "a", props: { href, children, ...rest } }),
});
standIn("@/lib/vault/app-adapters", {
  createAppVaultCrypto: () => {
    throw new Error("the test provides the crypto");
  },
  createAppSyncSession: () => {
    throw new Error("the test provides the session");
  },
});
let sync = { state: { kind: "idle" }, syncNow() {}, requestAll() {} };
standIn("@/components/vault/use-vault-sync", {
  VaultSyncProvider: ({ children }) => children,
  useVaultSync: () => sync,
});
// The dialog's opening focus, as Radix does it: the child marked autoFocus,
// else the first button. A test reads document.activeElement for it.
function focusDialog(children) {
  const buttons = [];
  const walk = (node) => {
    if (Array.isArray(node)) return void node.forEach(walk);
    if (node === null || typeof node !== "object" || !node.props) return;
    if (node.type === "button" || (typeof node.type === "function" && node.props.onClick !== undefined)) buttons.push(node);
    walk(node.props.children);
  };
  walk(children);
  globalThis.document.activeElement = buttons.find((one) => one.props.autoFocus === true) ?? buttons[0] ?? null;
}
standIn("@/components/ui/dialog", {
  Dialog: ({ children }) => children,
  DialogContent: ({ children }) => {
    focusDialog(children);
    return children;
  },
  DialogTitle: ({ children }) => children,
  DialogDescription: ({ children }) => children,
});
standIn("@/components/ui/popover", {
  Popover: ({ children }) => children,
  PopoverContent: ({ children }) => children,
  PopoverTrigger: ({ children }) => children,
});
standIn("@/components/ui/button", {
  Button: ({ children, onClick, disabled, ...rest }) => ({
    type: "button",
    props: { ...rest, onClick, disabled: disabled === true, children },
  }),
});

// --- the browser surfaces a node process does not have ----------------------

const docListeners = new Map();
const winListeners = new Map();
function track(map, type, fn) {
  (map.get(type) ?? map.set(type, []).get(type)).push(fn);
}
function untrack(map, type, fn) {
  const list = map.get(type);
  const at = list ? list.indexOf(fn) : -1;
  if (list && at !== -1) list.splice(at, 1);
}
globalThis.document = {
  visibilityState: "visible",
  addEventListener: (type, fn) => track(docListeners, type, fn),
  removeEventListener: (type, fn) => untrack(docListeners, type, fn),
};
globalThis.window = {
  addEventListener: (type, fn) => track(winListeners, type, fn),
  removeEventListener: (type, fn) => untrack(winListeners, type, fn),
  confirm: () => true,
};
runHooksOf(
  "components/vault/vault-ready.tsx",
  "components/vault/vault-columns.tsx",
  "components/vault/use-vault-export.ts",
  "components/vault/vault-trash.tsx",
  "components/vault/vault-note-pane.tsx",
  "components/vault/vault-note-delete.tsx",
  "components/vault/vault-note-editor.tsx",
  "components/vault/vault-note-list.tsx",
  "components/vault/vault-tree.tsx",
  "components/vault/vault-switcher.tsx",
  "components/vault/vault-dialogs.tsx",
  "components/vault/vault-sync-status.tsx",
  "components/vault/vault-gate-boxes.tsx",
  "components/vault/note-marks.tsx",
  "components/vault/note-reader.tsx",
  "components/vault/use-note-tree.ts",
  "components/vault/use-vault-data.ts",
  "components/app-shell/use-dismiss.ts",
  "components/app-shell/shell-skeleton.tsx",
  "components/ui/button.tsx",
  "components/team/settings-row.tsx",
);
const { VaultReady } = await import("./vault-ready.tsx");
const { Button } = await import("@/components/ui/button");
const { Dialog, DialogContent } = await import("@/components/ui/dialog");

// --- a small tree renderer --------------------------------------------------

/** The components whose own output the tests read. Each keeps its own hooks. */
const EXPANDED = new Set([
  "VaultColumns", "VaultTree", "VaultNoteList", "VaultSyncStatus", "VaultNotePane",
  "VaultNoteDelete", "VaultNoteEditor", "MarkBanner", "MarkIcon", "VaultTrash",
]);

function renderTree(run) {
  const instances = new Map();
  const root = mount(run);
  const tree = { output: null };
  const expand = (node, path, seen) => {
    if (Array.isArray(node)) return node.map((child, index) => expand(child, `${path}.${index}`, seen));
    if (!node || typeof node !== "object" || !node.props) return node;
    if (node.type === Dialog && node.props.open === false) return null;
    if (typeof node.type === "function" && EXPANDED.has(node.type.name)) {
      const key = `${path}/${node.type.name}:${node.key ?? ""}`;
      let instance = instances.get(key);
      if (instance === undefined) {
        const holder = { props: node.props };
        instance = { holder, mounted: mount(() => node.type(holder.props)) };
        instances.set(key, instance);
      } else {
        instance.holder.props = node.props;
        instance.mounted.render();
      }
      seen.add(key);
      return { type: node.type, props: { ...node.props, children: expand(instance.mounted.output, key, seen) } };
    }
    return { type: node.type, props: { ...node.props, children: expand(node.props.children, `${path}.c`, seen) } };
  };
  tree.render = () => {
    const seen = new Set();
    root.render();
    tree.output = expand(root.output, "root", seen);
    // A component that left the screen runs its effect cleanups, as React does.
    for (const [key, instance] of instances) {
      if (seen.has(key)) continue;
      instance.mounted.unmount();
      instances.delete(key);
    }
    return tree.output;
  };
  tree.unmount = () => {
    for (const instance of instances.values()) instance.mounted.unmount();
    instances.clear();
    root.unmount();
  };
  tree.render();
  return tree;
}

// --- the world --------------------------------------------------------------

function makeCrypto() {
  return {
    async seal(plaintext, meta) {
      const { container, dataKey } = await encryptItem(plaintext, meta);
      return { blob: container, dekWrapped: b64urlEncode(concatBytes(dataKey, new Uint8Array(28))) };
    },
    async open(blob, dekWrapped) {
      const dataKey = b64urlDecode(dekWrapped).slice(0, 32);
      return decryptItem(blob, dataKey);
    },
  };
}

function fakeSession(uid) {
  const account = { user: 1, startedUid: uid };
  return {
    account,
    unlocked: true,
    capture() {
      return account;
    },
    assert(guard) {
      if (guard !== account) throw new Error("the account moved");
    },
    isUnlocked() {
      return this.unlocked;
    },
  };
}

/** A client of one device. `net.offline` cuts its network; every request lands in `fetches`. */
async function makeClient(server, uid) {
  const net = { offline: false };
  const fetches = [];
  const client = await openVaultClient({
    uid,
    currentUid: () => uid,
    store: await openVaultStore(uid),
    fetchFn: async (path, init) => {
      fetches.push(path);
      if (net.offline) throw new TypeError("fetch failed");
      return server.fetch(path, init);
    },
    crypto: makeCrypto(),
    session: fakeSession(uid),
    timeoutMs: 5000,
  });
  return { client, net, fetches };
}

const SEED_TEXT = "---\npath: plan.md\ndx-save-count: 1\n---\nBody.\n";
const encoder = new TextEncoder();

async function makeWorld(uid) {
  const server = createFakeVaultServer({ now: () => 1_000_000, writesPerMinute: Infinity });
  const { client, net, fetches } = await makeClient(server, uid);
  const vaultId = (await client.engine.createVault(null)).value.id;
  const id = (await client.engine.createNote(vaultId, SEED_TEXT)).value.id;
  assert.ok((await client.engine.syncVault(vaultId)).ok, "the seed sync failed");
  return { server, client, net, fetches, vaultId, id, uid, crypto: makeCrypto() };
}

/**
 * Puts a copy straight into the store's trash, sealed like the engine seals
 * one: meta v 1, the item's id, a markdown mime, kind text. A copy of the
 * seeded note (`itemId: world.id`) rides the restore roads against the live
 * note; a copy of a stranger id rides the "restored" road.
 */
async function seedTrash(world, { path, text, itemId = globalThis.crypto.randomUUID(), count = 1, label, dekWrapped = undefined, deletedAt = 900_000 }) {
  const sealed = dekWrapped === undefined
    ? await world.crypto.seal(encoder.encode(text), { v: 1, id: itemId, name: path, mime: "text/markdown", kind: "text" })
    : { blob: encoder.encode(text), dekWrapped };
  const entry = {
    entryId: globalThis.crypto.randomUUID(),
    vaultId: world.vaultId,
    itemId,
    blob: sealed.blob,
    dekWrapped: sealed.dekWrapped,
    count,
    deletedAt,
    tombstoneRevision: 1,
  };
  if (label !== undefined) entry.label = label;
  await world.client.store.commit({ vaultId: world.vaultId, trash: [entry] });
  return entry;
}

const trashIds = async (world) => (await world.client.store.listTrashInfo(world.vaultId)).map((one) => one.entryId);

/**
 * Real deletes, pushed: their copies carry real server tombstones, so the
 * sync's pulls keep them — unlike a copy written straight into the store,
 * which a full pull drops as stale. The paths delete in order, so the LAST
 * path's copy is the newest and sorts first.
 */
async function seedRealTrash(world, paths) {
  const ids = [];
  for (const one of paths) {
    // A path, or [path, body]: the front matter carries the path, the body rides after it.
    const [path, body] = Array.isArray(one) ? one : [one, undefined];
    ids.push((await world.client.engine.deleteNote(world.vaultId, (await world.client.engine.createNote(world.vaultId, seedText(path, body))).value.id)).value.trashEntryId);
  }
  assert.ok((await world.client.engine.syncVault(world.vaultId)).ok, "the deletes did not push");
  return ids;
}

/** Counts the server requests each removeFromTrash call makes (the purge window, not the sync around it). */
function spyPurgeFetches(world) {
  const deltas = [];
  const real = world.client.engine.removeFromTrash.bind(world.client.engine);
  world.client.engine.removeFromTrash = async (...args) => {
    const start = world.fetches.length;
    const result = await real(...args);
    deltas.push(world.fetches.length - start);
    return result;
  };
  return deltas;
}

// A bounded wait for async outcomes (CI is slower than a dev laptop).
const until = async (fn, ms = 4000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return fn();
};

/** The real vault screen on one open note, with the tree reachable. */
async function openScreen(world) {
  const state = { itemId: world.id, reloadKey: 0 };
  const reload = () => {
    state.reloadKey += 1;
  };
  const runner = createSyncRunner({
    syncVaultList: async () => {
      const listed = await world.client.engine.syncVaultList();
      if (!listed.ok) return listed;
      const vaults = await world.client.store.listVaults();
      return { ok: true, value: vaults.map((vault) => vault.id) };
    },
    syncVault: (vaultId) => world.client.engine.syncVault(vaultId),
    onState: (next) => {
      if (next.kind === "synced") reload();
    },
  });
  const unregisterPoke = registerPoke(world.client, (vaultId) => runner.request(vaultId));
  sync = {
    get state() {
      return runner.state();
    },
    syncNow: () => runner.syncNow(),
    requestAll: () => runner.request(null),
  };
  router.replaces.length = 0;
  toasts.length = 0;
  toastOptions.length = 0;
  const screen = renderTree(() =>
    VaultReady({
      variant: "vault",
      vaultId: world.vaultId,
      itemId: state.itemId,
      uid: world.uid,
      client: world.client,
      currentVaultId: world.vaultId,
      onSelectVault() {},
      reload,
      reloadKey: state.reloadKey,
      onRetry() {},
      onNavigate: (href, opts) => (opts?.replace ? router.replaces : router.pushes).push(href),
    }),
  );
  const render = () => {
    screen.render();
  };
  const see = async (fn, message) => {
    const ok = await until(async () => {
      render();
      await settle();
      return fn();
    });
    assert.equal(ok, true, `${message} — on screen: ${textOf(screen.output).slice(0, 400)}`);
  };
  const rowsByData = () => {
    const found = [];
    const walk = (node) => {
      if (Array.isArray(node)) return void node.forEach(walk);
      if (node === null || typeof node !== "object" || !node.props) return;
      if (typeof node.props["data-row"] === "string") found.push(node);
      walk(node.props.children);
    };
    walk(screen.output);
    return found;
  };
  const pickFolder = async (key) => {
    await see(() => rowsByData().some((one) => one.props["data-row"] === key), `no ${key} row in the tree`);
    rowsByData().find((one) => one.props["data-row"] === key).props.onClick();
    render();
  };
  const buttons = () => findAll(screen.output, Button);
  const button = (label) => buttons().find((one) => textOf(one).trim() === label);
  const buttonNth = (label, index) => buttons().filter((one) => textOf(one).trim() === label)[index];
  const shows = (words) => textOf(screen.output).includes(words);
  const press = async (label) => {
    await see(() => button(label) !== undefined && !button(label).props.disabled, `no ${label} button to press`);
    button(label).props.onClick();
    render();
  };
  const pressNth = async (label, index) => {
    await see(() => buttonNth(label, index) !== undefined && !buttonNth(label, index).props.disabled, `no ${label} button #${index}`);
    buttonNth(label, index).props.onClick();
    render();
  };
  // The confirm's own buttons: several rows carry a "Delete forever" too, so
  // the press is scoped to the dialog that asks the question.
  const confirmButtons = () => {
    let dialog = null;
    const find = (node) => {
      if (Array.isArray(node)) return void node.forEach(find);
      if (dialog !== null || node === null || typeof node !== "object" || !node.props) return;
      if (node.type === DialogContent && textOf(node).includes("Delete this copy?")) {
        dialog = node;
        return;
      }
      find(node.props.children);
    };
    find(screen.output);
    if (dialog === null) return [];
    const out = [];
    const walk = (node) => {
      if (Array.isArray(node)) return void node.forEach(walk);
      if (node === null || typeof node !== "object" || !node.props) return;
      if (node.type === Button) out.push(node);
      walk(node.props.children);
    };
    walk(dialog.props.children);
    return out;
  };
  const pressInConfirm = async (label) => {
    await see(() => confirmButtons().some((one) => textOf(one).trim() === label && !one.props.disabled), `no ${label} in the confirm`);
    confirmButtons().find((one) => textOf(one).trim() === label).props.onClick();
    render();
  };
  const refresh = async () => {
    reload();
    for (let round = 0; round < 40; round += 1) {
      render();
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };
  /** Settles the runner until one flush brings no fetch: the vault chain is quiet. */
  const drain = async () => {
    for (let round = 0; round < 20; round += 1) {
      const before = world.fetches.length;
      await runner.flush();
      if (world.fetches.length === before) return;
    }
  };
  const done = async () => {
    unregisterPoke();
    await runner.flush();
    screen.unmount();
  };
  await see(() => button("Edit") !== undefined, "the note never showed");
  return { screen, state, see, button, buttonNth, confirmButtons, shows, press, pressNth, pressInConfirm, drain, refresh, render, pickFolder, done, runner };
}

// A dialog's opening focus, read the way the browser holds it: the content
// mounting is where Radix moves the focus, so the test mounts the found
// content (the stand-in keeps that logic) and reads document.activeElement.
function runDialogFocus(node) {
  const found = [];
  const walk = (one) => {
    if (Array.isArray(one)) return void one.forEach(walk);
    if (one === null || typeof one !== "object" || !one.props) return;
    if (one.type === DialogContent) found.push(one);
    walk(one.props.children);
  };
  walk(node);
  for (const one of found) DialogContent(one.props);
}

const OLD_TEXT = "---\npath: old.md\ndx-save-count: 3\n---\nAn older text.\n";
/** A seed text whose front matter carries the copy's own path: the views read the path from the text, not from the sealed name. */
const seedText = (path, body) => `---\npath: ${path}\ndx-save-count: 3\n---\n${body ?? "An older text.\n"}`;

// --- the trash on the screen ------------------------------------------------

test("T1: the tree's Trash row opens the list; kept-aside copies carry their badge; an empty trash says so", async () => {
  const world = await makeWorld("uid-t1");
  const ui = await openScreen(world);
  await ui.pickFolder(":trash");
  await ui.see(() => ui.shows("The trash is empty."), "no empty note for an empty trash");
  await seedTrash(world, { path: "kept/aside.md", text: seedText("kept/aside.md"), label: "kept-aside" });
  await seedTrash(world, { path: "plain.md", text: seedText("plain.md") });
  await ui.refresh();
  await ui.see(() => ui.shows("kept/aside.md"), "the kept-aside copy is missing");
  await ui.see(() => ui.shows("plain.md"), "the plain copy is missing");
  await ui.see(() => ui.shows("kept aside"), "no kept-aside badge");
  await ui.done();
});

test("T2: Open shows the copy's text read-only; a copy that does not open says so and offers no Open", async () => {
  const world = await makeWorld("uid-t2");
  const entry = await seedTrash(world, { path: "old.md", text: OLD_TEXT });
  await seedTrash(world, { path: "broken.md", text: seedText("broken.md"), dekWrapped: "!!!not-a-key!!!" });
  const ui = await openScreen(world);
  await ui.pickFolder(":trash");
  await ui.see(() => ui.shows("old.md"), "the copy is missing");
  await ui.see(() => ui.shows("does not open"), "the broken copy does not say so");
  await ui.press("Open");
  const trashedAreas = () => findAll(ui.screen.output, "textarea").filter((one) => one.props["aria-label"] === "Trashed copy");
  await ui.see(() => trashedAreas().length === 1 && trashedAreas()[0].props.value.includes("An older text."), "the copy's text did not open");
  assert.equal(trashedAreas()[0].props.readOnly, true, "a trash copy must not be editable");
  await ui.done();
  assert.ok(entry.entryId.length > 0, "sanity");
});

// The review's race, answer half: a copy read that rejects still answers —
// the panel never sits on "Opening…" forever.
test("T8: a copy read that fails still answers — the panel never sticks on Opening", async () => {
  const world = await makeWorld("uid-t8");
  await seedRealTrash(world, ["old.md"]);
  world.client.trashText = async () => {
    throw new TypeError("the copy read failed");
  };
  const ui = await openScreen(world);
  await ui.pickFolder(":trash");
  await ui.see(() => ui.shows("old.md"), "the copy is missing");
  await ui.press("Open");
  await ui.see(() => ui.shows("does not open"), "the failed read left the panel on Opening");
  await ui.done();
});

// The review's race, order half: two Opens at once and the first copy's
// answer lands last — the panel keeps the second row's text. The hand-built
// answers make both continuations fully deterministic here. Honest note:
// this harness's React stand-in swallows the stale write, so this test is
// green on the base too — it pins the contract; the red lives in the real
// browser step for QA (open A, open B, A answers last, B shows B's text).
test("T8b: the panel keeps the open row's text when an earlier Open answers last", async () => {
  const world = await makeWorld("uid-t8b");
  // old.md deletes first, plain.md second: plain.md is the newest and sorts first.
  await seedRealTrash(world, [["old.md", "Older text.\n"], ["plain.md", "Plain text.\n"]]);
  const ui = await openScreen(world);
  await ui.pickFolder(":trash");
  const trashed = () => findAll(ui.screen.output, "textarea").filter((one) => one.props["aria-label"] === "Trashed copy");
  // Each row's entry id, by the copy's own body: the ids are random, the
  // bodies are not. Then hand-built answers the test resolves itself — no
  // real read racing the harness, the two continuations fully under control.
  const ids = await trashIds(world);
  const idByBody = {};
  for (const entryId of ids) {
    const entry = await world.client.store.getTrash(world.vaultId, entryId);
    const opened = await world.crypto.open(entry.blob, entry.dekWrapped);
    const text = new TextDecoder().decode(opened.plaintext);
    if (text.includes("Plain text.")) idByBody.Plain = entryId;
    if (text.includes("Older text.")) idByBody.Older = entryId;
  }
  assert.notEqual(idByBody.Plain, undefined, "the plain copy is not seeded");
  assert.notEqual(idByBody.Older, undefined, "the older copy is not seeded");
  const gate = {};
  for (const [words, entryId] of [["Plain text.", idByBody.Plain], ["Older text.", idByBody.Older]]) {
    const { promise, resolve } = Promise.withResolvers();
    gate[words] = {
      resolve: () => resolve({ ok: true, value: { entryId, itemId: entryId, text: `---\npath: x.md\ndx-save-count: 3\n---\n${words}\n`, path: "x.md", title: "x", unreadable: false } }),
      promise,
    };
  }
  world.client.trashText = (vaultId, entryId) => (entryId === idByBody.Plain ? gate["Plain text."].promise : gate["Older text."].promise);
  await ui.press("Open"); // row 0: plain.md (the newest copy sorts first)
  await ui.press("Open"); // row 1: old.md — the only button still labelled Open
  gate["Older text."].resolve();
  await ui.see(() => trashed().length === 1 && trashed()[0].props.value.includes("Older text."), "the second row did not show its own text");
  gate["Plain text."].resolve();
  await ui.see(() => trashed().length === 1 && trashed()[0].props.value.includes("Older text."), "the first copy's late answer replaced the second row's text");
  await ui.done();
});

// The review's P2, empty road: the trash was open and empty, then the read
// fails — an empty screen must not read as "gone for good".
test("T11: a failed read over an empty trash shows the error, never 'The trash is empty.'", async () => {
  const world = await makeWorld("uid-t11");
  const real = world.client.trashViews.bind(world.client);
  const ui = await openScreen(world);
  await ui.pickFolder(":trash");
  // The trash really is empty first: the honest empty state shows.
  await ui.see(() => ui.shows("The trash is empty."), "the empty state did not show");
  // Then a note lands in the trash (the count changes, the screen re-reads)
  // and that read fails: the same screen must not keep saying empty.
  world.client.trashViews = async () => {
    throw new TypeError("the trash read failed");
  };
  await seedRealTrash(world, ["old.md"]);
  await ui.refresh();
  await ui.see(() => ui.shows("Try again"), "no error box on the failed read");
  assert.equal(ui.shows("The trash is empty."), false, "an empty trash over a failed read");
  world.client.trashViews = real;
  await ui.press("Try again");
  await ui.see(() => ui.shows("old.md"), "Try again did not bring the copy back");
  await ui.done();
});

// The review's P2, kept-rows road: rows on screen, then the read fails — the
// rows stay and the banner carries its own Try again.
test("T12: a failed read over a loaded trash keeps the rows and the banner carries a Try again", async () => {
  const world = await makeWorld("uid-t12");
  await seedRealTrash(world, ["old.md"]);
  const ui = await openScreen(world);
  await ui.pickFolder(":trash");
  await ui.see(() => ui.shows("old.md"), "the copy is missing");
  const real = world.client.trashViews.bind(world.client);
  world.client.trashViews = async () => {
    throw new TypeError("the trash read failed");
  };
  // Another copy lands in the trash (the count changes, the screen re-reads)
  // and that read fails: the rows stay and the banner says so.
  await seedRealTrash(world, ["kept.md"]);
  await ui.refresh();
  await ui.see(() => ui.shows("old.md"), "the rows did not stay");
  await ui.see(() => ui.shows("A read failed just now"), "no banner");
  assert.notEqual(findAll(ui.screen.output, Button).find((one) => textOf(one).trim() === "Try again"), undefined, "no Try again on the banner");
  assert.equal(ui.shows("The trash is empty."), false, "a kept-rows failure looks empty");
  world.client.trashViews = real;
  await ui.done();
});

// The review's wrong-empty: a trash read that fails is not an empty trash.
// The review's CI finding (run 53177730392): the row must leave the screen
// when the purge answers, not when the reload that follows lands — on a full
// trash the reload is thrown away when the count changes and a second full
// read has to finish first. The reads are held below: the row leaves on the
// purge's own answer alone.
test("T13: a purge takes its row off the screen at once, even when the reload is held", async () => {
  const world = await makeWorld("uid-t13");
  await seedRealTrash(world, ["gone.md", "kept.md"]);
  const ui = await openScreen(world);
  await ui.pickFolder(":trash");
  await ui.see(() => ui.shows("kept.md"), "the seeded rows are missing");
  const real = world.client.trashViews.bind(world.client);
  let releaseHeld = () => {};
  world.client.trashViews = async (vaultId) => {
    const result = await real(vaultId);
    await new Promise((resolve) => {
      releaseHeld = resolve;
    });
    return result;
  };
  await ui.pressNth("Delete forever", 0);
  await ui.pressInConfirm("Delete forever");
  await ui.see(() => !ui.shows("kept.md") && ui.shows("gone.md"), "the purged row stayed while the reload was held");
  releaseHeld();
  world.client.trashViews = real;
  await ui.done();
});

test("T9: a trash read that fails says so with a Try again, never 'The trash is empty.'", async () => {
  const world = await makeWorld("uid-t9");
  await seedRealTrash(world, ["old.md"]);
  const real = world.client.trashViews.bind(world.client);
  world.client.trashViews = async () => {
    throw new TypeError("the trash read failed");
  };
  const ui = await openScreen(world);
  await ui.pickFolder(":trash");
  await ui.see(() => ui.shows("Try again") && ui.shows("could not be read") && ui.shows("were not changed"), "no error with a Try again after a failed read");
  assert.equal(ui.shows("The trash is empty."), false, "a failed read looks like an empty trash");
  // The read works again: Try again brings the rows back.
  world.client.trashViews = real;
  await ui.press("Try again");
  await ui.see(() => ui.shows("old.md"), "Try again did not bring the rows back");
  await ui.done();
});

test("T3: Restore brings a stranger copy back as a note, says so, and the note is back", async () => {
  const world = await makeWorld("uid-t3");
  const entry = await seedTrash(world, { path: "old.md", text: OLD_TEXT });
  const ui = await openScreen(world);
  await ui.pickFolder(":trash");
  const restores = [];
  const real = world.client.engine.restoreFromTrash.bind(world.client.engine);
  world.client.engine.restoreFromTrash = (vaultId, entryId) => {
    restores.push(entryId);
    return real(vaultId, entryId);
  };
  await ui.press("Restore");
  await ui.see(() => toasts.some((one) => one.includes("old.md")), `the restored toast (got ${JSON.stringify(toasts)})`);
  assert.deepEqual(restores, [entry.entryId], "Restore used another entry's id");
  await ui.refresh();
  // The restored note is back: the tree counts it, the store holds its text.
  await ui.see(() => ui.shows("All notes2"), "the restored note is not in the list");
  const text = await world.client.noteText(world.vaultId, entry.itemId);
  assert.ok(text.ok && !("code" in text.value) && text.value.text.includes("An older text."), "the text came back wrong");
  await ui.done();
});

test("T4: Restore answers in words per kind — already there, conflict copy, cancelled", async () => {
  // already-there: the copy's text is the live note's text.
  const world = await makeWorld("uid-t4a");
  await seedTrash(world, { path: "plan.md", text: SEED_TEXT, itemId: world.id });
  const ui = await openScreen(world);
  await ui.pickFolder(":trash");
  await ui.press("Restore");
  await ui.see(() => toasts.some((one) => one.includes("already")), `the already-there toast (got ${JSON.stringify(toasts)})`);
  await ui.done();

  // conflict-copy: the live note differs; the copy comes back as a copy of it.
  const world2 = await makeWorld("uid-t4b");
  await seedTrash(world2, { path: "plan.md", text: OLD_TEXT, itemId: world2.id, count: 2 });
  const ui2 = await openScreen(world2);
  await ui2.pickFolder(":trash");
  await ui2.press("Restore");
  await ui2.see(() => toasts.some((one) => one.includes("conflict copy")), `the conflict-copy toast (got ${JSON.stringify(toasts)})`);
  await ui2.refresh();
  await ui2.see(() => ui2.shows("conflict copy"), "the copy is not in the list");
  await ui2.done();

  // cancelled: the entry belongs to this device's own waiting delete.
  const world3 = await makeWorld("uid-t4c");
  world3.net.offline = true;
  const ui3 = await openScreen(world3);
  await ui3.press("Delete");
  await ui3.press("Delete note");
  await ui3.see(() => ui3.shows("No notes yet"), "the note left the list");
  await ui3.pickFolder(":trash");
  await ui3.press("Restore");
  await ui3.see(() => toasts.some((one) => one.includes("taken back")), `the cancelled toast (got ${JSON.stringify(toasts)})`);
  await ui3.refresh();
  await ui3.see(() => ui3.shows("plan.md"), "the note did not come back");
  const here = await world3.client.store.getItem(world3.vaultId, world3.id);
  assert.equal(here.pendingDelete, null, "the waiting delete is not cancelled");
  await ui3.done();
});

// Kaito's limit A: the purge itself is local only — the request log gains
// nothing, whatever the confirm destroys.
test("T5: Delete forever asks, opens on Cancel, purges exactly that copy and sends nothing", async () => {
  const world = await makeWorld("uid-t5");
  await seedRealTrash(world, ["kept.md", "old.md"]);
  const ui = await openScreen(world);
  await ui.pickFolder(":trash");
  await ui.see(() => ui.shows("old.md"), "the copy is missing");
  const purgeFetches = spyPurgeFetches(world);
  await ui.drain();
  await ui.pressNth("Delete forever", 0);
  await ui.see(() => ui.shows("Delete this copy?"), "the confirm question is missing");
  runDialogFocus(ui.screen.output);
  const focused = globalThis.document.activeElement?.props?.children;
  assert.equal(focused, "Cancel", `the confirm opened on ${JSON.stringify(focused)}`);
  const deleteButton = ui.confirmButtons().find((one) => textOf(one).trim() === "Delete forever");
  assert.notEqual(deleteButton, undefined, "no confirm button");
  assert.notEqual(deleteButton.props.autoFocus, true, "the purge button takes the opening focus");
  await ui.pressInConfirm("Cancel");
  await ui.see(() => !ui.shows("Delete this copy?"), "Cancel did not close the confirm");
  const idsBefore = await trashIds(world);
  await ui.pressNth("Delete forever", 0);
  await ui.pressInConfirm("Delete forever");
  await ui.see(() => toasts.some((one) => one.includes("deleted for good")), `the purged toast (got ${JSON.stringify(toasts)})`);
  await ui.see(() => !ui.shows("old.md"), "the purged row stayed");
  const idsAfter = await trashIds(world);
  assert.equal(idsAfter.length, idsBefore.length - 1, "the purge did not remove exactly one copy");
  assert.notEqual(idsBefore.find((one) => !idsAfter.includes(one)), undefined, "nothing was removed");
  assert.deepEqual(purgeFetches, [0], `the purge talked to the server (${JSON.stringify(purgeFetches)})`);
  await ui.done();
});

test("T6: a copy that does not open refuses Restore with its own words, and Delete forever still works on it", async () => {
  const world = await makeWorld("uid-t6");
  const ids = await seedRealTrash(world, ["broken.md"]);
  // The copy's key breaks after the delete: the container no longer opens.
  const entry = await world.client.store.getTrash(world.vaultId, ids[0]);
  await world.client.store.commit({ vaultId: world.vaultId, trash: [{ ...entry, dekWrapped: "!!!not-a-key!!!" }] });
  const ui = await openScreen(world);
  await ui.pickFolder(":trash");
  await ui.see(() => ui.shows("Could not be opened"), "the broken copy is missing");
  await ui.press("Restore");
  await ui.see(() => toasts.some((one) => one.includes("does not open")), `the refused toast (got ${JSON.stringify(toasts)})`);
  const purgeFetches = spyPurgeFetches(world);
  await ui.drain();
  await ui.press("Delete forever");
  await ui.pressInConfirm("Delete forever");
  await ui.see(async () => JSON.stringify(await trashIds(world)) === JSON.stringify([]), "the broken copy survived the purge");
  assert.deepEqual(purgeFetches, [0], `the purge of a broken copy talked to the server (${JSON.stringify(purgeFetches)})`);
  await ui.done();
});

// The done_when's full-trash line: with the bound reached, Restore works, the
// purge makes room, and a delete that was refused before now goes through.
test("T7: a full trash — Restore works, one purge makes room, and the refused delete goes through", async () => {
  const world = await makeWorld("uid-t7");
  // A full trash of real deletes: 999 fillers and the rescue copy, all pushed,
  // so the pulls keep them. The rescue deletes last: its copy sorts first.
  const ids = [];
  for (let index = 0; index < 999; index += 1) {
    ids.push((await world.client.engine.createNote(world.vaultId, seedText(`fill/${index}.md`, "Filler.\n"))).value.id);
  }
  assert.ok((await world.client.engine.syncVault(world.vaultId)).ok, "the filler push failed");
  for (const id of ids) {
    const result = await world.client.engine.deleteNote(world.vaultId, id);
    assert.ok(result.ok && result.value.trashEntryId !== null, "a filler delete failed");
  }
  const rescueId = (await world.client.engine.createNote(world.vaultId, seedText("rescue.md"))).value.id;
  assert.ok((await world.client.engine.syncVault(world.vaultId)).ok, "the rescue push failed");
  const rescueDelete = await world.client.engine.deleteNote(world.vaultId, rescueId);
  assert.ok(rescueDelete.ok && rescueDelete.value.trashEntryId !== null, "the rescue delete failed");
  assert.ok((await world.client.engine.syncVault(world.vaultId)).ok, "the tombstone push failed");
  assert.equal((await world.client.store.listTrashInfo(world.vaultId)).length, 1000, "the seeding did not fill the trash");
  const ui = await openScreen(world);
  await ui.pickFolder(":trash");
  await ui.see(() => ui.shows("rescue.md"), "the restorable copy is missing");
  await ui.press("Restore");
  await ui.see(() => toasts.some((one) => one.includes("rescue.md")), `the restore in a full trash (got ${JSON.stringify(toasts)})`);
  const purgeFetches = spyPurgeFetches(world);
  await ui.drain();
  await ui.pressNth("Delete forever", 0);
  await ui.pressInConfirm("Delete forever");
  await ui.see(async () => (await world.client.store.listTrashInfo(world.vaultId)).length === 999, "the purge did not make room");
  await ui.see(() => !ui.shows("rescue.md"), "the purged row stayed");
  assert.deepEqual(purgeFetches, [0], `the purge talked to the server (${JSON.stringify(purgeFetches)})`);
  await ui.refresh();
  await ui.pickFolder(":all");
  await ui.press("Delete");
  await ui.press("Delete note");
  // The restored rescue note is a note again and stays; plan.md is the one that left.
  await ui.see(() => !ui.shows("plan.md"), "the note did not leave the list");
  await ui.see(() => ui.shows("Trash1000"), "the trash count did not come back to 1000");
  await ui.done();
});
