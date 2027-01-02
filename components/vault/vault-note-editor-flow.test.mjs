// The editor inside the vault screen: fixes 1 to 6 ride the real pane and
// the real use-vault-data hook, with the null step in between where the
// screen has no note yet. Each test fails on 501144f. The engine rules
// behind the saves live in sync.test.mjs (S100, S101).
import { test } from "node:test";
import assert from "node:assert/strict";
import "fake-indexeddb/auto";
import { mount, standIn, settle, findAll, textOf, runHooksOf } from "../../lib/test-support/component-harness.mjs";
import { createFakeVaultServer } from "../../lib/vault/testing/fake-vault-server.ts";
import { openVaultStore } from "../../lib/vault/indexeddb-store.ts";
import { openVaultClient } from "../../lib/vault/client.ts";
import { encryptItem, decryptItem } from "../../lib/crypto/item.ts";
import { b64urlEncode, b64urlDecode, concatBytes } from "../../lib/crypto/bytes.ts";
import { clearPendingCopySave, peekPendingCopySave, queuePendingCopySave, takePendingCopySave } from "./pending-copy-save.ts";

// --- the page's edges, as stand-ins -----------------------------------------

const toasts = [];
const router = { replaces: [], pushes: [] };
standIn("sonner", { toast: (message) => toasts.push(message) });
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
standIn("@/components/vault/use-vault-sync", {
  VaultSyncProvider: ({ children }) => children,
  useVaultSync: () => ({ state: { kind: "synced", at: 1 }, syncNow() {}, requestAll() {} }),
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
// F7 unpacks the ready screen's wiring: its columns stand-in captures props.
const ColumnsStandIn = (props) => {
  columnsCaptured.current = props;
  return null;
};
const columnsCaptured = { current: null };
standIn("@/components/vault/vault-columns", { VaultColumns: ColumnsStandIn });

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
// A bounded wait for async outcomes (CI is slower than a dev laptop).
const until = async (fn, ms = 2000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return fn();
};

const fireDoc = (type, event) => {
  for (const fn of docListeners.get(type) ?? []) fn(event);
};

runHooksOf(
  "components/vault/vault-note-pane.tsx",
  "components/vault/vault-note-editor.tsx",
  "components/vault/vault-note-list.tsx",
  "components/vault/vault-tree.tsx",
  "components/vault/vault-switcher.tsx",
  "components/vault/vault-dialogs.tsx",
  "components/vault/vault-sync-status.tsx",
  "components/vault/vault-gate-boxes.tsx",
  "components/vault/vault-ready.tsx",
  "components/vault/note-reader.tsx",
  "components/vault/use-note-tree.ts",
  "components/vault/use-vault-data.ts",
  "components/app-shell/use-dismiss.ts",
  "components/app-shell/shell-skeleton.tsx",
  "components/ui/button.tsx",
  "components/team/settings-row.tsx",
);
const { VaultNotePane } = await import("./vault-note-pane.tsx");
const { VaultNoteEditor } = await import("./vault-note-editor.tsx");
const { Button } = await import("@/components/ui/button");
const { DialogContent } = await import("@/components/ui/dialog");
const { useVaultData } = await import("./use-vault-data.ts");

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
// --- small helpers ----------------------------------------------------------

const flush = async () => {
  for (let round = 0; round < 14; round += 1) await settle();
};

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

async function bodyText(init) {
  const body = init === undefined || init === null ? undefined : init.body;
  if (body === undefined || body === null) return "";
  if (typeof body === "string") return body;
  if (typeof body.text === "function") return await body.text();
  return String(body);
}

const SEED_TEXT = "---\npath: plan.md\ndx-save-count: 1\n---\nBody.\n";
const SEED_BODY = "Body.\n";

async function makeClient(server, uid) {
  const bodies = [];
  const crypto = makeCrypto();
  const fetchFn = async (path, init) => {
    bodies.push(await bodyText(init));
    return server.fetch(path, init);
  };
  const client = await openVaultClient({
    uid,
    currentUid: () => uid,
    store: await openVaultStore(uid),
    fetchFn,
    crypto,
    session: fakeSession(uid),
    timeoutMs: 5000,
  });
  return { client, bodies, crypto };
}

async function makeWorld(uid, { vaultLimit = 1 } = {}) {
  const server = createFakeVaultServer({ now: () => 1_000_000, writesPerMinute: Infinity, vaultLimit });
  const { client, bodies, crypto } = await makeClient(server, uid);
  const vaultId = (await client.engine.createVault(null)).value.id;
  const id = (await client.engine.createNote(vaultId, SEED_TEXT)).value.id;
  const synced = await client.engine.syncVault(vaultId);
  assert.ok(synced.ok, "the seed sync failed");
  return { server, client, bodies, crypto, vaultId, id };
}

async function twinOf(server, uid) {
  const { client } = await makeClient(server, uid);
  const listed = await client.engine.syncVaultList();
  assert.ok(listed.ok, "the twin's list sync failed");
  const vaults = await client.store.listVaults(); // the engine's list answer counts; the ids live in the store
  for (const vault of vaults) {
    const pulled = await client.engine.syncVault(vault.id);
    assert.ok(pulled.ok, "the twin's pull failed");
  }
  return client;
}

/**
 * The real pane fed by the real data hook: the exact seam the screen uses.
 * `renderWith` re-renders with a new itemId or reloadKey, so the hook's null
 * step (the note is gone while the next one loads) happens naturally.
 */
async function paneDriver(client, { vaultId, itemId }) {
  const state = { vaultId, itemId, reloadKey: 0 };
  const spies = { moved: [], done: [], registered: [] };
  const screen = mount(() => {
    const data = useVaultData(client, "uid-f", state.vaultId, state.itemId, state.reloadKey);
    const paneTree = VaultNotePane({
      vaultId: state.vaultId,
      note: data.note,
      noteMissing: data.noteMissing,
      client,
      onNavigate: (href, opts) => (opts?.replace ? router.replaces : router.pushes).push(href),
      onMoved: (copyId) => spies.moved.push(copyId),
      onDone: () => spies.done.push(true),
      onRegisterLeaveGate: (gate) => spies.registered.push(gate),
    });
    // One targeted expansion: the editor is the only part whose own tree the
    // test needs (textarea, Save/Done, the ask). Calling it here, inside the
    // render, keeps its hooks on the harness's live slots; the walk returns
    // new nodes (react's elements are frozen), with the editor's output in
    // props.children where findAll walks.
    const bringEditor = (node) => {
      if (Array.isArray(node)) return node.map(bringEditor);
      if (node && typeof node === "object" && node.props) {
        if (node.type === VaultNoteEditor) {
          return { type: node.type, props: { ...node.props, children: VaultNoteEditor(node.props) } };
        }
        return { type: node.type, props: { ...node.props, children: bringEditor(node.props.children) } };
      }
      return node;
    };
    return bringEditor(paneTree);
  });
  await flush();
  screen.render();
  await flush();
  screen.render();
  // The note read lands on a real timer, not in these microtask rounds: on a
  // loaded CI runner it can need real milliseconds (F2's red CI round). Poll
  // until the pane actually shows the note before the test drives it.
  assert.equal(
    await until(() => {
      screen.render();
      const buttons = findAll(screen.output, Button);
      return buttons.some((one) => textOf(one).trim() === "Edit") || findAll(screen.output, "textarea").length > 0;
    }, 4000),
    true,
    "the pane never showed the note",
  );
  const render = () => {
    screen.render();
    return flush().then(() => screen.render());
  };
  const areas = () => findAll(screen.output, "textarea");
  const buttons = () => findAll(screen.output, Button);
  const press = (label) => {
    const button = buttons().find((one) => textOf(one).trim() === label);
    assert.notEqual(button, undefined, `the ${label} button is not on screen`);
    button.props.onClick();
    return render();
  };
  const type = (value) => {
    areas()[0].props.onChange({ target: { value } });
    return render();
  };
  return { screen, state, spies, areas, buttons, press, type, render };
}

// --- the fixes, through the pane and the data hook --------------------------

test("F1 (fixes 1+2): a conflict copy moves the editor to the copy through the null step, with the typing carried", async () => {
  const world = await makeWorld("uid-f1");
  const { client, server, vaultId, id } = world;
  const twin = await twinOf(server, "uid-f1b");
  const twinSave = await twin.engine.saveNote(vaultId, id, "---\npath: plan.md\ndx-save-count: 2\n---\nTwin text.\n");
  assert.ok(twinSave.ok, "the twin's save failed");
  const twinSync = await twin.engine.syncVault(vaultId);
  assert.ok(twinSync.ok, "the twin's sync failed");

  const flow = await paneDriver(client, { vaultId, itemId: id });
  flow.press("Edit");
  assert.equal(flow.areas()[0].props.value, SEED_BODY);
  flow.type("Mine, then more.\n");

  // The device takes the twin's version while the editor is dirty; the real
  // data hook brings it, and the dirty editor keeps its draft (R1).
  const pulled = await client.engine.syncVault(vaultId);
  assert.ok(pulled.ok, "the pull failed");
  await flow.render();
  assert.equal(flow.areas()[0].props.value, "Mine, then more.\n");

  let savedIds = [];
  const outcomes = [];
  const rejections = [];
  const realSave = client.engine.saveNote.bind(client.engine);
  client.engine.saveNote = (a, b, c, d) => {
    savedIds.push(b);
    const r = realSave(a, b, c, d);
    r.then((x) => outcomes.push(x), (e) => rejections.push(String(e?.message ?? e)));
    return r;
  };
  flow.press("Save"); // real engine: writtenOn is v1, the device holds v2 → conflict copy
  await flush();
  flow.render();
  await until(async () => {
    await flow.render(); // the move effect lands on a render
    return router.replaces.some((one) => one.startsWith(`/vault/${vaultId}/`));
  }, 4000);
  const moveUrl = router.replaces.find((one) => one.startsWith(`/vault/${vaultId}/`));
  assert.notEqual(moveUrl, undefined, `the editor moved to the copy (outcomes: ${JSON.stringify(outcomes)})`);
  const copyId = moveUrl.split("/").pop();
  assert.notEqual(copyId, id);

  // Typing after the resolve, while the copy is not loaded yet.
  flow.type("Mine, then more.\nCarried.\n");

  // The null step: the screen has no note for the copy yet. The editor stays.
  flow.state.itemId = copyId;
  await flow.render();
  assert.equal(flow.areas().length, 1, "the editor stays open through the null step (fix 1)");
  assert.equal(flow.buttons().some((one) => textOf(one).trim() === "Save"), true);

  await flush();
  flow.render();
  assert.equal(flow.areas()[0].props.value, "Mine, then more.\nCarried.\n", "the typing is carried to the copy (fix 2)");
  flow.press("Save"); // lands on the copy, never a second copy of the old note
  await flush();
  // The copy's save can still be in flight here (a loaded CI runner), and the
  // read below must see its commit: wait for the second save outcome, or for
  // a rejection — that one fails fast with its text instead of silently. The
  // kept Save of a slow copy fires on a render, so the wait itself renders.
  assert.equal(
    await until(() => { flow.render(); return outcomes.length === 2 || rejections.length === 1; }, 10000),
    true,
    `the copy's save did not settle (outcomes: ${JSON.stringify(outcomes)}, rejections: ${JSON.stringify(rejections)}, savedIds: ${JSON.stringify(savedIds)})`,
  );
  assert.deepEqual(rejections, [], `a save was rejected: ${JSON.stringify(rejections)}`);
  assert.deepEqual(savedIds, [id, copyId]);
  assert.equal((await client.store.listItems(vaultId)).length, 2, "no second copy was made");
  assert.equal(server.history(vaultId, id).length, 2, "the old note gained no version");
  const record = await client.store.getItem(vaultId, copyId);
  assert.notEqual(record.pending, null);
  const opened = await world.crypto.open(record.pending.blob, record.pending.dekWrapped);
  assert.equal(new TextDecoder().decode(opened.plaintext).includes("Carried."), true);
});

test("F1-slow (fixes 1+2): like F1, but the copy's note read takes 200 ms — the kept Save still fires", async () => {
  const world = await makeWorld("uid-f1slow");
  const { client, server, vaultId, id } = world;
  const twin = await twinOf(server, "uid-f1slowb");
  const twinSave = await twin.engine.saveNote(vaultId, id, "---\npath: plan.md\ndx-save-count: 2\n---\nTwin text.\n");
  assert.ok(twinSave.ok, "the twin's save failed");
  const twinSync = await twin.engine.syncVault(vaultId);
  assert.ok(twinSync.ok, "the twin's sync failed");

  const flow = await paneDriver(client, { vaultId, itemId: id });
  flow.press("Edit");
  assert.equal(flow.areas()[0].props.value, SEED_BODY);
  flow.type("Mine, then more.\n");

  const pulled = await client.engine.syncVault(vaultId);
  assert.ok(pulled.ok, "the pull failed");
  await flow.render();
  assert.equal(flow.areas()[0].props.value, "Mine, then more.\n");

  let savedIds = [];
  const outcomes = [];
  const rejections = [];
  const realSave = client.engine.saveNote.bind(client.engine);
  client.engine.saveNote = (a, b, c, d) => {
    savedIds.push(b);
    const r = realSave(a, b, c, d);
    r.then((x) => outcomes.push(x), (e) => rejections.push(String(e?.message ?? e)));
    return r;
  };
  flow.press("Save"); // real engine: writtenOn is v1, the device holds v2 → conflict copy
  await flush();
  flow.render();
  await until(async () => {
    await flow.render(); // the move effect lands on a render
    return router.replaces.some((one) => one.startsWith(`/vault/${vaultId}/`));
  }, 4000);
  const moveUrl = router.replaces.find((one) => one.startsWith(`/vault/${vaultId}/`));
  assert.notEqual(moveUrl, undefined, `the editor moved to the copy (outcomes: ${JSON.stringify(outcomes)})`);
  const copyId = moveUrl.split("/").pop();
  assert.notEqual(copyId, id);

  // The copy's note read is slow (a loaded CI runner): its first read takes
  // 200 ms, so no render before the wait can show the note and fire the save.
  let copyReadDelayed = false;
  const realNoteText = client.noteText.bind(client);
  client.noteText = (noteVaultId, itemId) => {
    const r = realNoteText(noteVaultId, itemId);
    if (itemId === copyId && !copyReadDelayed) {
      copyReadDelayed = true;
      return new Promise((resolve) => setTimeout(() => resolve(r), 200));
    }
    return r;
  };

  // Typing after the resolve, while the copy is not loaded yet.
  flow.type("Mine, then more.\nCarried.\n");

  // The null step: the screen has no note for the copy yet. The editor stays.
  flow.state.itemId = copyId;
  await flow.render();
  assert.equal(flow.areas().length, 1, "the editor stays open through the null step (fix 1)");
  assert.equal(flow.buttons().some((one) => textOf(one).trim() === "Save"), true);

  await flush();
  flow.render();
  assert.equal(flow.areas()[0].props.value, "Mine, then more.\nCarried.\n", "the typing is carried to the copy (fix 2)");
  flow.press("Save"); // lands on the copy, never a second copy of the old note
  await flush();
  // The copy's save can still be in flight here (a loaded CI runner), and the
  // read below must see its commit: wait for the second save outcome, or for
  // a rejection — that one fails fast with its text instead of silently. The
  // kept Save of a slow copy fires on a render, so the wait itself renders.
  assert.equal(
    await until(() => { flow.render(); return outcomes.length === 2 || rejections.length === 1; }, 10000),
    true,
    `the copy's save did not settle (outcomes: ${JSON.stringify(outcomes)}, rejections: ${JSON.stringify(rejections)}, savedIds: ${JSON.stringify(savedIds)})`,
  );
  assert.deepEqual(rejections, [], `a save was rejected: ${JSON.stringify(rejections)}`);
  assert.deepEqual(savedIds, [id, copyId]);
  assert.equal((await client.store.listItems(vaultId)).length, 2, "no second copy was made");
  assert.equal(server.history(vaultId, id).length, 2, "the old note gained no version");
  const record = await client.store.getItem(vaultId, copyId);
  assert.notEqual(record.pending, null);
  const opened = await world.crypto.open(record.pending.blob, record.pending.dekWrapped);
  assert.equal(new TextDecoder().decode(opened.plaintext).includes("Carried."), true);
});

test("N1 (N-1): a Save pressed while the copy is still loading is not lost — it fires once the copy has loaded, as an explicit save", async () => {
  const toastsBefore = toasts.length;
  const world = await makeWorld("uid-n1");
  const { client, server, vaultId, id } = world;
  const twin = await twinOf(server, "uid-n1b");
  const twinSave = await twin.engine.saveNote(vaultId, id, "---\npath: plan.md\ndx-save-count: 2\n---\nTwin text.\n");
  assert.ok(twinSave.ok, "the twin's save failed");
  const twinSync = await twin.engine.syncVault(vaultId);
  assert.ok(twinSync.ok, "the twin's sync failed");

  const flow = await paneDriver(client, { vaultId, itemId: id });
  flow.press("Edit");
  flow.type("Mine, then more.\n");
  const pulled = await client.engine.syncVault(vaultId);
  assert.ok(pulled.ok, "the pull failed");
  await flow.render();

  let savedIds = [];
  const outcomes = [];
  const rejections = [];
  const realSave = client.engine.saveNote.bind(client.engine);
  client.engine.saveNote = (a, b, c, d) => {
    savedIds.push(b);
    const r = realSave(a, b, c, d);
    r.then((x) => outcomes.push(x), (e) => rejections.push(String(e?.message ?? e)));
    return r;
  };
  flow.press("Save"); // conflict copy: the move window opens
  await flush();
  flow.render();
  await until(async () => {
    await flow.render(); // the move effect lands on a render
    return router.replaces.some((one) => one.startsWith(`/vault/${vaultId}/`));
  }, 4000);
  const moveUrl = router.replaces.find((one) => one.startsWith(`/vault/${vaultId}/`));
  const copyId = moveUrl.split("/").pop();
  assert.notEqual(copyId, id);

  // Hold the copy's record back: the screen's read cannot land, so the move
  // window stays open — the exact state a loaded runner races into (CI run
  // 53119304635). Red by construction on 7b3370f: the press is dropped there.
  flow.state.itemId = copyId;
  const readHold = Promise.withResolvers();
  const realGet = client.store.getItem.bind(client.store);
  client.store.getItem = (v, noteId) => (noteId === copyId ? readHold.promise : realGet(v, noteId));
  await flow.render();
  assert.equal(flow.areas().length, 1, "the editor did not stay open through the held read");

  flow.type("Mine, then more.\nCarried.\nMore.\n"); // typing during the window, before the presses
  await flush(); // the entry rides this draft through the move-refresh effect
  flow.press("Save"); // must be remembered, not dropped
  await flush();
  assert.deepEqual(savedIds, [id], "a save started while the copy was still loading");
  flow.press("Save"); // two presses in the window stay one remembered save
  await flush();
  assert.deepEqual(savedIds, [id], "the second press started its own save");

  readHold.resolve(await realGet(vaultId, copyId));
  client.store.getItem = realGet;
  assert.equal(
    await until(async () => {
      await flow.render(); // the copy's record lands on a render, like F1's move
      return (outcomes.length === 2 || rejections.length === 1) && toasts.slice(toastsBefore).includes("Saved.");
    }, 10000),
    true,
    `the remembered save never fired as an explicit save (savedIds: ${JSON.stringify(savedIds)}, outcomes: ${JSON.stringify(outcomes)}, rejections: ${JSON.stringify(rejections)}, toasts: ${JSON.stringify(toasts.slice(toastsBefore))})`,
  );
  assert.deepEqual(rejections, [], `a save was rejected: ${JSON.stringify(rejections)}`);
  assert.deepEqual(savedIds, [id, copyId]);
  assert.equal(outcomes[1].value.kind, "saved", "the remembered save made a second copy");
  assert.equal((await client.store.listItems(vaultId)).length, 2, "no second copy was made");
});

test("N2 (N-1): the pane remount on the move does not eat the pressed Save — a fresh editor on the copy carries the draft and fires", async () => {
  const toastsBefore = toasts.length;
  const world = await makeWorld("uid-n2");
  const { client, server, vaultId, id } = world;
  const twin = await twinOf(server, "uid-n2b");
  const twinSave = await twin.engine.saveNote(vaultId, id, "---\npath: plan.md\ndx-save-count: 2\n---\nTwin text.\n");
  assert.ok(twinSave.ok, "the twin's save failed");
  const twinSync = await twin.engine.syncVault(vaultId);
  assert.ok(twinSync.ok, "the twin's sync failed");

  const flow = await paneDriver(client, { vaultId, itemId: id });
  flow.press("Edit");
  flow.type("Mine, then more.\n");
  const pulled = await client.engine.syncVault(vaultId);
  assert.ok(pulled.ok, "the pull failed");
  await flow.render();

  let savedIds = [];
  const outcomes = [];
  const rejections = [];
  const realSave = client.engine.saveNote.bind(client.engine);
  client.engine.saveNote = (a, b, c, d) => {
    savedIds.push(b);
    const r = realSave(a, b, c, d);
    r.then((x) => outcomes.push(x), (e) => rejections.push(String(e?.message ?? e)));
    return r;
  };
  flow.press("Save"); // conflict copy: the move window opens
  await flush();
  flow.render();
  await until(async () => {
    await flow.render(); // the move effect lands on a render
    return router.replaces.some((one) => one.startsWith(`/vault/${vaultId}/`));
  }, 4000);
  const moveUrl = router.replaces.find((one) => one.startsWith(`/vault/${vaultId}/`));
  const copyId = moveUrl.split("/").pop();
  assert.notEqual(copyId, id);

  // Hold the copy's record back: the window stays open with the press and the
  // window typing queued outside the instance (pending-copy-save). Typing
  // rides the latest draft, pressed or not; only the press fires explicitly.
  flow.state.itemId = copyId;
  const readHold = Promise.withResolvers();
  const realGet = client.store.getItem.bind(client.store);
  client.store.getItem = (v, noteId) => (noteId === copyId ? readHold.promise : realGet(v, noteId));
  await flow.render();
  flow.type("Mine, then more.\nCarried.\nMore.\n");
  await flush(); // the entry rides this draft through the move-refresh effect
  flow.press("Save"); // must be remembered, not dropped
  await flush();
  assert.deepEqual(savedIds, [id], "a save started while the copy was still loading");
  flow.press("Save"); // two presses in the window stay one remembered save
  await flush();
  assert.deepEqual(savedIds, [id], "the second press started its own save");

  // The real app's road: the move's completion remounts the pane, so the
  // instance that took the press is gone. The record lands, the old pane
  // unmounts, and a fresh pane driver on the copy stands in for the instance
  // mounted after the remount.
  readHold.resolve(await realGet(vaultId, copyId));
  client.store.getItem = realGet;
  flow.screen.unmount();
  const fresh = await paneDriver(client, { vaultId, itemId: copyId });
  assert.equal(
    await until(async () => {
      await fresh.render();
      return fresh.areas()[0]?.props.value === "Mine, then more.\nCarried.\nMore.\n";
    }, 4000),
    true,
    `the pressed draft was lost on the remount (textarea: ${JSON.stringify(fresh.areas()[0]?.props.value)})`,
  );
  assert.equal(
    await until(async () => {
      await fresh.render();
      return (outcomes.length === 2 || rejections.length === 1) && toasts.slice(toastsBefore).includes("Saved.");
    }, 10000),
    true,
    `the remembered save never fired on the fresh instance (savedIds: ${JSON.stringify(savedIds)}, outcomes: ${JSON.stringify(outcomes)}, rejections: ${JSON.stringify(rejections)}, toasts: ${JSON.stringify(toasts.slice(toastsBefore))})`,
  );
  assert.deepEqual(rejections, [], `a save was rejected: ${JSON.stringify(rejections)}`);
  assert.deepEqual(savedIds, [id, copyId]);
  assert.equal(outcomes[1].value.kind, "saved", "the remembered save made a second copy");
  const record2 = await client.store.getItem(vaultId, copyId);
  const opened2 = await world.crypto.open(record2.pending.blob, record2.pending.dekWrapped);
  assert.equal(new TextDecoder().decode(opened2.plaintext).includes("More."), true, "the typing after the press was lost");
  assert.equal((await client.store.listItems(vaultId)).length, 2, "no second copy was made");
});

test("N3 (N-1): window typing without a press is not lost either — the remount carries it and the autosave takes it", async () => {
  const toastsBefore = toasts.length;
  const world = await makeWorld("uid-n3");
  const { client, server, vaultId, id } = world;
  const twin = await twinOf(server, "uid-n3b");
  const twinSave = await twin.engine.saveNote(vaultId, id, "---\npath: plan.md\ndx-save-count: 2\n---\nTwin text.\n");
  assert.ok(twinSave.ok, "the twin's save failed");
  const twinSync = await twin.engine.syncVault(vaultId);
  assert.ok(twinSync.ok, "the twin's sync failed");

  const flow = await paneDriver(client, { vaultId, itemId: id });
  flow.press("Edit");
  flow.type("Mine, then more.\n");
  const pulled = await client.engine.syncVault(vaultId);
  assert.ok(pulled.ok, "the pull failed");
  await flow.render();

  let savedIds = [];
  const outcomes = [];
  const rejections = [];
  const realSave = client.engine.saveNote.bind(client.engine);
  client.engine.saveNote = (a, b, c, d) => {
    savedIds.push(b);
    const r = realSave(a, b, c, d);
    r.then((x) => outcomes.push(x), (e) => rejections.push(String(e?.message ?? e)));
    return r;
  };
  flow.press("Save"); // conflict copy: the move window opens
  await flush();
  flow.render();
  await until(async () => {
    await flow.render(); // the move effect lands on a render
    return router.replaces.some((one) => one.startsWith(`/vault/${vaultId}/`));
  }, 4000);
  const moveUrl = router.replaces.find((one) => one.startsWith(`/vault/${vaultId}/`));
  const copyId = moveUrl.split("/").pop();
  assert.notEqual(copyId, id);

  // Hold the copy's record back and type in the window, but never press Save.
  flow.state.itemId = copyId;
  const readHold = Promise.withResolvers();
  const realGet = client.store.getItem.bind(client.store);
  client.store.getItem = (v, noteId) => (noteId === copyId ? readHold.promise : realGet(v, noteId));
  await flow.render();
  await flow.type("Mine, then more.\nTyped, never pressed.\n");
  await flush();
  assert.deepEqual(savedIds, [id], "a save started while the copy was still loading");

  // The remount: the typing rides the entry without a press; the fresh
  // editor opens dirty with it and the autosave — never an explicit save —
  // takes it.
  readHold.resolve(await realGet(vaultId, copyId));
  client.store.getItem = realGet;
  flow.screen.unmount();
  const fresh = await paneDriver(client, { vaultId, itemId: copyId });
  assert.equal(
    await until(async () => {
      await fresh.render();
      return fresh.areas()[0]?.props.value === "Mine, then more.\nTyped, never pressed.\n";
    }, 4000),
    true,
    `the window typing was lost on the remount (textarea: ${JSON.stringify(fresh.areas()[0]?.props.value)})`,
  );
  assert.equal(
    await until(async () => {
      await fresh.render();
      return outcomes.length === 2 || rejections.length === 1;
    }, 10000),
    true,
    `the carried typing never saved (savedIds: ${JSON.stringify(savedIds)}, outcomes: ${JSON.stringify(outcomes)}, rejections: ${JSON.stringify(rejections)})`,
  );
  assert.deepEqual(rejections, [], `a save was rejected: ${JSON.stringify(rejections)}`);
  assert.deepEqual(savedIds, [id, copyId]);
  assert.equal(outcomes[1].value.kind, "saved", "the carried typing made a second copy");
  assert.equal(
    toasts.slice(toastsBefore).includes("Saved."),
    false,
    `typing without a press must not fire an explicit save (toasts: ${JSON.stringify(toasts.slice(toastsBefore))})`,
  );
  assert.equal((await client.store.listItems(vaultId)).length, 2, "no second copy was made");
});

test("N4 (N-1): the lock, a sign-out or an account change clears a pending press or typing", () => {
  queuePendingCopySave({ vaultId: "v-n4", copyId: "c-n4", draft: "typed in the window", press: true });
  assert.deepEqual(peekPendingCopySave("v-n4", "c-n4"), { draft: "typed in the window", press: true });
  // The vault-guard and vault-screen closed branches call this; see their wiring.
  clearPendingCopySave();
  assert.equal(peekPendingCopySave("v-n4", "c-n4"), null);
  assert.equal(takePendingCopySave("v-n4", "c-n4"), null);
  // A typing update after a press keeps the press remembered.
  queuePendingCopySave({ vaultId: "v-n4", copyId: "c-n4", draft: "more", press: false });
  queuePendingCopySave({ vaultId: "v-n4", copyId: "c-n4", draft: "more", press: true });
  queuePendingCopySave({ vaultId: "v-n4", copyId: "c-n4", draft: "even more", press: false });
  assert.deepEqual(peekPendingCopySave("v-n4", "c-n4"), { draft: "even more", press: true });
  clearPendingCopySave();
});

test("F2 (fix 3): deleted on another device, the editor stays and the save pushes over the tombstone", async () => {
  const world = await makeWorld("uid-f2");
  const { client, server, vaultId, id } = world;
  const flow = await paneDriver(client, { vaultId, itemId: id });
  flow.press("Edit");
  flow.type("Draft kept.\n");
  flow.press("Save"); // the draft becomes the device's pending version
  await flush();

  // The tombstone arrives from another device while the pending version sits here.
  const twin = await twinOf(server, "uid-f2b");
  await twin.engine.syncVault(vaultId);
  const twinDel = await twin.engine.deleteNote(vaultId, id);
  assert.ok(twinDel.ok, "the twin's delete failed");
  const twinSync = await twin.engine.syncVault(vaultId);
  assert.ok(twinSync.ok, "the twin's sync failed");
  const pulled = await client.engine.syncVault(vaultId);
  assert.ok(pulled.ok, "the pull failed");
  await flow.render();
  assert.equal(findAll(flow.screen.output, "textarea").length, 1, "the dirty editor stays (fix 3)");
  assert.equal(flow.areas()[0].props.value, "Draft kept.\n");

  flow.press("Save"); // the save rides over the tombstone (section 9's fourth rule)
  await flush();
  await client.engine.syncVault(vaultId);
  const row = server.state().get(vaultId).items.get(id);
  assert.equal(row.deleted, false, "the note lives again");
  assert.notEqual(row.blob, null);
  const opened = await world.crypto.open(row.blob, row.dek_wrapped);
  assert.equal(new TextDecoder().decode(opened.plaintext).includes("Draft kept."), true);
});

test("F3 (fix 4): a save asked for while the tab hides runs after the one in flight", async () => {
  const world = await makeWorld("uid-f3");
  const { client, vaultId, id } = world;
  const flow = await paneDriver(client, { vaultId, itemId: id });
  flow.press("Edit");
  const hold = Promise.withResolvers();
  let held = false;
  const saves = [];
  const realSave = client.engine.saveNote.bind(client.engine);
  client.engine.saveNote = (a, b, c, d) => {
    saves.push(b);
    if (!held) {
      held = true;
      return hold.promise;
    }
    return realSave(a, b, c, d);
  };
  flow.type("First.\n");
  flow.press("Save"); // in flight
  flow.type("First.\nSecond.\n"); // typed while the save runs
  globalThis.document.visibilityState = "hidden";
  fireDoc("visibilitychange", {}); // the ask for a save that fix 4 must not drop
  globalThis.document.visibilityState = "visible";
  await flush();
  assert.equal(saves.length, 1, "still one save while the first runs");
  hold.resolve({ ok: true, value: { kind: "saved", count: 2 } });
  // The queued save fires on a setTimeout(0): a macrotask, which flush's
  // microtask loops never run. until's real sleeps let it land.
  assert.equal(await until(() => saves.length >= 2, 4000), true, "the hidden save ran after the first ended (fix 4)");
  await flush();
  assert.equal(
    await until(async () => {
      const pending = await client.store.getItem(vaultId, id);
      return pending !== null && pending.pending !== null;
    }, 4000),
    true,
    "the queued save landed",
  );
  const record = await client.store.getItem(vaultId, id);
  const opened = await world.crypto.open(record.pending.blob, record.pending.dekWrapped);
  assert.equal(new TextDecoder().decode(opened.plaintext).includes("Second."), true);
});

test("F4 (fix 5): leaving through the pane holds the move until the save is ok", async () => {
  const world = await makeWorld("uid-f4");
  const { client, vaultId, id } = world;
  const flow = await paneDriver(client, { vaultId, itemId: id });
  flow.press("Edit");
  flow.type("Going.\n");
  const anchor = { getAttribute: () => `/vault/${vaultId}` }; // the pane's Back link
  const click = () => {
    const event = {
      target: { closest: (selector) => (selector === "a[href]" ? anchor : null) },
      prevented: false,
      preventDefault() {
        this.prevented = true;
      },
      stopPropagation() {},
    };
    fireDoc("click", event);
    flow.screen.render(); // the ask's state lands in the tree only on a render
    return event;
  };
  const hold = Promise.withResolvers();
  const realSave = client.engine.saveNote.bind(client.engine);
  let holdOpen = true;
  client.engine.saveNote = (a, b, c, d) => (holdOpen ? hold.promise : realSave(a, b, c, d));
  const held = click();
  assert.equal(held.prevented, true, "the move is held");
  await flow.render();
  flow.press("Save and leave");
  await flush();
  assert.deepEqual(router.pushes, [], "the move waits for the save (fix 5)");
  holdOpen = false;
  hold.resolve({ ok: true, value: { kind: "saved", count: 2 } });
  await flush();
  assert.deepEqual(router.pushes, [`/vault/${vaultId}`], "the move went after ok");

  // A failing save holds the move and stays with the message.
  client.engine.saveNote = () => Promise.resolve({ ok: false, code: "too-large" });
  flow.type("Too big.\n");
  click();
  flow.press("Save and leave");
  await flush();
  flow.render();
  assert.deepEqual(router.pushes, [`/vault/${vaultId}`], "a failed save never moves");
  assert.equal(textOf(flow.screen.output).includes("10 MB"), true, "the reason is on screen");
});

test("F5 (fix 6): while dirty the editor registers its leave gate; when clean it unregisters", async () => {
  const world = await makeWorld("uid-f5");
  const { client, vaultId, id } = world;
  void vaultId;
  void id;
  const flow = await paneDriver(client, { vaultId, itemId: id });
  const registered = flow.spies.registered;
  flow.press("Edit");
  flow.type("Guarded.\n"); // dirty: the editor hands its gate up to the screen
  await flush();
  flow.render();
  assert.equal(flow.areas().length, 1, "the editor is open");
  assert.equal(registered.length > 0, true, "the editor handed up a gate while dirty");
  const gate = registered[registered.length - 1];
  assert.equal(typeof gate, "function", "the handed-up gate is the ask runner");
  flow.type(SEED_BODY); // back to the saved body: clean
  await flush();
  flow.render();
  assert.equal(flow.areas()[0].props.value, SEED_BODY);
  assert.equal(registered[registered.length - 1], null, "the editor took its gate back when clean");
});

// F7 (fix 6): the ready screen's own navigations hold on the gate the editor
// registers — the switcher's select and the New note button. The columns are
// stood out, their props expose the real guarded callbacks.
test("F7 (fix 6): the screen's select and New note hold on the gate; the gate decides the move", async () => {
  const world = await makeWorld("uid-f7", { vaultLimit: 2 });
  const { client, vaultId } = world;
  const otherId = (await client.engine.createVault(null)).value.id;
  const pushes = [];
  standIn("next/navigation", {
    useRouter: () => ({
      replace: (url) => router.replaces.push(url),
      push: (url) => pushes.push(url),
      back() {},
      prefetch() {},
    }),
  });
  const { VaultReady: Ready } = await import("./vault-ready.tsx");
  const screen = mount(() =>
    Ready({
      variant: "vault",
      vaultId,
      itemId: null,
      uid: "uid-f7",
      client,
      currentVaultId: vaultId,
      onSelectVault: () => {},
      reload: () => {},
      reloadKey: 0,
      onRetry: () => {},
      onNavigate: (href) => pushes.push(href),
    }),
  );
  await flush();
  screen.render();
  await flush();
  screen.render();
  // The columns stand-in node is an unexpanded element: call it so it hands
  // its props (the guarded callbacks) to the capture.
  const columnsNode = findAll(screen.output, ColumnsStandIn)[0];
  assert.notEqual(columnsNode, undefined, "the columns are mounted");
  columnsNode.type(columnsNode.props); // hands its props (the guarded callbacks) to the capture
  const props = columnsCaptured.current;
  assert.notEqual(props, null, "the columns received their props");
  assert.notEqual(props.onSelectVault, undefined, "the guarded select is wired");
  assert.equal(typeof props.onRegisterLeaveGate, "function", "the gate registration is wired");

  // The dirty editor's gate: holds the move, answers when the ask is settled,
  // and records what the screen asked it about.
  const asked = [];
  const hold = Promise.withResolvers();
  props.onRegisterLeaveGate((href) => {
    asked.push(href);
    return hold.promise;
  });
  props.onSelectVault(otherId); // the switcher's select — the real guarded callback
  await flush();
  assert.deepEqual(asked, [`/vault/${otherId}`], "the select asked the gate (fix 6)");
  assert.equal(pushes.includes(`/vault/${otherId}`), false, "the select holds while the gate holds (fix 6)");
  hold.resolve(true); // the ask said leave
  await flush();
  assert.equal(pushes.includes(`/vault/${otherId}`), true, "the move went after the gate let it");

  // The New note button holds the same way (fix 6): the screen asks before it
  // opens the dialog, with no move address.
  props.onCreateNote();
  await flush();
  assert.deepEqual(asked, [`/vault/${otherId}`, null], "the New note asked the gate too");
  screen.unmount();
});
// F8 (New vault): the create dialog's done() pushes to the created vault, so
// "New vault" must ride the same leave ask as New note. The columns are stood
// out (F7): their props expose the real guarded onCreate, and the gate handed
// up by the real pane above is registered on the screen the way the real
// columns would pass it.
test("F8: New vault asks before it opens; a failing save keeps the note, Stay creates no vault", async () => {
  const world = await makeWorld("uid-f8", { vaultLimit: 2 });
  const { client, vaultId, id, bodies } = world;
  const flow = await paneDriver(client, { vaultId, itemId: id });
  flow.press("Edit");
  // The save always fails: the note stays dirty, the reason is on screen.
  client.engine.saveNote = () => Promise.resolve({ ok: false, code: "network" });
  flow.type("Kept while New vault asks.\n");
  await flow.press("Save");
  await flush();
  flow.screen.render();
  assert.equal(textOf(flow.screen.output).includes("Saving failed"), true, "the failed save shows its reason");
  const { VaultReady: Ready } = await import("./vault-ready.tsx"); // F7 imported it: F7's router stand-in holds
  const screen = mount(() =>
    Ready({
      variant: "vault",
      vaultId,
      itemId: id,
      uid: "uid-f8",
      client,
      currentVaultId: vaultId,
      onSelectVault: () => {},
      reload: () => {},
      reloadKey: 0,
      onRetry: () => {},
      onNavigate: (href, opts) => (opts?.replace ? router.replaces : router.pushes).push(href),
    }),
  );
  await flush();
  screen.render();
  await flush();
  screen.render();
  const columnsNode = findAll(screen.output, ColumnsStandIn)[0];
  assert.notEqual(columnsNode, undefined, "the columns are mounted");
  columnsNode.type(columnsNode.props); // hands its props (the guarded callbacks) to the capture
  const props = columnsCaptured.current;
  assert.equal(typeof props.onCreate, "function", "the create is wired");
  const gate = flow.spies.registered[flow.spies.registered.length - 1];
  assert.equal(typeof gate, "function", "the dirty editor handed up its gate");
  props.onRegisterLeaveGate(gate);
  // No vault may be created before the ask is answered.
  let creates = 0;
  const realCreate = client.engine.createVault.bind(client.engine);
  client.engine.createVault = (...args) => {
    creates += 1;
    return realCreate(...args);
  };
  const requestsBefore = bodies.length;
  props.onCreate(); // the guarded create: it must ask, not open at once
  await flush();
  flow.screen.render();
  const answers = () => flow.buttons().map((one) => textOf(one).trim());
  assert.equal(answers().includes("Save and leave"), true, "the ask is on screen");
  assert.equal(answers().includes("Stay"), true, "Stay is on the ask");
  assert.equal(bodies.length, requestsBefore, "nothing left the device while the ask holds");
  flow.press("Stay");
  await flush();
  assert.equal(bodies.length, requestsBefore, "Stay opened no create dialog and started no create");
  assert.equal(creates, 0, "no vault was created before the answer");
  assert.equal(flow.areas().length, 1, "the editor is still on screen");
  assert.equal(flow.areas()[0].props.value.includes("Kept while New vault asks."), true, "Stay keeps the text");
  screen.unmount();
});

test("D29 (fix N-2): a stale deleted read after the revive save does not close the editor; the notice always shows", async () => {
  const world = await makeWorld("uid-d29");
  const { client, server, vaultId, id } = world;
  const note = { id, text: SEED_TEXT, unreadable: false, path: "plan.md", title: "Hello", tags: [], marks: [], pending: false, pendingDelete: false, conflictCopy: false, neverPush: false, problems: [] };
  const state = { deletedElsewhere: false, gone: 0, revived: 0 };
  const screen = mount(() =>
    VaultNoteEditor({
      vaultId,
      note,
      client,
      deletedElsewhere: state.deletedElsewhere,
      onGone: () => {
        state.gone += 1;
      },
      onRevived: () => {
        state.revived += 1;
      },
    }),
  );
  await flush();
  screen.render();
  const area = () => findAll(screen.output, "textarea")[0];
  assert.equal(area().props.value, SEED_BODY);
  area().props.onChange({ target: { value: "Revive me.\n" } });
  await flush();
  screen.render();

  // The tombstone lands behind the editor; the screen's read stays stale (no render).
  const twin = await twinOf(server, "uid-d29b");
  await twin.engine.syncVault(vaultId);
  assert.ok((await twin.engine.deleteNote(vaultId, id)).ok, "the twin's delete failed");
  assert.ok((await twin.engine.syncVault(vaultId)).ok, "the twin's sync failed");
  assert.ok((await client.engine.syncVault(vaultId)).ok, "the pull failed");
  assert.equal((await client.store.getItem(vaultId, id)).server.deleted, true, "the tombstone did not land");

  // The save: the store says deleted (gone), the stale prop says live.
  const save = findAll(screen.output, Button).find((one) => textOf(one).trim() === "Save");
  assert.notEqual(save, undefined, "no Save button");
  save.props.onClick();
  // The write lands behind the engine's queue: poll, a fixed flush can end
  // first (the red run 53119304635 showed exactly that).
  assert.equal(
    await until(async () => (await client.store.getItem(vaultId, id)).pending !== null, 10000),
    true,
    "the save did not revive the note",
  );

  // The stale screen read (deleted) lands now, before the fresh one: the
  // editor must stay, and the notice must be on it.
  state.deletedElsewhere = true;
  await flush();
  screen.render();
  await flush();
  assert.equal(state.gone, 0, "the stale read closed the editor (fix N-2)");

  // The fresh read lands: the editor stays and the notice shows.
  state.deletedElsewhere = false;
  await flush();
  screen.render();
  await flush();
  assert.equal(findAll(screen.output, "textarea").length, 1, "the editor is not open any more");
  assert.equal(textOf(screen.output).includes("brought it back"), true, "the notice is missing");
  assert.equal(findAll(screen.output, Button).some((one) => textOf(one).trim() === "Delete again"), true, "no Delete again on the notice");
  screen.unmount();
});

// The pane's links are Link elements; a plain mount never expands them, so a
// test reads the href prop wherever it sits.
const hrefs = (node) => {
  const out = [];
  const walk = (one) => {
    if (Array.isArray(one)) return void one.forEach(walk);
    if (one === null || typeof one !== "object" || !one.props) return;
    if (typeof one.props.href === "string") out.push(one.props.href);
    walk(one.props.children);
  };
  walk(node);
  return out;
};

// L1: the one text-destroying dialog whose opening focus was not the Cancel
// ("Stay"). The ask's buttons: "Save and leave", "Leave without saving", "Stay".
test("L1 (NEX-73): the leave ask opens with the focus on Stay", async () => {
  const server = createFakeVaultServer({ now: () => 1_000_000, writesPerMinute: Infinity });
  const { client } = await makeClient(server, "uid-l1");
  const note = {
    id: "n1", text: SEED_TEXT, path: "plan.md", title: "plan", tags: [], marks: [],
    pending: false, pendingDelete: false, conflictCopy: false, neverPush: false, problems: [], unreadable: false,
  };
  const screen = mount(() => VaultNoteEditor({ vaultId: "v1", note, client, autosavePauseMs: 600_000 }));
  const flushRenders = async () => {
    screen.render();
    await flush();
    screen.render();
  };
  await flushRenders();
  const areas = findAll(screen.output, "textarea");
  assert.equal(areas.length, 1, "no editor to type in");
  areas[0].props.onChange({ target: { value: "typed but not saved" } });
  await flushRenders();
  const done = findAll(screen.output, Button).find((one) => textOf(one).trim() === "Done");
  assert.notEqual(done, undefined, "no Done button");
  done.props.onClick();
  await flushRenders();
  await flushRenders();
  runDialogFocus(screen.output);
  assert.equal(
    globalThis.document.activeElement?.props?.children,
    "Stay",
    `the ask opened on ${JSON.stringify(globalThis.document.activeElement?.props?.children ?? null)}`,
  );
  globalThis.document.activeElement.props.onClick();
  await flushRenders();
  assert.equal(findAll(screen.output, "textarea")[0].props.value, "typed but not saved", "Stay threw the draft away");
  assert.equal(findAll(screen.output, Button).some((one) => textOf(one).trim() === "Stay"), false, "Stay did not close the ask");
  screen.unmount();
});

// L2: the two conflict links of NEX-73. A copy's pane links to the original;
// the original's pane lists its copies. Hand-fed views: the conflict engine
// itself is F1's ground; this holds only the new links.
test("L2 (NEX-73): a copy's pane links to the original and the original's pane lists the copies", () => {
  const copyView = {
    id: "copy-1", text: SEED_TEXT, path: "plan (conflict copy).md", title: "plan", tags: [], marks: [],
    pending: true, pendingDelete: false, conflictCopy: true, neverPush: false, problems: [], unreadable: false,
    copyOf: "orig-1",
  };
  const copyRow = {
    id: "copy-1", path: copyView.path, title: "plan", tags: [], marks: [], pending: true, pendingDelete: false,
    conflictCopy: true, neverPush: false, updatedAt: 1, unreadable: false, problems: [], copyOf: "orig-1",
  };
  const screen = mount(() =>
    VaultNotePane({
      vaultId: "v1", note: copyView, noteMissing: false, client: null, itemId: "copy-1", copies: [copyRow],
      knownIds: new Set(["copy-1", "orig-1"]),
    }),
  );
  const links = hrefs(screen.output);
  assert.ok(links.includes("/vault/v1/orig-1"), `the copy does not link to its original (got ${JSON.stringify(links)})`);
  assert.ok(links.includes("/vault/v1/copy-1"), `the original's copies list is missing (got ${JSON.stringify(links)})`);
  screen.unmount();
});

// L3 (review): the copyOf value is the note's own front-matter text, so the
// link exists only while a note with exactly that id is in the vault. A gone
// or hostile value is plain words, never a href.
test("L3 (NEX-73 review): the original's link needs the original in the vault; a gone original is plain words", () => {
  const copyView = {
    id: "copy-1", text: SEED_TEXT, path: "plan (conflict copy).md", title: "plan", tags: [], marks: [],
    pending: true, pendingDelete: false, conflictCopy: true, neverPush: false, problems: [], unreadable: false,
    copyOf: "orig-1",
  };
  const present = mount(() =>
    VaultNotePane({
      vaultId: "v1", note: copyView, noteMissing: false, client: null, itemId: "copy-1", copies: [],
      knownIds: new Set(["copy-1", "orig-1"]),
    }),
  );
  assert.ok(hrefs(present.output).includes("/vault/v1/orig-1"), "the original is in the vault and the link is missing");
  assert.ok(textOf(present.output).includes("This is a conflict copy."), "the copy line is not one clear sentence");
  present.unmount();
  const gone = mount(() =>
    VaultNotePane({
      vaultId: "v1", note: copyView, noteMissing: false, client: null, itemId: "copy-1", copies: [],
      knownIds: new Set(["copy-1"]),
    }),
  );
  const goneLinks = hrefs(gone.output);
  assert.ok(!goneLinks.includes("/vault/v1/orig-1"), `a link to a gone original (got ${JSON.stringify(goneLinks)})`);
  assert.ok(textOf(gone.output).includes("The original note is not in this vault any more."), "no plain words for a gone original");
  gone.unmount();
  const hostile = mount(() =>
    VaultNotePane({
      vaultId: "v1", note: { ...copyView, copyOf: "../../dashboard" }, noteMissing: false, client: null, itemId: "copy-1", copies: [],
      knownIds: new Set(["copy-1"]),
    }),
  );
  assert.equal(hrefs(hostile.output).includes("../../dashboard"), false, "a hostile copyOf became a link");
  hostile.unmount();
  // The review's P1: while the notes list is still loading (knownIds not
  // there yet) the pane must not claim the original is gone.
  const loading = mount(() =>
    VaultNotePane({
      vaultId: "v1", note: copyView, noteMissing: false, client: null, itemId: "copy-1", copies: [],
      knownIds: undefined,
    }),
  );
  const loadingLinks = hrefs(loading.output);
  assert.ok(!loadingLinks.includes("/vault/v1/orig-1"), "a link while the list is still loading");
  assert.ok(!textOf(loading.output).includes("not in this vault any more"), "a gone claim while the list is still loading");
  assert.ok(textOf(loading.output).includes("This is a conflict copy."), "no words at all while the list is still loading");
  loading.unmount();
});
