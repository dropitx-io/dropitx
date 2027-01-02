// The note editor on its own terms: the editor state rules (R1-R5), the
// autosave, the in-app navigation guard, the real IndexedDB commit abort,
// the plain-text marker scan, and the new-note dialog. The engine rules
// behind the saves live in sync.test.mjs (S100, S101).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import "fake-indexeddb/auto";
import { mount, standIn, settle, findAll, textOf, runHooksOf } from "../../lib/test-support/component-harness.mjs";
import { createFakeVaultServer } from "../../lib/vault/testing/fake-vault-server.ts";
import { openVaultStore } from "../../lib/vault/indexeddb-store.ts";
import { openVaultClient } from "../../lib/vault/client.ts";
import { encryptItem, decryptItem } from "../../lib/crypto/item.ts";
import { b64urlEncode, b64urlDecode, concatBytes } from "../../lib/crypto/bytes.ts";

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
// The real client gets its crypto and session from the test: the app's
// adapters stay out, so the account key session never loads here.
standIn("@/lib/vault/app-adapters", {
  createAppVaultCrypto: () => {
    throw new Error("the test provides the crypto");
  },
  createAppSyncSession: () => {
    throw new Error("the test provides the session");
  },
});

// --- the browser surfaces a node process does not have ----------------------

const localEntries = new Map();
globalThis.localStorage = {
  getItem: (key) => (localEntries.has(key) ? localEntries.get(key) : null),
  setItem: (key, value) => localEntries.set(key, String(value)),
  removeItem: (key) => localEntries.delete(key),
  key: (index) => [...localEntries.keys()][index] ?? null,
  get length() {
    return localEntries.size;
  },
  clear: () => localEntries.clear(),
};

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
const fireDoc = (type, event) => {
  for (const fn of docListeners.get(type) ?? []) fn(event);
};
// A bounded wait for async outcomes (CI is slower than a dev laptop): the
// test fails with the last state instead of racing a fixed flush.
const until = async (fn, ms = 2000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return fn();
};

const fireWin = (type, event) => {
  for (const fn of winListeners.get(type) ?? []) fn(event);
};

// The commit abort of E2: the first object store the save touches aborts its
// transaction — the engine answers internal and nothing is written. The
// patch installs on the first arm, when fake-indexeddb has set the global.
let abortNext = false;
let abortPatchInstalled = false;
function armAbort() {
  if (!abortPatchInstalled) {
    abortPatchInstalled = true;
    const txProto = globalThis.IDBTransaction?.prototype;
    if (txProto && typeof txProto.objectStore === "function") {
      const originalObjectStore = txProto.objectStore;
      txProto.objectStore = function (...args) {
        const store = originalObjectStore.apply(this, args);
        // The commit, not a read: a save reads the record before it writes.
        if (abortNext && this.mode === "readwrite") {
          abortNext = false;
          this.abort();
        }
        return store;
      };
    }
  }
  abortNext = true;
}

// Base UI's Button runs on real react hooks: under the harness it is a plain
// host button, so its onClick and label stay in the tree.
standIn("@/components/ui/button", {
  Button: ({ children, onClick, disabled, ...rest }) => ({
    type: "button",
    props: { ...rest, onClick, disabled: disabled === true, children },
  }),
});
// The radix dialogs run on real react hooks: under the harness they are
// plain passthroughs, so the ask dialog's buttons stay in the tree.
standIn("@/components/ui/dialog", {
  Dialog: ({ children }) => children,
  DialogContent: ({ children }) => children,
  DialogTitle: ({ children }) => children,
  DialogDescription: ({ children }) => children,
});
// The pane (F-2's road): Done closes the editor and Edit opens it again, so
// E18 mounts the pane the way the screen does. The pane's own edges stand in
// — the reader and the delete are never open in that road, and the header
// link is a plain anchor here.
standIn("next/link", {
  default: ({ href, children, ...rest }) => ({ type: "a", props: { href, children, ...rest } }),
});
standIn("@/components/vault/note-reader", { NoteReader: () => null });
standIn("@/components/vault/vault-note-delete", { VaultNoteDelete: () => null });
runHooksOf("components/vault/vault-note-editor.tsx", "components/vault/vault-note-pane.tsx");
// `@/` imports resolve through the harness: dynamic, after the stand-ins.
const { Button } = await import("@/components/ui/button");
const editorModule = await import("./vault-note-editor.tsx");
const { VaultNoteEditor, NewNoteDialog } = editorModule;
const { VaultNotePane } = await import("./vault-note-pane.tsx");

// --- small helpers ----------------------------------------------------------

const flush = async () => {
  for (let round = 0; round < 12; round += 1) await settle();
};
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const deferred = () => Promise.withResolvers();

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

async function bodyText(init) {
  const body = init === undefined || init === null ? undefined : init.body;
  if (body === undefined || body === null) return "";
  if (typeof body === "string") return body;
  if (typeof body.text === "function") return await body.text();
  return String(body);
}

/** The real wiring: real client, real transport, real IndexedDB store, the engine test crypto. */
async function realClient(uid) {
  const crypto = makeCrypto();
  const server = createFakeVaultServer({ now: () => 1_000_000, writesPerMinute: Infinity });
  const bodies = [];
  const fetchFn = async (path, init) => {
    bodies.push({ path, text: await bodyText(init) });
    return server.fetch(path, init);
  };
  const client = await openVaultClient({
    uid,
    currentUid: () => uid,
    store: await openVaultStore(uid),
    fetchFn,
    crypto,
    session: {
      account: { user: 1, startedUid: uid },
      unlocked: true,
      capture() {
        return this.account;
      },
      assert(guard) {
        if (guard !== this.account) throw new Error("the account moved");
      },
      isUnlocked() {
        return this.unlocked;
      },
    },
    timeoutMs: 5000,
  });
  return { server, client, bodies, crypto };
}

const SEED_TEXT = "---\npath: plan.md\ndx-save-count: 1\n---\n# Hello\n\nBody line.\n";
const SEED_BODY = "# Hello\n\nBody line.\n";

async function seed(client, bodyTextSeed = SEED_TEXT) {
  const vaultId = (await client.engine.createVault(null)).value.id;
  const id = (await client.engine.createNote(vaultId, bodyTextSeed)).value.id;
  const synced = await client.engine.syncVault(vaultId);
  assert.ok(synced.ok, "the seed sync failed");
  const read = await client.noteText(vaultId, id);
  assert.ok(read.ok && !("code" in read.value), "the seeded note does not read");
  return { vaultId, id, view: read.value };
}

