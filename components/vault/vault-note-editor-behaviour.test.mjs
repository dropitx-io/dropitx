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
const fireWin = (type, event) => {
  for (const fn of winListeners.get(type) ?? []) fn(event);
};

// The commit abort of E2: the next transaction that opens a store aborts.
const idbProto = globalThis.IDBTransaction.prototype;
const originalObjectStore = idbProto.objectStore;
let abortNext = false;
idbProto.objectStore = function (...args) {
  const objectStore = originalObjectStore.apply(this, args);
  if (abortNext) {
    abortNext = false;
    this.abort();
  }
  return objectStore;
};

runHooksOf("components/vault/vault-note-editor.tsx");
const { VaultNoteEditor, NewNoteDialog } = await import("./vault-note-editor.tsx");

// --- small helpers ----------------------------------------------------------

const flush = async () => {
  for (let round = 0; round < 12; round += 1) await settle();
};
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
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

async function bodyText(init) {
  const body = init === undefined || init === null ? undefined : init.body;
  if (body === undefined || body === null) return "";
  if (typeof body === "string") return body;
  if (typeof body.text === "function") return await body.text();
  return String(body);
}

/** The real wiring: real client, real transport, real IndexedDB store, the engine test crypto. */
async function realClient(uid) {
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
    crypto: makeCrypto(),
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
  return { server, client, bodies };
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

function fakeClient(saveImpl) {
  const saves = [];
  const client = {
    engine: {
      createNote: async () => {
        throw new Error("the editor never creates");
      },
      saveNote: (vaultId, id, text, writtenOn) => {
        saves.push({ id, text, writtenOn });
        return Promise.resolve(saveImpl(saves[saves.length - 1]));
      },
    },
  };
  return { client, saves };
}

function editorMount(client, note, { pause = 60_000 } = {}) {
  const state = { note, client, pause };
  const spies = { moved: [], done: 0 };
  const screen = mount(() =>
    VaultNoteEditor({
      vaultId: "v-id",
      note: state.note,
      client: state.client,
      autosavePauseMs: state.pause,
      onMoved: (copyId) => spies.moved.push(copyId),
      onDone: () => {
        spies.done += 1;
      },
    }),
  );
  const areas = () => findAll(screen.output, "textarea");
  const buttons = () => findAll(screen.output, "button");
  const press = (label) => {
    const button = buttons().find((one) => textOf(one).trim() === label);
    assert.notEqual(button, undefined, `the ${label} button is not on screen`);
    button.props.onClick();
  };
  return { screen, state, spies, areas, buttons, press, type: (value) => areas()[0].props.onChange({ target: { value } }) };
}

// --- the editor state rules and the acceptance lines ------------------------

test("E1 (NEX-68 line 1, editor half): the editor saves with writtenOn = the text it was opened with", async () => {
  const { client } = await realClient("uid-e1");
  const { vaultId, id, view } = await seed(client);
  let captured = null;
  const realSave = client.engine.saveNote.bind(client.engine);
  client.engine.saveNote = (a, b, c, writtenOn) => {
    captured = writtenOn;
    return realSave(a, b, c, writtenOn);
  };
  const editor = editorMount(client, view);
  editor.press("Save"); // nothing typed: the engine answers already-there
  await flush();
  assert.notEqual(captured, null);
  assert.equal(captured.text, view.text);
  const record = await client.store.getItem(vaultId, id);
  assert.equal(record.pending, null); // nothing was written
  assert.equal(toasts.includes("Saved."), false);
});

test("E2 (NEX-68 line 2): a real aborted IndexedDB commit leaves the editor dirty, the next save works", async () => {
  const { client } = await realClient("uid-e2");
  const { vaultId, id, view } = await seed(client);
  const editor = editorMount(client, view);
  editor.type("Edited body.\n");
  abortNext = true;
  editor.press("Save");
  await flush();
  const out = textOf(editor.screen.output);
  assert.equal(out.includes("Your text is kept"), true, "the failure line is not on screen");
  assert.equal(editor.areas()[0].props.value, "Edited body.\n"); // the editor stays dirty
  const mid = await client.store.getItem(vaultId, id);
  assert.equal(mid.pending, null); // nothing was written
  abortNext = false;
  editor.press("Save");
  await flush();
  assert.equal(toasts.includes("Saved."), true);
  const record = await client.store.getItem(vaultId, id);
  assert.notEqual(record.pending, null);
  const opened = await client.crypto.open(record.pending.blob, record.pending.dekWrapped);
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

test("E3 (R1): a sync reload never changes a dirty editor; a clean one takes the newer version", () => {
  const { client } = fakeClient();
  const view = plainView("n-1", SEED_TEXT);
  const editor = editorMount(client, view);
  editor.type("My draft.\n");
  const newer = { ...view, text: "---\npath: plan.md\ndx-save-count: 7\n---\nSynced while away.\n" };
  editor.state.note = newer;
  editor.screen.render();
  assert.equal(editor.areas()[0].props.value, "My draft.\n"); // dirty: the draft stays, the editor stays open
  editor.type(SEED_BODY); // back to the saved body: clean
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
  assert.equal(textOf(editor.screen.output).includes("Saves automatically"), true, "still dirty after typing during the save");
  editor.press("Save"); // the pause saves the rest
  await flush();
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

test("E6 (R4): one save at a time from one editor", async () => {
  const hold = deferred();
  const { client, saves } = fakeClient(() => hold.promise);
  const view = { id: "n-4", text: SEED_TEXT, unreadable: false, path: "plan.md", title: "Hello", tags: [], marks: [], pending: false, pendingDelete: false, conflictCopy: false, neverPush: false, problems: [] };
  const editor = editorMount(client, view);
  editor.type("Once.\n");
  editor.press("Save");
  editor.press("Save");
  editor.screen.render();
  assert.equal(saves.length, 1); // the second press waited
  hold.resolve({ ok: true, value: { kind: "saved", count: 2 } });
  await flush();
  assert.equal(editor.buttons().find((one) => textOf(one) === "Save").props.disabled, false);
});

test("E7 (R5): deleted elsewhere while editing: the draft stays and the save still goes out", async () => {
  const { client, saves } = fakeClient();
  const view = { id: "n-5", text: SEED_TEXT, unreadable: false, path: "plan.md", title: "Hello", tags: [], marks: [], pending: false, pendingDelete: false, conflictCopy: false, neverPush: false, problems: [] };
  const editor = editorMount(client, view);
  editor.type("Kept.\n");
  editor.state.note = null; // the note vanished from the views while the engine settles the tombstone
  editor.screen.render();
  assert.equal(textOf(editor.screen.output).includes("cannot be edited"), true);
  editor.state.note = view; // the note is back (the engine pushed the edit over the tombstone)
  editor.screen.render();
  assert.equal(editor.areas()[0].props.value, "Kept.\n"); // the draft survived the gap
  editor.press("Save");
  await flush();
  assert.equal(saves.length, 1);
  assert.equal(saves[0].writtenOn.text, SEED_TEXT);
  assert.equal(saves[0].text.includes("Kept."), true);
});

test("E8 (change 1): the editor saves by itself after the pause, and never creates twice", async () => {
  const { client } = await realClient("uid-e8");
  const seedOut = await seed(client);
  let creates = 0;
  const realCreate = client.engine.createNote.bind(client.engine);
  client.engine.createNote = (...args) => {
    creates += 1;
    return realCreate(...args);
  };
  let saves = 0;
  const realSave = client.engine.saveNote.bind(client.engine);
  client.engine.saveNote = (...args) => {
    saves += 1;
    return realSave(...args);
  };
  const editor = editorMount(client, seedOut.view, { pause: 15 });
  editor.type("Autosaved.\n");
  await wait(50);
  await flush();
  assert.equal(saves, 1); // the pause saved it
  assert.equal(creates, 1); // only the seed's create, never a second one
  const record = await client.store.getItem(seedOut.vaultId, seedOut.id);
  const opened = await client.crypto.open(record.pending.blob, record.pending.dekWrapped);
  assert.equal(new TextDecoder().decode(opened.plaintext).includes("Autosaved."), true);
});

test("E8b (change 1): the editor saves at once when the tab is hidden", async () => {
  const { client } = await realClient("uid-e8b");
  const seedOut = await seed(client);
  let saves = 0;
  const realSave = client.engine.saveNote.bind(client.engine);
  client.engine.saveNote = (...args) => {
    saves += 1;
    return realSave(...args);
  };
  const editor = editorMount(client, seedOut.view); // pause 60s: only the hidden handler can save
  editor.type("Hidden draft.\n");
  globalThis.document.visibilityState = "hidden";
  fireDoc("visibilitychange", {});
  globalThis.document.visibilityState = "visible";
  await flush();
  assert.equal(saves, 1); // hidden saved it at once
  const record = await client.store.getItem(seedOut.vaultId, seedOut.id);
  const opened = await client.crypto.open(record.pending.blob, record.pending.dekWrapped);
  assert.equal(new TextDecoder().decode(opened.plaintext).includes("Hidden draft."), true);
});

test("E9 (change 4): leaving with unsaved text asks; Leave stays, Save goes with the page", async () => {
  const { client, saves } = fakeClient();
  const view = plainView("n-6", SEED_TEXT);
  const anchor = { getAttribute: () => "/vault/v-id/other" };
  const click = (confirmAnswer) => {
    const event = {
      target: { closest: (selector) => (selector === "a[href]" ? anchor : null) },
      prevented: false,
      preventDefault() {
        this.prevented = true;
      },
      stopPropagation() {},
    };
    globalThis.window.confirm = () => confirmAnswer;
    fireDoc("click", event);
    globalThis.window.confirm = () => true;
    return event;
  };
  const editor = editorMount(client, view);
  // Clean: the click guard is not armed at all.
  fireDoc("click", { target: { closest: () => anchor }, preventDefault() {}, stopPropagation() {} });
  assert.equal(saves.length, 0);
  editor.type("Unsaved.\n");
  const stayed = click(false); // Leave: the guard holds the click, nothing is saved
  await flush();
  assert.equal(stayed.prevented, true);
  assert.equal(saves.length, 0);
  const going = click(true); // Save: the save goes out with the navigation
  await flush();
  assert.equal(going.prevented, false);
  assert.equal(saves.length, 1);
  // The browser Back cannot be held: the editor saves at once.
  editor.type("More unsaved.\n");
  fireWin("popstate", {});
  await flush();
  assert.equal(saves.length, 2);
  // Close and reload: the beforeunload prompt is armed while dirty, gone when clean.
  editor.type("Even more.\n");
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
  const editor = editorMount(client, seedOut.view);
  editor.type(`Before: ${marker}\nAfter.\n`);
  editor.press("Save");
  await flush();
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
  assert.notEqual(record.pending, null); // the save really happened above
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
  const submit = () => findAll(dialog.screen.render(), "form")[0].props.onSubmit({ preventDefault() {} });
  submit();
  submit(); // busy: the second submit is ignored
  await flush();
  assert.equal(creates, 1);
  hold.resolve({ ok: true, value: { id: "new-1" } });
  await flush();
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
