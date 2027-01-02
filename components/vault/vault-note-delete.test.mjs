// D33's red side throws inside the void undo; keep the process alive to see the red.
process.on("unhandledRejection", () => {});

// Delete a note on the web (NEX-68), through the real screen: VaultReady with
// its columns, list, tree, status line, note pane and editor. The engine's
// delete rules live in sync.test.mjs; these tests hold what the screen does
// around them.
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
standIn("@/components/ui/dialog", {
  Dialog: ({ children }) => children,
  DialogContent: ({ children }) => children,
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
const fire = (map, type) => {
  for (const fn of [...(map.get(type) ?? [])]) fn({});
};

runHooksOf(
  "components/vault/vault-ready.tsx",
  "components/vault/vault-columns.tsx",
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
  "components/vault/use-vault-export.ts",
  "components/app-shell/use-dismiss.ts",
  "components/app-shell/shell-skeleton.tsx",
  "components/ui/button.tsx",
  "components/team/settings-row.tsx",
);
const { VaultReady } = await import("./vault-ready.tsx");
const { Button } = await import("@/components/ui/button");
const { Dialog } = await import("@/components/ui/dialog");
const { VaultNotePane } = await import("./vault-note-pane.tsx");

// --- a small tree renderer --------------------------------------------------

/** The components whose own output the tests read. Each keeps its own hooks. */
const EXPANDED = new Set([
  "VaultColumns", "VaultTree", "VaultNoteList", "VaultSyncStatus", "VaultNotePane",
  "VaultNoteDelete", "VaultNoteEditor", "MarkBanner", "MarkIcon",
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

/** A client of one device. `net.offline` cuts its network. */
async function makeClient(server, uid) {
  const net = { offline: false };
  const client = await openVaultClient({
    uid,
    currentUid: () => uid,
    store: await openVaultStore(uid),
    fetchFn: async (path, init) => {
      if (net.offline) throw new TypeError("fetch failed");
      return server.fetch(path, init);
    },
    crypto: makeCrypto(),
    session: fakeSession(uid),
    timeoutMs: 5000,
  });
  return { client, net };
}

const SEED_TEXT = "---\npath: plan.md\ndx-save-count: 1\n---\nBody.\n";

async function makeWorld(uid) {
  const server = createFakeVaultServer({ now: () => 1_000_000, writesPerMinute: Infinity });
  const { client, net } = await makeClient(server, uid);
  const vaultId = (await client.engine.createVault(null)).value.id;
  const id = (await client.engine.createNote(vaultId, SEED_TEXT)).value.id;
  assert.ok((await client.engine.syncVault(vaultId)).ok, "the seed sync failed");
  return { server, client, net, vaultId, id, uid, crypto: makeCrypto() };
}

/** Another device of the same account: its own store, pulled up to date. */
async function otherDevice(world) {
  const { client } = await makeClient(world.server, `${world.uid}-device2`);
  assert.ok((await client.engine.syncVaultList()).ok);
  assert.ok((await client.engine.syncVault(world.vaultId)).ok);
  return client;
}

/** Another tab of the same device: the same store. */
async function otherTab(world) {
  return (await makeClient(world.server, world.uid)).client;
}

async function deleteOn(client, world, { push }) {
  assert.ok((await client.engine.deleteNote(world.vaultId, world.id)).ok, "the other delete failed");
  if (push) assert.ok((await client.engine.syncVault(world.vaultId)).ok, "the other sync failed");
}

const textsIn = async (world, containers) => {
  const out = [];
  for (const one of containers) {
    const opened = await world.crypto.open(one.blob, one.dekWrapped);
    out.push(new TextDecoder().decode(opened.plaintext));
  }
  return out;
};
const trashTexts = async (world) => {
  const infos = await world.client.store.listTrashInfo(world.vaultId);
  const entries = [];
  for (const info of infos) entries.push(await world.client.store.getTrash(world.vaultId, info.entryId));
  return textsIn(world, entries);
};
const record = (world) => world.client.store.getItem(world.vaultId, world.id);
/** Deleted on this device: a delete that waits, or the tombstone it became. */
const isDeletedHere = async (world) => {
  const here = await record(world);
  return here.pendingDelete !== null || here.server.deleted === true;
};
const serverRow = (world) => world.server.state().get(world.vaultId).items.get(world.id);

// A bounded wait for async outcomes (CI is slower than a dev laptop).
const until = async (fn, ms = 4000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return fn();
};

/** The real vault screen; with `itemId` null it opens on the list alone. */
async function openScreen(world, itemId = world.id) {
  const state = { itemId, reloadKey: 0 };
  const reload = () => {
    state.reloadKey += 1;
  };
  const runner = createSyncRunner({
    // As the app's sync hook does: after the list sync, the ids this device has.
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
  // The provider's fix N-1 registration, mirrored on the test's runner: the
  // delete's poke must reach THIS runner, as the real provider's does.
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
    // The app's router: after a delete the URL names the vault alone.
    if (router.replaces.at(-1) === `/vault/${world.vaultId}`) state.itemId = null;
  };
  const see = async (fn, message) => {
    const ok = await until(async () => {
      render();
      await settle();
      return fn();
    });
    assert.equal(ok, true, `${message} — on screen: ${textOf(screen.output)}`);
  };
  const buttons = () => findAll(screen.output, Button);
  const button = (label) => buttons().find((one) => textOf(one).trim() === label);
  const shows = (words) => textOf(screen.output).includes(words);
  const areas = () => findAll(screen.output, "textarea");
  const press = async (label) => {
    await see(() => button(label) !== undefined && !button(label).props.disabled, `no ${label} button to press`);
    button(label).props.onClick();
    render();
  };
  const type = async (value) => {
    await see(() => areas().length === 1, "no editor to type in");
    areas()[0].props.onChange({ target: { value } });
    render();
    render();
  };
  /** What the vault sync does when it pulls: the screen reads again. */
  const refresh = async () => {
    reload();
    for (let round = 0; round < 40; round += 1) {
      render();
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };
  const pull = async () => {
    assert.ok((await world.client.engine.syncVault(world.vaultId)).ok, "the pull failed");
    await refresh();
  };
  const remove = async () => {
    await press("Delete");
    await press("Delete note");
  };
  /** Back out of the vault section: the provider unmounts, its runner dies. */
  const leaveVault = () => {
    unregisterPoke();
    runner.dispose();
  };
  const done = async () => {
    unregisterPoke();
    await runner.flush();
    screen.unmount();
  };
  if (itemId !== null) await see(() => button("Edit") !== undefined, "the note never showed");
  return { screen, state, see, button, shows, areas, press, type, render, refresh, pull, remove, done, runner, leaveVault };
}

const QUESTION = "Delete this note? A copy stays in the trash on this device for 30 days. If you shared the note with people, their access ends when the delete reaches the server, and restoring the note does not give it back.";
const UNSAVED = "Your unsaved changes are saved into that copy first.";
const DELETED = "This note was deleted.";
const BROUGHT_BACK = "This note was deleted somewhere else. Your unsaved text brought it back.";
const FULL = "Not deleted. The trash on this device could not take a copy (it may be full). The note is still here.";
const UNREADABLE = "Not deleted. A version of this note on this device does not open, so it cannot be copied to the trash. The note is still here.";
const SECOND_TEXT = "---\npath: plan.md\ndx-save-count: 2\n---\nEdited after the delete.\n";

/** How often the note is saved from here on. */
function watchSaves(world) {
  const saves = [];
  const real = world.client.engine.saveNote.bind(world.client.engine);
  world.client.engine.saveNote = (...args) => {
    saves.push(args[2]);
    return real(...args);
  };
  return saves;
}

// --- delete from the screen -------------------------------------------------

test("D1: Delete asks first; Cancel keeps the note; the confirm deletes it, counts one trash copy and leaves the list", async () => {
  const world = await makeWorld("uid-d1");
  const ui = await openScreen(world);
  await ui.see(() => ui.shows("Trash0"), "the trash count at the start");

  await ui.press("Delete");
  await ui.see(() => ui.shows(QUESTION), "the confirm question");
  assert.equal(ui.shows(UNSAVED), false);
  await ui.press("Cancel");
  await ui.see(() => !ui.shows(QUESTION), "the question closes");
  assert.equal((await record(world)).pendingDelete, null, "Cancel deletes nothing");

  await ui.remove();
  await ui.see(() => router.replaces.includes(`/vault/${world.vaultId}`), "the screen leaves the note");
  await ui.see(() => ui.shows("Trash1"), "the trash count");
  await ui.see(() => ui.shows("No notes yet"), "the note left the list");
  await ui.runner.flush();
  assert.equal(serverRow(world).deleted, true, "the delete reached the server by itself");
  await ui.done();
});

test("D2: unsaved text goes into the trash copy, and the count is read again: two copies", async () => {
  const world = await makeWorld("uid-d2");
  const ui = await openScreen(world);
  await ui.press("Edit");
  await ui.type("Not saved yet.\n");

  await ui.press("Delete");
  await ui.see(() => ui.shows(QUESTION) && ui.shows(UNSAVED), "the question names the unsaved text");
  await ui.press("Delete note");
  await ui.see(() => ui.shows("Trash2"), "two trash copies: the typed text and the synced version");
  const texts = await trashTexts(world);
  assert.equal(texts.some((text) => text.includes("Not saved yet.")), true, "the typed text is in the trash");
  assert.equal(texts.some((text) => text.includes("Body.")), true, "the synced version is in the trash");
  await ui.done();
});

test("D3: a save in flight finishes before the delete, and typing is locked meanwhile", async () => {
  const world = await makeWorld("uid-d3");
  const ui = await openScreen(world);
  await ui.press("Edit");
  const gate = Promise.withResolvers();
  const order = [];
  const realSave = world.client.engine.saveNote.bind(world.client.engine);
  const realDelete = world.client.engine.deleteNote.bind(world.client.engine);
  world.client.engine.saveNote = async (...args) => {
    order.push("save starts");
    await gate.promise;
    const result = await realSave(...args);
    order.push("save ends");
    return result;
  };
  world.client.engine.deleteNote = (...args) => {
    order.push("delete");
    return realDelete(...args);
  };
  await ui.type("Typed.\n");
  await ui.press("Save");
  await ui.remove();
  await ui.see(() => ui.areas()[0]?.props.readOnly === true, "typing is locked");
  assert.deepEqual(order, ["save starts"]);
  gate.resolve();
  await ui.see(() => order.includes("delete"), "the delete runs after the save");
  assert.deepEqual(order, ["save starts", "save ends", "delete"]);
  await ui.see(() => ui.shows("Trash2"), "the saved text is in the trash");
  await ui.done();
});

test("D20: text typed while a save runs is saved on top of it before the delete, not as a copy", async () => {
  const world = await makeWorld("uid-d20");
  const ui = await openScreen(world);
  await ui.press("Edit");
  const gate = Promise.withResolvers();
  const realSave = world.client.engine.saveNote.bind(world.client.engine);
  world.client.engine.saveNote = async (...args) => {
    await gate.promise;
    return realSave(...args);
  };
  await ui.type("First.\n");
  await ui.press("Save"); // in flight
  await ui.type("First.\nSecond.\n");
  await ui.remove();
  gate.resolve();
  await ui.see(() => router.replaces.includes(`/vault/${world.vaultId}`), "the delete goes through");
  assert.equal((await world.client.store.listItems(world.vaultId)).length, 1, "no conflict copy");
  assert.equal((await trashTexts(world)).some((text) => text.includes("Second.")), true, "the last typed text is in the trash");
  await ui.done();
});

test("D4: when the unsaved text cannot be saved, nothing is deleted and the text stays", async () => {
  const world = await makeWorld("uid-d4");
  const ui = await openScreen(world);
  await ui.press("Edit");
  world.client.engine.saveNote = async () => ({ ok: false, code: "internal" });
  await ui.type("Only here.\n");
  await ui.remove();
  await ui.see(() => ui.shows("Not deleted. Your unsaved changes could not be saved. The note is still here."), "the reason");
  assert.equal((await record(world)).pendingDelete, null);
  await ui.press("Cancel");
  assert.equal(ui.areas()[0].props.value, "Only here.\n");
  assert.equal(ui.areas()[0].props.readOnly, false, "typing goes on");
  await ui.done();
});

test("D5: when the save of the unsaved text makes a conflict copy, nothing is deleted", async () => {
  const world = await makeWorld("uid-d5");
  const ui = await openScreen(world);
  await ui.press("Edit");
  await ui.type("Mine.\n");
  const device = await otherDevice(world);
  assert.ok((await device.engine.saveNote(world.vaultId, world.id, "---\npath: plan.md\ndx-save-count: 2\n---\nTheirs.\n")).ok);
  assert.ok((await device.engine.syncVault(world.vaultId)).ok);
  await ui.pull();
  const trashBefore = (await world.client.store.listTrashInfo(world.vaultId)).length; // the pull's own copy
  await ui.remove();
  await ui.see(() => ui.shows("Not deleted. This note changed on another device, so your text was saved as a copy."), "the reason");
  assert.equal((await record(world)).pendingDelete, null);
  assert.equal((await world.client.store.listItems(world.vaultId)).length, 2, "the note and the copy");
  const copy = (await world.client.store.listItems(world.vaultId)).find((one) => one.id !== world.id);
  assert.deepEqual(router.replaces, [`/vault/${world.vaultId}/${copy.id}`], "a user who stayed is moved to the copy");
  assert.equal((await world.client.store.listTrashInfo(world.vaultId)).length, trashBefore, "the delete added no trash copy");
  await ui.done();
});

test("D6: a full trash refuses the delete, says so, and the note stays", async () => {
  const world = await makeWorld("uid-d6");
  const entries = [];
  for (let i = 0; i < 1000; i += 1) {
    entries.push({ entryId: `seed-${i}`, vaultId: world.vaultId, itemId: `other-${i}`, blob: new Uint8Array(16), dekWrapped: "seed", count: 1, deletedAt: 1_000_000 - i, tombstoneRevision: null });
  }
  await world.client.store.commit({ vaultId: world.vaultId, trash: entries });
  const ui = await openScreen(world);
  await ui.remove();
  await ui.see(() => ui.shows(FULL), "the full-trash text");
  assert.equal((await record(world)).pendingDelete, null);
  assert.deepEqual(router.replaces, []);
  await ui.done();
});

test("D7: a version that does not open refuses the delete with its own text", async () => {
  const world = await makeWorld("uid-d7");
  assert.ok((await world.client.engine.saveNote(world.vaultId, world.id, "---\npath: plan.md\ndx-save-count: 2\n---\nNewer.\n")).ok);
  const held = await record(world);
  await world.client.store.commit({ vaultId: world.vaultId, items: [{ ...held, base: { blob: new Uint8Array(32), dekWrapped: held.base.dekWrapped } }] });
  const ui = await openScreen(world);
  await ui.remove();
  await ui.see(() => ui.shows(UNREADABLE), "the unreadable text");
  assert.equal(ui.shows("it may be full"), false);
  assert.equal((await record(world)).pendingDelete, null);
  await ui.done();
});

// --- the sync after the delete ----------------------------------------------

test("D8: offline, the delete is not shown as failed: the note is gone and the status line shows that it waits", async () => {
  const world = await makeWorld("uid-d8");
  const ui = await openScreen(world);
  world.net.offline = true;
  await ui.remove();
  await ui.see(() => ui.shows("Offline. 1 changes wait in this vault."), "the delete waits in the status line");
  assert.equal(ui.shows("Not deleted"), false);
  assert.equal(ui.shows("No notes yet"), true);
  assert.notEqual((await record(world)).pendingDelete, null);
  await ui.done();
});

test("D9: a sync error after the delete is the sync's message, not a failed delete", async () => {
  const world = await makeWorld("uid-d9");
  const ui = await openScreen(world);
  world.server.setFaults([{ kind: "answer", method: "DELETE", path: `/api/vaults/${world.vaultId}/items*`, status: 500, body: { code: "internal" } }]);
  await ui.remove();
  await ui.see(() => ui.shows("Sync did not finish.") && ui.shows("No notes yet"), "the sync's own message, and the note is gone");
  assert.equal(ui.shows("Not deleted"), false);
  await ui.done();
});

test("D10: another device changed the note: the delete is dropped, and the note is back in the list with the mark", async () => {
  const world = await makeWorld("uid-d10");
  const device = await otherDevice(world);
  assert.ok((await device.engine.saveNote(world.vaultId, world.id, "---\npath: plan.md\ndx-save-count: 2\n---\nTheirs.\n")).ok);
  assert.ok((await device.engine.syncVault(world.vaultId)).ok);
  const ui = await openScreen(world);
  await ui.remove();
  await ui.see(() => ui.shows("Not deleted") && ui.shows("plan.md"), "the note is back with its mark");
  assert.equal((await record(world)).pendingDelete, null);
  assert.equal(serverRow(world).deleted, false);
  await ui.done();
});

// --- deleted somewhere else -------------------------------------------------

test("D11: deleted on another device while it is read: the screen says so, with no Edit and no Delete", async () => {
  const world = await makeWorld("uid-d11");
  const ui = await openScreen(world);
  await deleteOn(await otherDevice(world), world, { push: true });
  await ui.pull();
  await ui.see(() => ui.shows(DELETED), "the deleted text");
  assert.equal(ui.button("Edit"), undefined);
  assert.equal(ui.button("Delete"), undefined);
  await ui.done();
});

for (const [name, where] of [["another device", "device"], ["another tab", "tab"]]) {
  test(`D12 (${where}): deleted in ${name} with a clean editor: it closes and never saves`, async () => {
    const world = await makeWorld(`uid-d12-${where}`);
    const ui = await openScreen(world);
    await ui.press("Edit");
    const saves = watchSaves(world);
    if (where === "device") {
      await deleteOn(await otherDevice(world), world, { push: true });
      await ui.pull();
    } else {
      await deleteOn(await otherTab(world), world, { push: false });
      await ui.refresh();
    }
    await ui.see(() => ui.shows(DELETED) && ui.areas().length === 0, "the editor closed");
    assert.equal(ui.button("Delete"), undefined);
    fire(winListeners, "pagehide");
    fire(winListeners, "popstate");
    assert.deepEqual(saves, []);
    await ui.done();
  });
}

test("D13: Save on a clean editor after a delete in another tab, before the screen read again, saves nothing", async () => {
  const world = await makeWorld("uid-d13");
  const ui = await openScreen(world);
  await ui.press("Edit");
  const saves = watchSaves(world);
  await deleteOn(await otherTab(world), world, { push: false });
  await ui.press("Save");
  await ui.see(() => ui.shows(DELETED), "the deleted text");
  assert.deepEqual(saves, []);
  assert.equal(await isDeletedHere(world), true);
  await ui.done();
});

test("D14: unsaved text brings the note back and says so; Delete again before the push moves that text to the trash", async () => {
  const world = await makeWorld("uid-d14");
  const ui = await openScreen(world);
  await ui.press("Edit");
  await ui.type("Still typing.\n");
  await deleteOn(await otherDevice(world), world, { push: true });
  await ui.pull();
  assert.equal(ui.areas()[0].props.value, "Still typing.\n", "the editor stays with the text");
  world.net.offline = true; // the push of the revival has to wait
  await ui.press("Save");
  await ui.see(() => ui.shows(BROUGHT_BACK), "the notice");
  assert.equal(ui.shows("If that delete reached the server, people you shared the note with no longer have access."), true);
  assert.equal((await record(world)).server.deleted, true, "the server state here is still the tombstone");

  await ui.press("Delete again");
  await ui.see(() => ui.shows(QUESTION), "the same question");
  await ui.press("Delete note");
  await ui.see(() => router.replaces.includes(`/vault/${world.vaultId}`), "the screen leaves the note");
  assert.equal((await record(world)).pending, null);
  assert.equal((await trashTexts(world)).some((text) => text.includes("Still typing.")), true, "the text is in the trash");
  world.net.offline = false;
  ui.runner.syncNow();
  await ui.runner.flush();
  assert.equal(serverRow(world).deleted, true);
  await ui.done();
});

test("D15: Delete again after the brought-back text was pushed deletes the live note and keeps the text in the trash", async () => {
  const world = await makeWorld("uid-d15");
  const ui = await openScreen(world);
  await ui.press("Edit");
  await ui.type("Still typing.\n");
  await deleteOn(await otherDevice(world), world, { push: true });
  await ui.pull();
  await ui.press("Save");
  await ui.see(() => ui.shows(BROUGHT_BACK), "the notice");
  await ui.see(() => serverRow(world).deleted === false, "the revival reached the server");
  await ui.runner.flush();
  await ui.refresh();
  assert.equal(ui.areas().length, 1, "the editor stays open on the note that is back");

  await ui.press("Delete again");
  await ui.press("Delete note");
  await ui.see(() => router.replaces.includes(`/vault/${world.vaultId}`), "the screen leaves the note");
  await ui.runner.flush();
  assert.equal(serverRow(world).deleted, true);
  assert.equal((await trashTexts(world)).some((text) => text.includes("Still typing.")), true, "the text is in the trash");
  await ui.done();
});

test("D16: deleted in another tab with unsaved text: the save brings the note back and says so", async () => {
  const world = await makeWorld("uid-d16");
  const ui = await openScreen(world);
  await ui.press("Edit");
  await ui.type("Still typing.\n");
  await deleteOn(await otherTab(world), world, { push: false });
  fire(winListeners, "pagehide"); // the save on hide, with no reload in between
  await ui.see(() => ui.shows(BROUGHT_BACK), "the notice");
  await ui.runner.flush();
  const kept = await record(world);
  assert.equal(kept.pendingDelete, null);
  assert.equal(kept.server.deleted, false, "the note is live");
  assert.equal((await textsIn(world, [kept.pending ?? kept.base]))[0].includes("Still typing."), true, "with the typed text");
  await ui.done();
});

test("D17: deleted in another tab when the typed text cannot land on the note: it is kept as a copy and the screen says why", async () => {
  const world = await makeWorld("uid-d17");
  assert.ok((await world.client.engine.saveNote(world.vaultId, world.id, "---\npath: plan.md\ndx-save-count: 2\n---\nNot pushed.\n")).ok);
  const ui = await openScreen(world);
  await ui.press("Edit");
  await ui.type("Typed after.\n");
  await deleteOn(await otherTab(world), world, { push: false });
  await ui.press("Save");
  await ui.see(() => toasts.includes("This note was deleted somewhere else. Your text was saved as a copy."), `the toast (got ${JSON.stringify(toasts)})`);
  assert.equal(await isDeletedHere(world), true, "the note stays deleted");
  await ui.done();
});

test("D18: a delete that this device has not pulled yet: after the push the open editor shows that the edits were kept", async () => {
  const world = await makeWorld("uid-d18");
  const ui = await openScreen(world);
  await ui.press("Edit");
  await ui.type("Still typing.\n");
  await deleteOn(await otherDevice(world), world, { push: true });
  await ui.press("Save");
  await ui.pull();
  // Fix F-3: the mark now shows the full notice with Delete again, in place
  // of the marks-only banner.
  await ui.see(
    () =>
      ui.areas().length === 1 &&
      ui.shows("This note was deleted somewhere else. Your text is back on the note. People you shared the note with no longer have access.") &&
      ui.shows("Delete again"),
    "the mark in the editor offers Delete again",
  );
  await ui.done();
});

// --- the armed saves after a delete -----------------------------------------

test("D19: after the delete, the armed browser Back save, the save on hide and the typed text never write the note again", async () => {
  const world = await makeWorld("uid-d19");
  const ui = await openScreen(world);
  await ui.press("Edit");
  await ui.type("Typed, then deleted.\n"); // arms the Back save
  const saves = watchSaves(world);
  const realDelete = world.client.engine.deleteNote.bind(world.client.engine);
  let savedBeforeDelete = null;
  const fired = Promise.withResolvers();
  world.client.engine.deleteNote = async (...args) => {
    savedBeforeDelete = saves.length;
    const result = await realDelete(...args);
    // The worst moment: the delete is done and the editor is still mounted.
    fire(winListeners, "popstate");
    fire(winListeners, "pagehide");
    globalThis.document.visibilityState = "hidden";
    fire(docListeners, "visibilitychange");
    globalThis.document.visibilityState = "visible";
    fired.resolve();
    return result;
  };
  await ui.remove();
  // No render until the delete has run: the armed saves then still hold the
  // dirty draft of before the delete's own save, the case the lock is for.
  await fired.promise;
  await ui.see(() => router.replaces.includes(`/vault/${world.vaultId}`), "the screen leaves the note");
  fire(winListeners, "popstate");
  fire(winListeners, "pagehide");
  await ui.runner.flush();
  await ui.refresh();
  assert.equal(saves.length, savedBeforeDelete, "no save after the delete");
  assert.equal(serverRow(world).deleted, true);
  await ui.done();
});

// --- the user leaves while the delete waits ---------------------------------

const OTHER_TEXT = "---\npath: other.md\ndx-save-count: 1\n---\nOther.\n";

/** Two notes on screen, and a delete that waits (as behind a slow sync) until `go()`. */
async function slowDelete(uid, answer) {
  const world = await makeWorld(uid);
  const other = (await world.client.engine.createNote(world.vaultId, OTHER_TEXT)).value.id;
  assert.ok((await world.client.engine.syncVault(world.vaultId)).ok);
  const gate = Promise.withResolvers();
  const asked = Promise.withResolvers();
  const ran = Promise.withResolvers();
  const real = world.client.engine.deleteNote.bind(world.client.engine);
  world.client.engine.deleteNote = async (...args) => {
    asked.resolve();
    await gate.promise;
    const result = answer ?? (await real(...args));
    ran.resolve();
    return result;
  };
  const ui = await openScreen(world);
  const shown = () => findAll(ui.screen.output, VaultNotePane)[0]?.props.note?.id;
  /** As the browser's Back or a row of the list: the URL names another note, or the vault alone. */
  const goTo = async (id) => {
    ui.state.itemId = id;
    ui.render();
    if (id !== null) await ui.see(() => shown() === id, "the other note never showed");
  };
  const go = async () => {
    gate.resolve();
    await ran.promise;
  };
  return { world, other, ui, goTo, go, asked: asked.promise };
}

test("D21: the user left the note while its delete waited: the note they type in stays, and nothing moves them", async () => {
  const { world, other, ui, goTo, go, asked } = await slowDelete("uid-d21");
  await ui.remove();
  await asked;
  ui.render();
  assert.equal(ui.button("Deleting…")?.props.disabled, true, "the dialog says what it waits for");

  await goTo(other);
  await ui.press("Edit");
  await ui.type("Typed elsewhere.\n");
  await go();

  await ui.see(() => ui.shows("Trash1") && !ui.shows("plan.md"), "the list and the trash count are read again");
  await ui.refresh();
  assert.deepEqual(router.replaces, [], "no jump away from the other note");
  assert.equal(ui.areas()[0]?.props.value, "Typed elsewhere.\n", "the editor keeps the typed text");
  await ui.runner.flush();
  assert.equal(serverRow(world).deleted, true, "the delete is still sent");
  await ui.done();
});

test("D22: the user went back to the vault while the delete waited: nothing navigates", async () => {
  const { ui, goTo, go, asked } = await slowDelete("uid-d22");
  await ui.remove();
  await asked;
  await goTo(null);
  await go();
  await ui.see(() => ui.shows("Trash1") && !ui.shows("plan.md"), "the note leaves the list");
  await ui.refresh();
  assert.deepEqual(router.replaces, []);
  await ui.done();
});

test("D23: the user left and came back to the note while its delete waited: text typed then is not dropped", async () => {
  const { world, other, ui, goTo, go, asked } = await slowDelete("uid-d23");
  await ui.remove();
  await asked;
  await goTo(other);
  await goTo(world.id);
  await ui.press("Edit");
  await ui.type("Typed after coming back.\n");
  await go();
  await ui.see(() => ui.shows("Trash1"), "the delete ran");
  await ui.refresh();
  assert.deepEqual(router.replaces, []);
  assert.equal(ui.areas()[0]?.props.value, "Typed after coming back.\n");
  await ui.done();
});

test("D24: the delete ends before the other note is read: the URL already names it, so nothing navigates", async () => {
  const { other, ui, go, asked } = await slowDelete("uid-d24");
  await ui.remove();
  await asked;
  ui.state.itemId = other;
  ui.render(); // the pane still shows the old note and its dialog
  await go();
  await ui.see(() => ui.shows("Trash1"), "the delete ran");
  await ui.refresh();
  assert.deepEqual(router.replaces, []);
  await ui.done();
});

test("D25: a delete refused after the user left is still told", async () => {
  const { world, other, ui, goTo, go, asked } = await slowDelete("uid-d25", { ok: false, code: "trash-full" });
  await ui.remove();
  await asked;
  await goTo(other);
  await go();
  await ui.see(() => toasts.includes(FULL), `the reason (got ${JSON.stringify(toasts)})`);
  assert.equal((await record(world)).pendingDelete, null);
  await ui.done();
});

test("D26: the delete's own save makes a copy after the user left: they are not moved to it", async () => {
  const world = await makeWorld("uid-d26");
  const other = (await world.client.engine.createNote(world.vaultId, OTHER_TEXT)).value.id;
  assert.ok((await world.client.engine.syncVault(world.vaultId)).ok);
  const ui = await openScreen(world);
  await ui.press("Edit");
  await ui.type("Mine.\n");
  const device = await otherDevice(world);
  assert.ok((await device.engine.saveNote(world.vaultId, world.id, "---\npath: plan.md\ndx-save-count: 2\n---\nTheirs.\n")).ok);
  assert.ok((await device.engine.syncVault(world.vaultId)).ok);
  await ui.pull();

  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  const realSave = world.client.engine.saveNote.bind(world.client.engine);
  world.client.engine.saveNote = async (...args) => {
    if (args[1] === world.id) {
      started.resolve();
      await gate.promise;
    }
    return realSave(...args);
  };
  await ui.remove();
  await started.promise;
  ui.state.itemId = other;
  await ui.see(() => findAll(ui.screen.output, VaultNotePane)[0]?.props.note?.id === other, "the other note");
  await ui.press("Edit");
  await ui.type("Typed elsewhere.\n");
  gate.resolve();

  await ui.see(() => toasts.some((one) => one.startsWith("Not deleted. This note changed")), `the reason (got ${JSON.stringify(toasts)})`);
  await ui.refresh();
  assert.deepEqual(router.replaces, [], "no jump to the copy");
  assert.equal(ui.areas()[0]?.props.value, "Typed elsewhere.\n");
  assert.equal((await world.client.store.listItems(world.vaultId)).length, 3, "the note, its copy and the other note");
  await ui.done();
});

test("D27 (fix Low-1): the confirm dialog opens with the focus on Cancel", async () => {
  const world = await makeWorld("uid-d27");
  const ui = await openScreen(world);
  await ui.press("Delete");
  await ui.see(() => ui.shows(QUESTION), "the confirm question");
  const cancel = ui.button("Cancel");
  assert.notEqual(cancel, undefined, "no Cancel button");
  assert.equal(cancel.props.autoFocus, true, "Cancel does not take the opening focus");
  const del = ui.button("Delete note");
  assert.notEqual(del, undefined, "no Delete note button");
  assert.notEqual(del.props.autoFocus, true, "the delete button takes the opening focus");
  await ui.press("Cancel");
  await ui.done();
});

test("D28 (fix N-1): a delete that ends after the vault screen left is sent at once, with no user action", async () => {
  const world = await makeWorld("uid-d28");
  const ui = await openScreen(world);
  // The delete is in flight behind a slow step, and the person leaves the
  // vault section (Back out, as the real app unmounts the screen). The
  // provider and its runner die with it: nothing is left to ask for a run.
  const gate = Promise.withResolvers();
  const realDelete = world.client.engine.deleteNote.bind(world.client.engine);
  let hold = true;
  world.client.engine.deleteNote = (...args) => (hold ? gate.promise.then(() => realDelete(...args)) : realDelete(...args));
  await ui.press("Delete");
  await ui.press("Delete note");
  ui.screen.unmount();
  ui.leaveVault();
  hold = false;
  gate.resolve();
  assert.equal(await until(() => serverRow(world).deleted === true, 4000), true, "the delete did not go out by itself (fix N-1)");
});

test("D30 (fix F-3): the edited-after-delete mark offers Delete again and says the shares have ended", async () => {
  const world = await makeWorld("uid-d30");
  const ui = await openScreen(world);
  await ui.press("Edit");
  // The S14 road: the edit is written while offline, the other device's
  // delete syncs, and the pull meets the tombstone.
  const twin = await otherDevice(world);
  assert.ok((await twin.engine.deleteNote(world.vaultId, world.id)).ok, "the twin's delete failed");
  assert.ok((await twin.engine.syncVault(world.vaultId)).ok, "the twin's sync failed");
  world.net.offline = true;
  await world.client.engine.saveNote(world.vaultId, world.id, SECOND_TEXT);
  world.net.offline = false;
  assert.notEqual((await record(world)).pending, null, "the offline edit did not stay on the device");
  await ui.pull();
  assert.equal((await record(world)).marks.includes("edited-after-delete"), true, "the pull did not mark the edit");
  await ui.see(() => ui.shows("Delete again"), "the mark shows no Delete again (fix F-3)");
  await ui.see(() => ui.shows("People you shared the note with no longer have access"), "the shares sentence is missing");
  await ui.press("Delete again");
  await ui.see(() => ui.shows(QUESTION), "Delete again did not open the confirm");
  await ui.press("Cancel");
  await ui.done();
});
// D31 needs the trash copy the delete made. Offline, nothing is pushed while
// the toast is up, so Undo rides the "cancelled" road: the waiting delete is
// taken back and nothing reaches the server.
test("D31 (NEX-73): Undo brings the note back with its text before anything was sent", async () => {
  const world = await makeWorld("uid-d31");
  world.net.offline = true;
  const ui = await openScreen(world);
  await ui.remove();
  await ui.see(() => toasts.some((one) => one.startsWith("Note deleted")), `the deleted toast (got ${JSON.stringify(toasts)})`);
  const undoToast = toastOptions.find((one) => one?.action?.label === "Undo");
  assert.notEqual(undoToast, undefined, "no Undo action on the deleted toast");
  assert.equal(undoToast.duration, 10000, "the Undo window is 10 seconds");
  const copiesBefore = (await world.client.store.listTrashInfo(world.vaultId)).length;
  assert.ok(copiesBefore >= 1, "no trash copy to undo");
  undoToast.action.onClick();
  await ui.see(() => ui.shows("plan.md"), "the note row is back");
  const here = await record(world);
  assert.equal(here.pendingDelete, null, "the waiting delete is cancelled");
  const text = await world.client.noteText(world.vaultId, world.id);
  assert.ok(text.ok && text.value.text.includes("Body."), "the text came back");
  await ui.runner.flush();
  assert.equal(serverRow(world).deleted ?? false, false, "nothing was sent for the undone delete");
  assert.equal((await world.client.store.listTrashInfo(world.vaultId)).length, copiesBefore - 1, "the undo used the delete's copies up");
  await ui.done();
});

// The toast has no real timer in this harness (sonner is stood in), so the
// test flushes the push first and then presses Undo: the engine's "restored"
// road, the note back as a new version.
test("D31b (NEX-73): Undo after the delete reached the server brings the note back as a new version", async () => {
  const world = await makeWorld("uid-d31b");
  const ui = await openScreen(world);
  await ui.remove();
  await ui.see(() => toasts.some((one) => one.startsWith("Note deleted")), `the deleted toast (got ${JSON.stringify(toasts)})`);
  const undoToast = toastOptions.find((one) => one?.action?.label === "Undo");
  assert.notEqual(undoToast, undefined, "no Undo action on the deleted toast");
  await ui.runner.flush();
  assert.equal(serverRow(world).deleted, true, "the delete reached the server");
  undoToast.action.onClick();
  await ui.see(() => ui.shows("plan.md"), "the note row is back");
  // The undo's own sync pushes the restored version: what settles is the
  // server row back and the note's text, not a pending that the push consumes.
  const pushed = await until(async () => {
    await ui.runner.flush();
    return serverRow(world).deleted === false;
  });
  assert.equal(pushed, true, "the server has the note back");
  const here = await record(world);
  assert.equal(here.pending, null, "the pushed version did not settle");
  const text = await world.client.noteText(world.vaultId, world.id);
  assert.ok(text.ok && !("code" in text.value) && text.value.text.includes("Body."), "the text came back");
  await ui.done();
});

// A delete with no container trashes nothing (engine: trashEntryId null):
// there is nothing to bring back, so no Undo is offered.
test("D32 (NEX-73): a delete that trashed nothing offers no Undo", async () => {
  const world = await makeWorld("uid-d32");
  const real = world.client.engine.deleteNote.bind(world.client.engine);
  world.client.engine.deleteNote = async (...args) => {
    const result = await real(...args);
    return result.ok ? { ok: true, value: { trashEntryId: null } } : result;
  };
  const ui = await openScreen(world);
  await ui.remove();
  // A delete that trashed nothing shows the deleted note (no Undo on its toast), and nothing offers an Undo.
  await ui.see(() => ui.shows("No notes yet"), "the note did not leave the list");
  assert.equal(toastOptions.some((one) => one?.action?.label === "Undo"), false, "Undo offered without a trash copy");
  await ui.done();
});

// A restore that throws is not a silent Undo: the person gets words.
test("D33 (NEX-73 review): an Undo whose restore throws still answers", async () => {
  const world = await makeWorld("uid-d33");
  world.client.engine.restoreFromTrash = async () => {
    throw new TypeError("the restore threw");
  };
  const ui = await openScreen(world);
  await ui.remove();
  await ui.see(() => toasts.some((one) => one.startsWith("Note deleted")), "the deleted toast");
  const undoToast = toastOptions.find((one) => one?.action?.label === "Undo");
  assert.notEqual(undoToast, undefined, "no Undo action");
  undoToast.action.onClick();
  await ui.see(() => toasts.some((one) => one.includes("Not restored")), `the thrown undo answered (got ${JSON.stringify(toasts)})`);
  await ui.done();
});

// The review's P1: while the notes list is still loading, a conflict copy
// must not claim the original is gone. The copy is made at the engine level,
// the list read is held before the screen opens, then the copy's pane is
// opened by id.
test("D34 (NEX-73 review): a conflict copy says nothing about the original while the list loads", async () => {
  const world = await makeWorld("uid-d34");
  const other = await otherDevice(world);
  const edited = "---\npath: plan.md\ndx-save-count: 2\n---\nChanged elsewhere.\n";
  assert.ok((await other.engine.saveNote(world.vaultId, world.id, edited)).ok, "the other device's save failed");
  assert.ok((await other.engine.syncVault(world.vaultId)).ok, "the other device's push failed");
  // This device pulls the other's edit, then saves written on its own stale
  // read: the engine keeps both texts as a conflict copy.
  assert.ok((await world.client.engine.syncVault(world.vaultId)).ok, "the pull failed");
  const saved = await world.client.engine.saveNote(world.vaultId, world.id, SEED_TEXT, { text: SEED_TEXT });
  assert.ok(saved.ok && saved.value.kind === "conflict-copy", "the local save did not make a conflict copy");
  const copyId = saved.value.kind === "conflict-copy" ? saved.value.copyId : "";
  // Hold the notes list read before the screen opens: notes stay null.
  world.client.notes = () => new Promise(() => {});
  const ui = await openScreen(world);
  ui.state.itemId = copyId;
  await ui.refresh();
  await ui.see(() => ui.shows("This is a conflict copy."), "the copy line is missing");
  assert.equal(ui.shows("not in this vault any more"), false, "a gone claim while the list is still loading");
  await ui.done();
});
// The Undo toast outlives the screen that showed the delete (NEX-163): the
// sonner toast holds the action after the pane is gone. Offline, no sync can
// carry the re-read (a failed run never fires onSynced), so the undo itself
// must reach the screen that is open now — the list shows the note again and
// the waiting-deletes badge drops, without any successful sync in between.
test("NEX-163: an Undo pressed after the vault was left brings the open screen's list back, offline", async () => {
  const world = await makeWorld("uid-nex163");
  world.net.offline = true;
  const ui = await openScreen(world);
  await ui.remove();
  await ui.see(() => toasts.some((one) => one.startsWith("Note deleted")), `the deleted toast (got ${JSON.stringify(toasts)})`);
  const undoToast = toastOptions.find((one) => one?.action?.label === "Undo");
  assert.notEqual(undoToast, undefined, "no Undo action on the deleted toast");
  ui.screen.unmount();
  ui.leaveVault();
  // A fresh screen on the same vault, no note open: the list hides the note.
  const fresh = await openScreen(world, null);
  await fresh.see(() => !fresh.shows("plan.md"), "the deleted note is not hidden on the fresh screen");
  undoToast.action.onClick();
  await fresh.see(() => fresh.shows("plan.md"), "the note did not come back on the open screen");
  await fresh.see(() => !fresh.shows("changes wait"), "the waiting-deletes badge did not drop to 0");
  await fresh.done();
});