function fakeClient(saveImpl = () => ({ ok: true, value: { kind: "saved", count: 9 } })) {
  const saves = [];
  const stored = new Map();
  const key = (vaultId, id) => `${vaultId}\0${id}`;
  const client = {
    noteText: async (vaultId, id) => {
      const entry = stored.get(key(vaultId, id));
      if (entry === undefined) return { ok: true, value: { code: "not-found" } };
      return { ok: true, value: { ...entry } };
    },
    engine: {
      createNote: async () => {
        throw new Error("the editor never creates");
      },
      saveNote: (vaultId, id, text, writtenOn) => {
        const call = { id, text, writtenOn };
        saves.push(call);
        const outcome = saveImpl(call);
        return Promise.resolve(outcome).then((result) => {
          if (result && result.ok && result.value?.kind === "saved") {
            const prev = stored.get(key(vaultId, id));
            stored.set(key(vaultId, id), {
              ...(prev ?? plainView(id, text)),
              id,
              text,
              pending: true,
            });
          }
          return result;
        });
      },
    },
  };
  return { client, saves, stored };
}

function editorMount(client, note, { pause = 60_000, vaultId = "v-id", offline = false } = {}) {
  const state = { note, client, pause, vaultId, offline };
  const spies = { moved: [], done: 0 };
  const screen = mount(() =>
    VaultNoteEditor({
      vaultId: state.vaultId,
      note: state.note,
      client: state.client,
      onNavigate: (href, opts) => (opts?.replace ? router.replaces : router.pushes).push(href),
      autosavePauseMs: state.pause,
      offline: state.offline,
      onMoved: (copyId) => spies.moved.push(copyId),
      onDone: () => {
        spies.done += 1;
      },
    }),
  );
  const areas = () => findAll(screen.output, "textarea");
  const buttons = () => findAll(screen.output, Button); // component nodes: their props carry onClick
  const press = (label) => {
    const button = buttons().find((one) => textOf(one).trim() === label);
    assert.notEqual(button, undefined, `the ${label} button is not on screen`);
    button.props.onClick();
    screen.render(); // the harness renders on demand: the click's state lands here
  };
  const type = (value) => {
    areas()[0].props.onChange({ target: { value } });
    screen.render();
  };
  return { screen, state, spies, areas, buttons, press, type };
}

/** The pane road (F-2): the pane owns Edit/Done, so Done truly unmounts the editor and Edit remounts it. */
function paneMount(client, note, { vaultId = "v-id", offline = false } = {}) {
  const state = { note, client, vaultId, offline };
  const screen = mount(() => {
    const paneTree = VaultNotePane({
      vaultId: state.vaultId,
      note: state.note,
      noteMissing: false,
      client: state.client,
      onNavigate: (href, opts) => (opts?.replace ? router.replaces : router.pushes).push(href),
      offline: state.offline,
    });
    // One targeted expansion: the editor is a nested element in the pane's
    // tree, and calling it here, inside the render, keeps its hooks on the
    // harness's live slots (the flow file's pane road does the same).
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
  const areas = () => findAll(screen.output, "textarea");
  const buttons = () => findAll(screen.output, Button);
  const press = (label) => {
    const button = buttons().find((one) => textOf(one).trim() === label);
    assert.notEqual(button, undefined, `the ${label} button is not on screen`);
    button.props.onClick();
    screen.render(); // the harness renders on demand: the click's state lands here
  };
  const type = (value) => {
    areas()[0].props.onChange({ target: { value } });
    screen.render();
  };
  return { screen, state, areas, buttons, press, type };
}

// --- the editor state rules and the acceptance lines ------------------------
// E16 runs first on purpose: the module's Back listener is installed by the
// first dirty editor and is never re-registered after a test clears the
// captured listeners (E9 clears them), so this test must own the install.
test("E16 (Low-1): a lock clears the armed Back save; Back with a dirty editor still saves", async () => {
  const { client, saves } = fakeClient();
  const closed = editorMount(client, plainView("n-lock", SEED_TEXT));
  closed.type("Stale draft.\n"); // dirty: the module arms the Back save
  // The locked, signed-out and account-changed branches call this as they
  // close the editor. On 928862b it does not exist, the call is a no-op, and
  // the stale draft then saves — the red this test shows there.
  (editorModule.clearBackSave ?? (() => {}))();
  fireWin("popstate", {}); // Back while the lock keeps the editor closed: no editor is on screen to wipe it
  await flush();
  assert.equal(saves.length, 0, "Back after a lock saved the stale draft with no editor on screen");
  const again = editorMount(client, plainView("n-lock", SEED_TEXT)); // unlock: a fresh session on the saved text
  again.type("Fresh draft.\n"); // dirty again, no lock in between: fix 14 must still hold
  fireWin("popstate", {});
  await flush();
  assert.equal(saves.length, 1, "Back with a dirty editor and no lock still saves (fix 14)");
  assert.equal(String(saves[0].text).includes("Fresh draft."), true, "the fresh draft is what saved");
});


test("E1 (NEX-68 line 1, editor half): the editor saves with writtenOn = the text it was opened with", async () => {
  const { client } = await realClient("uid-e1");
  const { vaultId, id, view } = await seed(client);
  void id;
  let captured = null;
  const realSave = client.engine.saveNote.bind(client.engine);
  client.engine.saveNote = (a, b, c, writtenOn) => {
    captured = writtenOn;
    return realSave(a, b, c, writtenOn);
  };
  const editor = editorMount(client, view, { vaultId });
  editor.press("Save"); // nothing typed: the engine answers already-there
  // The capture lands behind a microtask chain: poll, a fixed flush can end
  // first (the same fix E2 already carries).
  assert.equal(await until(() => captured !== null, 10000), true, "the save never reached the engine");
  assert.equal(captured.text, view.text);
  const record = await client.store.getItem(vaultId, id);
  assert.equal(record.pending, null); // nothing was written
  assert.equal(toasts.includes("Saved."), false);
});

test("E2 (NEX-68 line 2): a real aborted IndexedDB commit leaves the editor dirty, the next save works", async () => {
  const { client, crypto } = await realClient("uid-e2");
  const { vaultId, id, view } = await seed(client);
  const editor = editorMount(client, view, { vaultId });
  editor.type("Edited body.\n");
  armAbort();
  editor.press("Save");
  // A save reads the record before it writes: poll, a fixed flush can end first.
  const failed = await until(() => {
    editor.screen.render();
    return textOf(editor.screen.output).includes("Your text is kept");
  });
  assert.equal(failed, true, "the failure line is not on screen");
  assert.equal(editor.areas()[0].props.value, "Edited body.\n"); // the editor stays dirty
  const mid = await client.store.getItem(vaultId, id);
  assert.equal(mid.pending, null, "the aborted save wrote nothing");
  abortNext = false;
  editor.press("Save"); // the same text, now on a working store: it goes through
  await flush();
  assert.equal(await until(() => toasts.includes("Saved.")), true, "the retry saved");
  editor.screen.render();
  const record = await client.store.getItem(vaultId, id);
  assert.notEqual(record.pending, null);
  const opened = await crypto.open(record.pending.blob, record.pending.dekWrapped);
  assert.equal(new TextDecoder().decode(opened.plaintext).includes("Edited body."), true);
});

const plainView = (id, text) => ({
  id,
  text,
  unreadable: false,
  path: "plan.md",
  title: "Hello",
  tags: [],
  marks: [],
  pending: false,
  pendingDelete: false,
  conflictCopy: false,
  neverPush: false,
  problems: [],
});

test("E3 (R1): a sync reload never changes a dirty editor; a clean one takes the newer version", async () => {
  const { client, stored } = fakeClient();
  const view = plainView("n-1", SEED_TEXT);
  const newer = { ...view, text: "---\npath: plan.md\ndx-save-count: 7\n---\nSynced while away.\n" };
  stored.set("v-id\0n-1", { ...view });
  const editor = editorMount(client, view);
  editor.type("My draft.\n");
  await flush(); // the mount device read lands while dirty: must not clobber the draft
  editor.screen.render();
  assert.equal(editor.areas()[0].props.value, "My draft.\n"); // dirty: the draft stays, the editor stays open
  editor.type(SEED_BODY); // back to the saved body: clean
  stored.set("v-id\0n-1", { ...newer });
  editor.state.note = newer;
  editor.screen.render();
  assert.equal(editor.areas()[0].props.value, "Synced while away.\n"); // clean: the newer version arrives
});

test("E4 (R2): after saved, writtenOn becomes the saved text; typing during the save keeps it dirty", async () => {
  const hold = deferred();
  const { client, saves } = fakeClient(() => hold.promise);
  const view = { id: "n-2", text: SEED_TEXT, unreadable: false, path: "plan.md", title: "Hello", tags: [], marks: [], pending: false, pendingDelete: false, conflictCopy: false, neverPush: false, problems: [] };
  const editor = editorMount(client, view);
  editor.press("Save");
  editor.type("Typed while saving.\n");
  hold.resolve({ ok: true, value: { kind: "saved", count: 5 } });
  await flush();
  editor.screen.render();
  assert.equal(textOf(editor.screen.output).includes("Saves automatically"), true, "still dirty after typing during the save");
  editor.press("Save"); // the pause saves the rest
  await flush();
  editor.screen.render();
  assert.equal(saves.length, 2);
  assert.equal(saves[1].writtenOn.text, saves[0].text); // writtenOn is the saved text
  assert.equal(textOf(editor.screen.output).includes("Saved"), true);
});

test("E5 (R3): after a conflict copy the editor moves to the copy", async () => {
  const { client } = fakeClient(() => ({ ok: true, value: { kind: "conflict-copy", copyId: "copy-1" } }));
  const view = { id: "n-3", text: SEED_TEXT, unreadable: false, path: "plan.md", title: "Hello", tags: [], marks: [], pending: false, pendingDelete: false, conflictCopy: false, neverPush: false, problems: [] };
  const editor = editorMount(client, view);
  editor.type("Mine.\n");
  editor.press("Save");
  await flush();
  assert.deepEqual(editor.spies.moved, ["copy-1"]);
  assert.equal(router.replaces.includes("/vault/v-id/copy-1"), true);
  const copyView = { ...view, id: "copy-1", text: "---\npath: plan (conflict copy).md\ndx-save-count: 1\n---\nMine.\n" };
  editor.state.note = copyView;
  editor.screen.render();
  assert.equal(editor.areas()[0].props.value, "Mine.\n"); // the session is the copy now
});

test("E6 (R4): one save at a time; a save asked for while another runs runs after it", async () => {
  const hold = deferred();
  const { client, saves } = fakeClient(() => hold.promise);
  const view = plainView("n-4", SEED_TEXT);
  const editor = editorMount(client, view);
  editor.type("Once.\n");
  editor.press("Save");
  editor.press("Save"); // asked while the first runs: remembered, not dropped (fix 4)
  editor.screen.render();
  assert.equal(saves.length, 1); // the second press waited
  hold.resolve({ ok: true, value: { kind: "saved", count: 2 } });
  await wait(10);
  await flush();
  editor.screen.render();
  assert.equal(saves.length, 2, "the queued save ran after the first ended");
  assert.equal(editor.buttons().find((one) => textOf(one) === "Save").props.disabled, false);
});

test("E7 (R5): gone on this device for the moment, the editor stays with its text and its Save", async () => {
  const { client, saves } = fakeClient();
  const view = plainView("n-5", SEED_TEXT);
  const editor = editorMount(client, view);
  editor.type("Kept.\n");
  editor.state.note = null; // the note vanished from the views while the engine settles the tombstone
  editor.screen.render();
  assert.equal(editor.areas().length, 1, "the dirty editor stays on a null note (fix 3)");
  assert.equal(editor.areas()[0].props.value, "Kept.\n");
  editor.press("Save"); // the save goes out for the same id
  await flush();
  assert.equal(saves.length, 1);
  assert.equal(saves[0].id, "n-5");
  assert.equal(saves[0].writtenOn.text, SEED_TEXT);
  assert.equal(saves[0].text.includes("Kept."), true);
  editor.state.note = view; // the note is back (the engine pushed the edit over the tombstone)
  editor.screen.render();
  assert.equal(editor.areas()[0].props.value, "Kept.\n"); // the draft survived the gap
});

test("E8 (change 1): the editor saves by itself after the pause, and never creates twice", async () => {
  const { client, crypto } = await realClient("uid-e8");
  const seedOut = await seed(client);
  void seedOut.id;
  let creates = 0;
  const realCreate = client.engine.createNote.bind(client.engine);
  client.engine.createNote = (...args) => {
    creates += 1;
    return realCreate(...args);
  };
  let saves = 0;
  const savedTexts = [];
  const savedOutcomes = [];
  const realSave = client.engine.saveNote.bind(client.engine);
  client.engine.saveNote = (a, b, c, ...rest) => {
    saves += 1;
    savedTexts.push(c);
    const r = realSave(a, b, c, ...rest);
    r.then((x) => savedOutcomes.push(x));
    return r;
  };
  const editor = editorMount(client, seedOut.view, { pause: 15, vaultId: seedOut.vaultId });
  editor.type("Autosaved.\n");
  await wait(200);
  await flush();
  editor.screen.render();
  assert.equal(saves, 1, "the pause saved once");
  assert.equal(creates, 0, "an autosave never creates a second time");
  await until(async () => {
    const pending = await client.store.getItem(seedOut.vaultId, seedOut.id);
    return pending !== null && pending.pending !== null;
  }, 4000);
  const record = await client.store.getItem(seedOut.vaultId, seedOut.id);
  const opened = await crypto.open(record.pending.blob, record.pending.dekWrapped);
  assert.equal(new TextDecoder().decode(opened.plaintext).includes("Autosaved."), true);
});

test("E8b (change 1): the editor saves at once when the tab is hidden", async () => {
  const { client, crypto } = await realClient("uid-e8b");
  const seedOut = await seed(client);
  void seedOut.id;
  let saves = 0;
  const realSave = client.engine.saveNote.bind(client.engine);
  client.engine.saveNote = (...args) => {
    saves += 1;
    return realSave(...args);
  };
  const editor = editorMount(client, seedOut.view, { vaultId: seedOut.vaultId }); // pause 60s: only the hidden handler can save
  editor.type("Hidden draft.\n");
  globalThis.document.visibilityState = "hidden";
  fireDoc("visibilitychange", {});
  globalThis.document.visibilityState = "visible";
  await flush();
  assert.equal(await until(() => saves >= 1, 4000), true, "hidden saved it at once");
  await until(async () => {
    const pending = await client.store.getItem(seedOut.vaultId, seedOut.id);
    return pending !== null && pending.pending !== null;
  }, 4000);
  const record = await client.store.getItem(seedOut.vaultId, seedOut.id);
  const opened = await crypto.open(record.pending.blob, record.pending.dekWrapped);
  assert.equal(new TextDecoder().decode(opened.plaintext).includes("Hidden draft."), true);
});

test("E9 (changes 4, 5, 12): leaving holds on the ask; Save goes only after ok; a failure stays", async () => {
  docListeners.clear(); // earlier tests' editors stay mounted: their guards must not answer here
  winListeners.clear();
  const { client, saves } = fakeClient();
  const view = plainView("n-6", SEED_TEXT);
  const anchor = { getAttribute: () => "/vault/v-id/other" };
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
    editor.screen.render(); // the ask (or its absence) is in the tree only after a render
    return event;
  };
  const editor = editorMount(client, view);
  // Clean: the click passes untouched, no ask.
  const clean = click();
  assert.equal(clean.prevented, false);
  assert.equal(saves.length, 0);
  editor.type("Unsaved.\n");
  const held = click(); // dirty: the move is held, the ask with three answers shows
  assert.equal(held.prevented, true, "the move is held while dirty");
  const answers = () => editor.buttons().map((one) => textOf(one).trim());
  assert.equal(answers().includes("Save and leave"), true, "Save and leave is on the ask");
  assert.equal(answers().includes("Leave without saving"), true, "Leave without saving is on the ask");
  assert.equal(answers().includes("Stay"), true, "Stay is on the ask");
  editor.press("Stay");
  await flush();
  editor.screen.render();
  assert.equal(saves.length, 0, "Stay saves nothing");
  assert.equal(router.pushes.length, 0, "Stay moves nothing");
  click(); // ask again
  editor.press("Leave without saving"); // no save, and the move goes
  await flush();
  assert.equal(saves.length, 0, "leaving without saving saves nothing");
  assert.deepEqual(router.pushes, ["/vault/v-id/other"]);
  editor.type("More unsaved.\n");
  click();
  const hold = deferred();
  client.engine.saveNote = (a, b, c, d) => {
    saves.push([a, b, c, d]);
    return hold.promise;
  };
  editor.press("Save and leave");
  await flush();
  assert.deepEqual(router.pushes, ["/vault/v-id/other"], "the move holds while the save runs (fix 5)");
  hold.resolve({ ok: true, value: { kind: "saved", count: 2 } });
  await flush();
  editor.screen.render();
  assert.deepEqual(router.pushes, ["/vault/v-id/other", "/vault/v-id/other"], "the move went only after ok");
  // A save that fails holds the move and stays with the message (fix 5).
  client.engine.saveNote = (a, b, c, d) => {
    saves.push([a, b, c, d]);
    return Promise.resolve({ ok: false, code: "path-taken" });
  };
  editor.type("Bad move.\n");
  click();
  editor.press("Save and leave");
  await flush();
  editor.screen.render();
  assert.equal(textOf(editor.screen.output).includes("Another note already uses this path."), true);
  assert.deepEqual(router.pushes, ["/vault/v-id/other", "/vault/v-id/other"], "a failed save never moves");
  // The browser Back cannot be held: the editor saves at once.
  editor.type("Back.\n");
  fireWin("popstate", {});
  await flush();
  assert.ok(saves.length >= 2, "the leave's save and the popstate save both ran");
  // Close and reload: the beforeunload prompt is armed while dirty, gone when clean.
  assert.equal((winListeners.get("beforeunload") ?? []).length, 1);
  editor.type("More unsaved.\n"); // back to the saved body: clean
  editor.screen.render();
  assert.equal((winListeners.get("beforeunload") ?? []).length, 0);
});

test("E10 (NEX-68 line 4): a saved note leaves no marker in plain text anywhere", async () => {
  const marker = "MARKER nex68 7f3a9c1e plain-text probe";
  const { client, bodies } = await realClient("uid-e10");
  const seedOut = await seed(client, `---\npath: plan.md\ndx-save-count: 1\n---\nSafe body.\n`);
  const lines = [];
  const original = {};
  for (const name of ["log", "info", "warn", "error"]) {
    original[name] = console[name];
    console[name] = (...args) => lines.push(args.map(String).join(" "));
  }
  const editor = editorMount(client, seedOut.view, { vaultId: seedOut.vaultId });
  editor.type(`Before: ${marker}\nAfter.\n`);
  editor.press("Save");
  await flush();
  assert.equal(
    await until(async () => {
      const pending = await client.store.getItem(seedOut.vaultId, seedOut.id);
      return pending !== null && pending.pending !== null;
    }, 4000),
    true,
    "the save landed",
  );
  // A sync now pushes the saved note: the request-body scan below then sees
  // the sealed container of the saved text, so a plain-text leak on the way
  // out would fail it (I-3 — before this, no request ever carried the save).
  const pushed = await client.engine.syncVault(seedOut.vaultId);
  assert.ok(pushed.ok, "the push of the saved note failed");
  for (const name of ["log", "info", "warn", "error"]) console[name] = original[name];
  const haystacks = [];
  for (const [key, value] of localEntries) haystacks.push(`${key}=${value}`);
  const record = await client.store.getItem(seedOut.vaultId, seedOut.id);
  if (record.pending !== null) {
    haystacks.push(Buffer.from(record.pending.blob).toString("latin1")); // the sealed container
    haystacks.push(record.pending.dekWrapped);
  }
  haystacks.push(Buffer.from(record.base?.blob ?? new Uint8Array()).toString("latin1"));
  const trash = await client.store.listTrash(seedOut.vaultId);
  for (const entry of trash) haystacks.push(Buffer.from(entry.blob).toString("latin1"));
  for (const one of bodies) haystacks.push(`${one.path} ${one.text}`);
  haystacks.push(...router.replaces, ...router.pushes, ...toasts, ...lines);
  for (const haystack of haystacks) {
    assert.equal(haystack.includes(marker), false, "the marker reached plain text");
  }
  assert.notEqual(record.base, null); // the push committed the saved note above
});

test("E14 (plan §7.5): the autosave never repeats a doomed save until the text changes", async () => {
  const { client, saves } = fakeClient(() => ({ ok: false, code: "invalid-text" }));
  const view = plainView("n-9", SEED_TEXT);
  const editor = editorMount(client, view, { pause: 15 });
  editor.type("Broken front matter.\n"); // the pause arms on the render inside type()
  assert.equal(
    await until(() => saves.length >= 1, 4000),
    true,
    "the autosave ran once and failed as doomed",
  );
  for (let round = 0; round < 4; round += 1) {
    await wait(30); // eight pauses over the same text: renders let the autosave
    editor.screen.render(); // effect re-arm, and the hold must keep it at one
    await flush();
  }
  assert.equal(saves.length, 1, "the doomed save was not repeated (fix 10)");
  editor.type("Broken front matter.\nNow different.\n"); // the text changed: the hold lifts
  assert.equal(await until(() => saves.length >= 2, 4000), true, "a changed text saves again");
  assert.equal(saves[1].id, "n-9");
});

test("E15 (plan §7.5): an autosave sends nothing to the server and starts no sync", async () => {
  const { client, bodies } = await realClient("uid-e15");
  const seedOut = await seed(client);
  const requestsBefore = bodies.length;
  const editor = editorMount(client, seedOut.view, { pause: 15, vaultId: seedOut.vaultId });
  editor.type("Autosaved quietly.\n");
  assert.equal(
    await until(async () => {
      const pending = await client.store.getItem(seedOut.vaultId, seedOut.id);
      return pending !== null && pending.pending !== null;
    }, 4000),
    true,
    "the autosave saved",
  );
  await wait(50); // a sync run started by the save would have called by now
  assert.equal(bodies.length, requestsBefore, "no request left the device for the autosave");
});

test("E11 (change 2): the textarea and the dialog fields keep the browser from saving them", async () => {
  const { client } = fakeClient();
  const view = { id: "n-7", text: SEED_TEXT, unreadable: false, path: "plan.md", title: "Hello", tags: [], marks: [], pending: false, pendingDelete: false, conflictCopy: false, neverPush: false, problems: [] };
  const editor = editorMount(client, view);
  const area = editor.areas()[0];
  assert.equal(area.props.autoComplete, "off");
  assert.equal(area.props.spellCheck, false);
  const dialog = mount(() =>
    NewNoteDialog({ client, vaultId: "v-id", open: true, onClose: () => {}, onCreated: () => {} }),
  );
  const inputs = findAll(dialog.output, "input");
  for (const input of inputs) {
    assert.equal(input.props.autoComplete, "off");
    assert.equal(input.props.spellCheck, false);
  }
  assert.equal(inputs.some((one) => one.props.id === "note-create-path"), true);
});

test("E12: the new-note dialog creates once, answers once, and navigates to the created id", async () => {
  const hold = deferred();
  let creates = 0;
  const client = {
    engine: {
      createNote: () => {
        creates += 1;
        return hold.promise;
      },
    },
  };
  const closed = [];
  const createdIds = [];
  const dialog = mount(() =>
    NewNoteDialog({
      client,
      vaultId: "v-id",
      open: true,
      onClose: () => closed.push(true),
      onCreated: (id) => createdIds.push(id),
    }),
  );
  const pathInput = findAll(dialog.output, "input").find((one) => one.props.id === "note-create-path");
  pathInput.props.onChange({ target: { value: "notes/plan.md" } });
  const submit = () => findAll(dialog.render(), "form")[0].props.onSubmit({ preventDefault() {} });
  submit();
  submit(); // busy: the second submit is ignored
  await flush();
  assert.equal(creates, 1);
  hold.resolve({ ok: true, value: { id: "new-1" } });
  await flush();
  dialog.render();
  assert.deepEqual(createdIds, ["new-1"]);
  assert.equal(closed.length, 1);
  assert.equal(router.pushes.includes("/vault/v-id/new-1"), false); // the screen navigates, not the dialog
});

test("E13 (wired): no editor file reads or writes drafts or plain-text storage", () => {
  const files = ["vault-note-editor.tsx", "vault-note-pane.tsx", "vault-columns.tsx", "vault-ready.tsx"];
  for (const file of files) {
    const text = readFileSync(fileURLToPath(new URL(`./${file}`, import.meta.url)), "utf8");
    assert.doesNotMatch(text, /draft-storage/, `${file} touches lib/draft-storage`);
  }
  const editor = readFileSync(fileURLToPath(new URL("./vault-note-editor.tsx", import.meta.url)), "utf8");
  assert.doesNotMatch(editor, /localStorage/, "the editor touches localStorage");
  assert.equal((editor.match(/autoComplete="off"/g) ?? []).length >= 2, true, "textarea and dialog path field");
  assert.match(editor, /spellCheck=\{false\}/, "spellcheck off");
});
// NEX-72: offline, the editor names the unsent text and the copy is a local
// download of the exact text on screen — nothing goes to the server (the
// E13 guard above says the editor keeps no draft storage of its own).
test("E15 (NEX-72): offline, the editor names the unsent text and saves a copy as a download", async () => {
  const downloads = [];
  const blobs = [];
  const originalCreate = globalThis.document.createElement;
  globalThis.document.createElement = (tag) => {
    if (tag !== "a") return undefined;
    const link = { href: null, download: null, click: () => downloads.push({ href: link.href, download: link.download }) };
    return link;
  };
  const originalObjectURL = URL.createObjectURL;
  const originalRevoke = URL.revokeObjectURL;
  URL.createObjectURL = (blob) => {
    blobs.push(blob);
    return "blob:copy";
  };
  URL.revokeObjectURL = () => {};
  try {
    const view = { id: "n-x", text: SEED_TEXT, unreadable: false, path: "notes/plan.md", title: "Hello", tags: [], marks: [], pending: true, pendingDelete: false, conflictCopy: false, neverPush: false, problems: [] };
    const { client, stored } = fakeClient();
    stored.set("v-id\0n-x", { ...view });
    const editor = editorMount(client, view, { offline: true });
    await flush();
    editor.screen.render();
    assert.equal(
      textOf(editor.screen.output).includes("It lives only in this browser until the vault syncs."),
      true,
      "the offline notice is missing",
    );
    editor.press("Save a copy");
    assert.equal(downloads.length, 1, "the copy was not saved");
    assert.equal(downloads[0].href, "blob:copy", "the copy is not a local download");
    assert.equal(downloads[0].download, "plan.md", "the copy is not named after the note");
    assert.equal(blobs.length, 1, "no blob was made");
    assert.equal(await blobs[0].text(), SEED_TEXT, "the copy is not the text on screen");
    // Online, or clean offline: no notice and no button.
    const clean = editorMount(client, { ...view, pending: false }, {});
    clean.screen.render();
    assert.equal(textOf(clean.screen.output).includes("Save a copy"), false, "the notice shows without unsent text or offline");
    clean.type("Typed.\n");
    assert.equal(textOf(clean.screen.output).includes("Save a copy"), false, "the notice shows while online");
    const dirtyOffline = editorMount(client, { ...view, pending: false }, { offline: true });
    dirtyOffline.type("Typed.\n");
    assert.equal(
      textOf(dirtyOffline.screen.output).includes("Save a copy"),
      true,
      "a dirty editor offline does not offer the copy",
    );
  } finally {
    globalThis.document.createElement = originalCreate;
    URL.createObjectURL = originalObjectURL;
    URL.revokeObjectURL = originalRevoke;
  }
});
// NEX-72 F-1 (Kensa, fix round): offline, after a local save the view prop is
// stale — it was read before the save and still says pending: false — so the
// unsent notice and the Save a copy button vanished while the version lived
// only in this browser. They must stay through the Save button and through
// the autosave, and go only when a fresh read says the server has the
// version.
test("E17 (NEX-72 F-1): offline, the unsent notice and the copy stay after a local save, until a fresh read confirms the server", async () => {
  const { client, saves } = fakeClient();
  const view = { id: "n-f1", text: SEED_TEXT, unreadable: false, path: "notes/plan.md", title: "Hello", tags: [], marks: [], pending: false, pendingDelete: false, conflictCopy: false, neverPush: false, problems: [] };
  const editor = editorMount(client, view, { offline: true, pause: 15 });
  const shown = () => textOf(editor.screen.output);
  const notice = () => shown().includes("It lives only in this browser until the vault syncs.");
  const copy = () => shown().includes("Save a copy");
  // The Save button: the notice and the copy stay after the save settles.
  editor.type("Typed offline.\n");
  editor.press("Save");
  assert.equal(await until(() => {
    editor.screen.render(); // the harness renders on demand: the settle's state lands here
    return saves.length >= 1 && shown().includes("Saved");
  }, 4000), true, "the Save button's save never settled");
  assert.equal(notice(), true, "F-1: after the Save button's save the offline notice vanished while the version is only on this device");
  assert.equal(copy(), true, "F-1: after the Save button's save the Save a copy button vanished");
  // The autosave: the same rule.
  editor.type("Typed offline again.\n");
  assert.equal(await until(() => {
    editor.screen.render(); // renders arm the autosave effect and land its settle
    return saves.length >= 2 && shown().includes("Saved");
  }, 4000), true, "the autosave never settled");
  assert.equal(notice(), true, "F-1: after the autosave the offline notice vanished while the version is only on this device");
  assert.equal(copy(), true, "F-1: after the autosave the Save a copy button vanished");
  // The right end: a fresh view object — the read that came back after a
  // sync ended synced — says the server has the version, and both go.
  editor.state.note = { ...view, pending: false };
  assert.equal(
    await until(() => {
      editor.screen.render();
      return !notice() && !copy();
    }, 4000),
    true,
    "the notice stayed after a fresh read said the server has the version",
  );
});
// NEX-72 F-2 (Kensa, fix round 2): the F-1 mark is the editor instance's own
// state, and Done closes the instance. Offline, Done then Edit hands the new
// editor the same stale view — nothing re-reads — so the unsent notice and
// the Save a copy vanished while the version was still only in this browser.
// Through the pane, the way the screen mounts it: type offline, let a local
// save settle (the Save button, then the autosave), Done, Edit, and both
// must still be there, until a fresh view object — a read that came back
// after a sync ended synced — says the server has the version.
//
// One harness fact shapes the road: one mount() shares its hook slots across
// every render, so an editor that leaves the tree keeps its slot values and
// Done→Edit inside one mount() cannot reproduce the real unmount. The road
// below takes a fresh pane mount after each Done — the same fresh editor
// instance the real Done→Edit remount opens, on the same stale view object,
// with the pane's own Edit button opening it.
function captureDownloads() {
  const downloads = [];
  const blobs = [];
  const originalCreate = globalThis.document.createElement;
  globalThis.document.createElement = (tag) => {
    if (tag !== "a") return undefined;
    const link = { href: null, download: null, click: () => downloads.push({ href: link.href, download: link.download }) };
    return link;
  };
  const originalObjectURL = URL.createObjectURL;
  const originalRevoke = URL.revokeObjectURL;
  URL.createObjectURL = (blob) => {
    blobs.push(blob);
    return "blob:copy";
  };
  URL.revokeObjectURL = () => {};
  return {
    downloads,
    blobs,
    restore() {
      globalThis.document.createElement = originalCreate;
      URL.createObjectURL = originalObjectURL;
      URL.revokeObjectURL = originalRevoke;
    },
  };
}

// NEX-72 F-2 / F-3 (fix round 3): offline, Done then Edit remounts the editor
// while the pane still holds the pre-save view (pending: false, old body).
// The editor reads the device store on mount, opens on the saved text (not
// the stale pre-save body), shows the unsent notice, and Save a copy
// downloads that saved text — never the stale pre-save text.
test("E18 (NEX-72 F-2 / F-3): offline, Done then Edit opens on the saved text with the notice and Save a copy, until a fresh read confirms the server", async () => {
  const { client, saves, stored } = fakeClient();
  const view = { ...plainView("n-f2", SEED_TEXT), path: "notes/plan.md" };
  stored.set("v-id\0n-f2", { ...view });
  const shown = (pane) => textOf(pane.screen.output);
  const notice = (pane) => shown(pane).includes("It lives only in this browser until the vault syncs.");
  const copy = (pane) => shown(pane).includes("Save a copy");
  const dl = captureDownloads();
  try {
    // The Save button's road.
    const first = paneMount(client, view, { offline: true });
    first.press("Edit");
    first.type("Typed offline.\n");
    first.press("Save");
    assert.equal(
      await until(() => {
        first.screen.render(); // the harness renders on demand: the settle's state lands here
        return saves.length >= 1 && shown(first).includes("Saved");
      }, 4000),
      true,
      "the Save button's save never settled",
    );
    assert.equal(notice(first), true, "F-2 setup: the notice was already gone before Done");
    assert.equal(copy(first), true, "F-2 setup: the copy was already gone before Done");
    first.press("Done");
    assert.equal(first.areas().length, 0, "Done did not close the editor");
    first.screen.unmount(); // Done's real unmount of the editor instance

    // Done, then Edit again, still offline, nothing re-read: the pane hands
    // the new editor the same stale pre-save view object.
    const again = paneMount(client, view, { offline: true });
    again.press("Edit");
    assert.equal(again.areas().length, 1, "Edit did not open the editor again");
    assert.equal(
      await until(() => {
        again.screen.render();
        return again.areas()[0]?.props.value === "Typed offline.\n" && notice(again) && copy(again);
      }, 2000),
      true,
      `F-3: remounted editor opened on ${JSON.stringify(again.areas()[0]?.props.value)} instead of saved text (notice=${notice(again)})`,
    );
    // Save a copy downloads the saved version from the device, never the stale pre-save text.
    const beforeCopy1 = dl.blobs.length;
    again.press("Save a copy");
    assert.equal(dl.blobs.length, beforeCopy1 + 1, "F-3: Save a copy did not download after Done then Edit");
    const downloaded1 = await dl.blobs[beforeCopy1].text();
    assert.equal(downloaded1.includes("Typed offline."), true, `F-3: Save a copy downloaded wrong text: ${JSON.stringify(downloaded1)}`);
    assert.equal(downloaded1.includes("Body line."), false, "F-3: Save a copy downloaded the stale pre-save body");

    // The autosave's road, through the same Done then Edit.
    again.type("Typed offline again.\n");
    assert.equal(
      await until(() => {
        again.screen.render(); // renders arm the autosave effect and land its settle
        return saves.length >= 2 && shown(again).includes("Saved");
      }, 8000),
      true,
      "the autosave never settled",
    );
    again.press("Done");
    again.screen.unmount();
    const third = paneMount(client, view, { offline: true });
    third.press("Edit");
    assert.equal(
      await until(() => {
        third.screen.render();
        return third.areas()[0]?.props.value === "Typed offline again.\n" && notice(third) && copy(third);
      }, 2000),
      true,
      `F-3: after autosave Done then Edit editor opened on ${JSON.stringify(third.areas()[0]?.props.value)} (notice=${notice(third)})`,
    );
    const beforeCopy2 = dl.blobs.length;
    third.press("Save a copy");
    assert.equal(dl.blobs.length, beforeCopy2 + 1, "F-3: Save a copy did not download after autosave Done then Edit");
    const downloaded2 = await dl.blobs[beforeCopy2].text();
    assert.equal(downloaded2.includes("Typed offline again."), true, `F-3: Save a copy after autosave downloaded wrong text: ${JSON.stringify(downloaded2)}`);
    assert.equal(downloaded2.includes("Body line."), false, "F-3: Save a copy after autosave downloaded the stale pre-save body");

    // The right end: the device pushes and a fresh read arrives saying pending: false.
    stored.set("v-id\0n-f2", { ...view, text: savedTextOf(saves[1]), pending: false });
    third.state.note = { ...view, text: savedTextOf(saves[1]), pending: false };
    assert.equal(
      await until(() => {
        third.screen.render();
        return !notice(third) && !copy(third);
      }, 4000),
      true,
      "the notice stayed after a fresh read said the server has the version",
    );
  } finally {
    dl.restore();
  }
});

function savedTextOf(call) {
  return call.text.replace(/dx-save-count:\s*\d+/, (m) => {
    const n = Number(m.split(":")[1].trim());
    return `dx-save-count: ${Number.isFinite(n) ? n + 1 : 2}`;
  });
}

// NEX-72 M-1 / rule 16 (fix round 3): a lock clears all decrypted text and
// view references; after lock and unlock, text, notice, and Save a copy all
// come from a fresh read of the device store. Nothing survives the lock.
test("E19a (NEX-72 M-1): local save, lock, unlock — device text, notice, and Save a copy come fresh; nothing unsaved survives the lock", async () => {
  const { client } = await realClient("uid-e19a");
  const { vaultId, id, view } = await seed(client);
  const stalePreSaveView = { ...view, path: "notes/plan.md" }; // read before local save: pending: false
  const shown = (pane) => textOf(pane.screen.output);
  const notice = (pane) => shown(pane).includes("It lives only in this browser until the vault syncs.");
  const copy = (pane) => shown(pane).includes("Save a copy");
  const dl = captureDownloads();
  try {
    // Offline local save, plus an extra unsaved draft that is NOT saved before lock.
    const first = paneMount(client, stalePreSaveView, { vaultId, offline: true });
    first.press("Edit");
    first.type("Saved before lock.\n");
    first.press("Save");
    assert.equal(
      await until(async () => {
        first.screen.render();
        const rec = await client.store.getItem(vaultId, id);
        return rec !== null && rec.pending !== null && shown(first).includes("Saved");
      }, 4000),
      true,
      "local save before lock never settled",
    );
    // Type something extra without saving, then lock (clears module state + unmounts).
    first.type("Unsaved secret before lock.\n");
    assert.equal(notice(first), true, "notice missing while dirty offline");
    first.screen.unmount();
    editorModule.clearBackSave?.();

    // Lock -> unlock: vault session stays offline, pane remounts even if fed the stale pre-save view.
    const afterUnlock = paneMount(client, stalePreSaveView, { vaultId, offline: true });
    afterUnlock.press("Edit");
    assert.equal(
      await until(() => {
        afterUnlock.screen.render();
        return afterUnlock.areas()[0]?.props.value === "Saved before lock.\n" && notice(afterUnlock) && copy(afterUnlock);
      }, 2000),
      true,
      `M-1: after lock+unlock editor opened on ${JSON.stringify(afterUnlock.areas()[0]?.props.value)} (notice=${notice(afterUnlock)})`,
    );
    assert.equal(
      afterUnlock.areas()[0].props.value.includes("Unsaved secret before lock."),
      false,
      "M-1: unsaved draft from before lock survived the lock",
    );
    const beforeCopy = dl.blobs.length;
    afterUnlock.press("Save a copy");
    assert.equal(dl.blobs.length, beforeCopy + 1, "M-1: Save a copy missing after lock+unlock");
    const downloaded = await dl.blobs[beforeCopy].text();
    assert.equal(downloaded.includes("Saved before lock."), true, `M-1: downloaded text missing saved version: ${JSON.stringify(downloaded)}`);
    assert.equal(downloaded.includes("Unsaved secret before lock."), false, "M-1: unsaved pre-lock draft leaked into download");
    assert.equal(downloaded.includes("Body line."), false, "M-1: stale pre-save body leaked into download");
    afterUnlock.screen.unmount();
  } finally {
    dl.restore();
  }
});

test("E19b (NEX-72 M-1): local save, sync push, lock, unlock — nothing unsent on device means no notice and no Save a copy", async () => {
  const { client } = await realClient("uid-e19b");
  const { vaultId, id, view } = await seed(client);
  const stalePendingView = { ...view, path: "notes/plan.md", pending: true }; // stale view from before sync+lock
  const shown = (pane) => textOf(pane.screen.output);
  const notice = (pane) => shown(pane).includes("It lives only in this browser until the vault syncs.");
  const copy = (pane) => shown(pane).includes("Save a copy");

  const first = paneMount(client, stalePendingView, { vaultId, offline: true });
  first.press("Edit");
  first.type("Saved then synced before lock.\n");
  first.press("Save");
  assert.equal(
    await until(async () => {
      first.screen.render();
      const rec = await client.store.getItem(vaultId, id);
      return rec !== null && rec.pending !== null && shown(first).includes("Saved");
    }, 4000),
    true,
    "local save before sync never settled",
  );
  assert.equal(notice(first), true, "notice missing before sync");
  first.screen.unmount();
  editorModule.clearBackSave?.();

  // Push to server so device store holds nothing unsent, then lock -> unlock.
  const pushed = await client.engine.syncVault(vaultId);
  assert.ok(pushed.ok, "sync push failed");
  const recAfterSync = await client.store.getItem(vaultId, id);
  assert.equal(recAfterSync.pending, null, "device should have nothing pending after sync");

  // Unlock offline: even if fed the stale pending view, device store says nothing unsent -> no notice, no Save a copy.
  const afterUnlock = paneMount(client, stalePendingView, { vaultId, offline: true });
  afterUnlock.press("Edit");
  assert.equal(
    await until(() => {
      afterUnlock.screen.render();
      return afterUnlock.areas()[0]?.props.value === "Saved then synced before lock.\n";
    }, 2000),
    true,
    `M-1: after push+lock+unlock editor opened on ${JSON.stringify(afterUnlock.areas()[0]?.props.value)}`,
  );
  assert.equal(notice(afterUnlock), false, "M-1: notice appeared when device has nothing unsent");
  assert.equal(copy(afterUnlock), false, "M-1: Save a copy appeared when device has nothing unsent");
  afterUnlock.screen.unmount();

  // Also with a fresh clean view after unlock -> no notice, no Save a copy.
  const freshSynced = await client.noteText(vaultId, id);
  assert.ok(freshSynced.ok && !("code" in freshSynced.value) && freshSynced.value.pending === false, "synced view should be clean");
  const cleanAfterUnlock = paneMount(client, freshSynced.value, { vaultId, offline: true });
  cleanAfterUnlock.press("Edit");
  await flush();
  cleanAfterUnlock.screen.render();
  assert.equal(cleanAfterUnlock.areas()[0]?.props.value, "Saved then synced before lock.\n");
  assert.equal(notice(cleanAfterUnlock), false, "M-1: clean unlock showed unsent notice");
  assert.equal(copy(cleanAfterUnlock), false, "M-1: clean unlock showed Save a copy");
  cleanAfterUnlock.screen.unmount();
});

test("E20 (NEX-72 F-3): Save a copy waits for the device store read instead of downloading the stale pre-save text", async () => {
  const { client, stored } = fakeClient();
  const view = { ...plainView("n-f3-wait", SEED_TEXT), path: "notes/plan.md", pending: true };
  const savedText = SEED_TEXT.replace("Body line.\n", "Saved on device.\n");
  stored.set("v-id\0n-f3-wait", { ...view, text: savedText, pending: true });
  const gate = deferred();
  client.noteText = async (vaultId, id) => {
    await gate.promise;
    const entry = stored.get(`${vaultId}\0${id}`);
    if (entry === undefined) return { ok: true, value: { code: "not-found" } };
    return { ok: true, value: { ...entry } };
  };
  const dl = captureDownloads();
  try {
    const editor = editorMount(client, view, { offline: true });
    // Before the device read settles, clicking Save a copy waits for the read
    // and downloads the device version — never the stale pre-save text.
    editor.press("Save a copy");
    assert.equal(dl.blobs.length, 0, "Save a copy downloaded stale text before the device read settled");
    gate.resolve();
    await flush();
    assert.equal(
      await until(() => {
        editor.screen.render();
        return dl.blobs.length === 1 && editor.areas()[0]?.props.value === "# Hello\n\nSaved on device.\n";
      }, 2000),
      true,
      `Save a copy / editor did not settle on device text (blobs=${dl.blobs.length}, value=${JSON.stringify(editor.areas()[0]?.props.value)})`,
    );
    assert.equal(textOf(editor.screen.output).includes("It lives only in this browser until the vault syncs."), true);
    const downloaded = await dl.blobs[0].text();
    assert.equal(downloaded, savedText);
    assert.equal(downloaded.includes("Body line."), false);
    editor.screen.unmount();
  } finally {
    dl.restore();
  }
});
