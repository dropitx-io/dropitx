// The export button on the vault columns: the download lands with the right
// bytes and name, the toasts say what happened, a note's marker reaches the
// zip and nowhere else, and a lock, a pagehide and an unmount drop what is
// left. The module-level rules live in markdown-export.test.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import "fake-indexeddb/auto";
import { findAll, mount, part, runHooksOf, settle, standIn, textOf } from "../../lib/test-support/component-harness.mjs";
import { createFakeVaultServer } from "../../lib/vault/testing/fake-vault-server.ts";
import { openVaultStore } from "../../lib/vault/indexeddb-store.ts";
import { openVaultClient } from "../../lib/vault/client.ts";
import { encryptItem, decryptItem } from "../../lib/crypto/item.ts";
import { b64urlEncode, b64urlDecode, concatBytes } from "../../lib/crypto/bytes.ts";
import { readZip } from "../../lib/vault/testing/read-zip.mjs";

// --- the browser surfaces a node process does not have ----------------------

const toasts = [];
const docListeners = new Map();
const winListeners = new Map();
const localEntries = new Map();
const objectUrls = new Map();
const revoked = [];
const downloads = [];
let urlSeq = 0;

function track(map, type, fn) {
  (map.get(type) ?? map.set(type, []).get(type)).push(fn);
}
function untrack(map, type, fn) {
  const list = map.get(type);
  const at = list ? list.indexOf(fn) : -1;
  if (list && at !== -1) list.splice(at, 1);
}
const fireWin = (type, event) => {
  for (const fn of winListeners.get(type) ?? []) fn(event);
};
// The surfaces are module-level: every test starts with them empty.
const resetSurfaces = () => {
  toasts.length = 0;
  downloads.length = 0;
  revoked.length = 0;
  urlSeq = 0;
  objectUrls.clear();
  localEntries.clear();
  winListeners.clear();
  docListeners.clear();
};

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
globalThis.window = {
  addEventListener: (type, fn) => track(winListeners, type, fn),
  removeEventListener: (type, fn) => untrack(winListeners, type, fn),
  confirm: () => true,
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (id) => clearTimeout(id),
};
globalThis.document = {
  visibilityState: "visible",
  addEventListener: (type, fn) => track(docListeners, type, fn),
  removeEventListener: (type, fn) => untrack(docListeners, type, fn),
  createElement: () => ({
    href: "",
    download: "",
    click() {
      downloads.push({ href: this.href, download: this.download });
    },
    remove() {},
  }),
  body: { appendChild() {}, removeChild() {} },
};
Object.assign(globalThis.URL, {
  createObjectURL: (blob) => {
    const url = `blob:test-${(urlSeq += 1)}`;
    objectUrls.set(url, blob);
    return url;
  },
  revokeObjectURL: (url) => {
    revoked.push(url);
    objectUrls.delete(url);
  },
});

// A bounded wait for async outcomes (CI is slower than a dev laptop).
const until = async (fn, ms = 4000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return fn();
};
const flush = async () => {
  for (let round = 0; round < 12; round += 1) await settle();
};

// --- the page's edges, as stand-ins -----------------------------------------

standIn("sonner", {
  toast: Object.assign((message) => toasts.push(String(message)), {
    success: (message) => toasts.push(String(message)),
    error: (message) => toasts.push(String(message)),
  }),
});
standIn("@/components/ui/button", {
  Button: ({ children, onClick, disabled, ...rest }) => ({ type: "button", props: { ...rest, onClick, disabled: disabled === true, children } }),
});
standIn("@/components/ui/popover", { Popover: part("Popover"), PopoverContent: part("PopoverContent"), PopoverTrigger: part("PopoverTrigger") });
standIn("@/components/app-shell/shell-skeleton", { Bar: part("Bar") });
standIn("@/components/vault/use-vault-sync", { useVaultSync: () => ({ state: { kind: "synced" }, syncNow: () => {} }) });
standIn("@/components/vault/vault-note-list", { VaultNoteList: part("VaultNoteList") });
standIn("@/components/vault/vault-note-pane", { VaultNotePane: part("VaultNotePane") });
standIn("@/components/vault/vault-switcher", { VaultSwitcher: part("VaultSwitcher") });
standIn("@/components/vault/vault-sync-status", { VaultSyncStatus: part("VaultSyncStatus") });
standIn("@/components/vault/vault-tree", { VaultTree: part("VaultTree"), TRASH_FOLDER: "/trash" });
runHooksOf("components/vault/vault-columns.tsx", "components/vault/use-vault-export.ts");
const { Button } = await import("@/components/ui/button");
const { VaultColumns } = await import("./vault-columns.tsx");

// --- the real wiring, as the editor test builds it ---------------------------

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

async function realClient(uid) {
  resetSurfaces();
  const crypto = makeCrypto();
  const server = createFakeVaultServer({ now: () => 1_000_000, writesPerMinute: Infinity });
  const bodies = [];
  const fetchFn = async (path, init) => {
    bodies.push({ path, text: await bodyText(init) });
    return server.fetch(path, init);
  };
  const session = {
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
  };
  const client = await openVaultClient({
    uid,
    currentUid: () => uid,
    store: await openVaultStore(uid),
    fetchFn,
    crypto,
    session,
    timeoutMs: 5000,
  });
  return { client, bodies, session };
}

const SEED_TEXT = "---\npath: plan.md\ndx-save-count: 1\n---\n# Hello\n\nBody line.\n";

async function seed(client, text = SEED_TEXT) {
  const vaultId = (await client.engine.createVault(null)).value.id;
  const id = (await client.engine.createNote(vaultId, text)).value.id;
  const synced = await client.engine.syncVault(vaultId);
  assert.ok(synced.ok, "the seed sync failed");
  return { vaultId, id };
}

async function mountColumns(client, { vaultName = null } = {}) {
  const listed = await client.notes((await client.store.listVaults())[0].id);
  assert.ok(listed.ok, "the list read failed");
  const notes = listed.value;
  const vaultId = (await client.store.listVaults())[0].id;
  const screen = mount(() =>
    VaultColumns({
      vaultId,
      itemId: null,
      vaults: [{ id: vaultId, name: vaultName, nameUnreadable: false, goneOnServer: false, items: notes.length, updatedAt: 0 }],
      notes,
      trashCount: 0,
      note: null,
      noteMissing: false,
      progress: null,
      onRename() {},
      onCreate() {},
      onSelectVault() {},
      client,
    }),
  );
  const buttons = () => findAll(screen.output, Button);
  const press = (label) => {
    const button = buttons().find((one) => textOf(one).trim() === label);
    assert.notEqual(button, undefined, `the ${label} button is not on screen`);
    button.props.onClick();
    screen.render();
  };
  const packing = () => buttons().some((one) => one.props.disabled === true);
  return { screen, press, packing };
}

const zipBytesOf = async (blob) => new Uint8Array(await blob.arrayBuffer());

test("the export downloads the zip, says so, and releases the object URL", async () => {
  const { client } = await realClient("uid-be-1");
  await seed(client);
  const { screen, press, packing } = await mountColumns(client);
  press("Export");
  assert.equal(
    await until(async () => {
      screen.render();
      return downloads.length >= 1;
    }),
    true,
    "no download started",
  );
  assert.equal(downloads[0].download, "vault.zip");
  const zip = readZip(await zipBytesOf(objectUrls.get(downloads[0].href)));
  assert.deepEqual(zip.list.map((one) => one.name), ["plan.md"]);
  assert.deepEqual(toasts, ["Saved 1 note to vault.zip."]);
  assert.equal(
    await until(async () => {
      await flush();
      return revoked.length >= 1;
    }, 5000),
    true,
    "the object URL was not released after the download",
  );
  assert.equal(objectUrls.size, 0, "the object URL stayed live");
  assert.equal(packing(), false, "the button stayed disabled after the export");
});

test("the file name is the vault's name, without path parts", async () => {
  const { client } = await realClient("uid-be-2");
  await seed(client);
  const { screen, press } = await mountColumns(client, { vaultName: "Alpha/Beta" });
  press("Export");
  assert.equal(
    await until(async () => {
      screen.render();
      return downloads.length >= 1;
    }),
    true,
    "no download started",
  );
  assert.equal(downloads[0].download, "AlphaBeta.zip");
});

test("a note's marker reaches the zip and nowhere else", async () => {
  const marker = "MARKER nex75 export probe 7f3a9c1e";
  const { client, bodies } = await realClient("uid-be-3");
  await seed(client, `---\npath: plan.md\ndx-save-count: 1\n---\nBefore: ${marker}\nAfter.\n`);
  const lines = [];
  const original = {};
  for (const name of ["log", "info", "warn", "error"]) {
    original[name] = console[name];
    console[name] = (...args) => lines.push(args.map(String).join(" "));
  }
  const { screen, press } = await mountColumns(client);
  const requestsBefore = bodies.length;
  press("Export");
  assert.equal(
    await until(async () => {
      screen.render();
      return downloads.length >= 1;
    }),
    true,
    "no download started",
  );
  for (const name of ["log", "info", "warn", "error"]) console[name] = original[name];
  const blob = objectUrls.get(downloads[0].href) ?? objectUrls.get(revoked[0]);
  assert.notEqual(blob, undefined, "the downloaded blob was gone before it was read");
  const bytes = await zipBytesOf(blob);
  readZip(bytes);
  assert.equal(Buffer.from(bytes).toString("utf8").includes(marker), true, "the marker is not in the zip");
  const haystacks = [];
  for (const [key, value] of localEntries) haystacks.push(`${key}=${value}`);
  for (const item of await client.store.listItems((await client.store.listVaults())[0].id)) {
    if (item.pending !== null) haystacks.push(Buffer.from(item.pending.blob).toString("latin1"), item.pending.dekWrapped);
    if (item.base !== null) haystacks.push(Buffer.from(item.base.blob).toString("latin1"));
  }
  for (const entry of await client.store.listTrash((await client.store.listVaults())[0].id)) {
    haystacks.push(Buffer.from(entry.blob).toString("latin1"));
  }
  for (const one of bodies) haystacks.push(`${one.path} ${one.text}`);
  haystacks.push(...toasts, ...lines, ...revoked, ...downloads.map((one) => `${one.href} ${one.download}`), ...objectUrls.keys());
  for (const haystack of haystacks) {
    assert.equal(haystack.includes(marker), false, "the marker reached plain text outside the zip");
  }
  assert.equal(bodies.length, requestsBefore, "a request left the device during the export");
});

test("a lock before the click builds nothing and says nothing", async () => {
  const { client, session } = await realClient("uid-be-4");
  await seed(client);
  const { screen, press, packing } = await mountColumns(client);
  session.unlocked = false;
  press("Export");
  assert.equal(
    await until(async () => {
      screen.render();
      return !packing();
    }),
    true,
    "the export never finished",
  );
  assert.equal(downloads.length, 0, "a lock still downloaded");
  assert.deepEqual(toasts, [], "a lock still toasted");
  assert.equal(objectUrls.size, 0, "a lock still made an object URL");
});

test("an empty vault says nothing to export yet", async () => {
  const { client } = await realClient("uid-be-5");
  await client.engine.createVault(null);
  const { screen, press } = await mountColumns(client);
  press("Export");
  assert.equal(
    await until(async () => {
      screen.render();
      return toasts.length >= 1;
    }),
    true,
    "the empty vault never answered",
  );
  assert.deepEqual(toasts, ["Nothing to export yet."]);
  assert.equal(downloads.length, 0);
});

test("a pagehide releases the object URL at once", async () => {
  const { client } = await realClient("uid-be-6");
  await seed(client);
  const { screen, press } = await mountColumns(client);
  press("Export");
  assert.equal(
    await until(async () => {
      screen.render();
      return downloads.length >= 1;
    }),
    true,
    "no download started",
  );
  fireWin("pagehide", {});
  assert.equal(
    await until(async () => {
      await flush();
      return revoked.length >= 1;
    }),
    true,
    "the pagehide did not release the object URL",
  );
  assert.equal(objectUrls.size, 0);
});

test("a vault switch stops the old run and re-arms the button", async () => {
  resetSurfaces();
  const views = [];
  const calls = [];
  for (let i = 0; i < 20; i += 1) {
    views.push({
      id: `n-${i}`,
      path: `folder/note-${i}.md`,
      title: `Note ${i}`,
      tags: [],
      marks: [],
      pending: false,
      pendingDelete: false,
      conflictCopy: false,
      neverPush: false,
      updatedAt: 0,
      unreadable: false,
      problems: [],
      seq: i,
    });
  }
  const client = {
    notes: async () => ({ ok: true, value: views }),
    noteText: async (_vaultId, id) => {
      calls.push(id);
      await new Promise((resolve) => setTimeout(resolve, 5));
      return {
        ok: true,
        value: {
          id,
          text: `---\npath: folder/note-x.md\ndx-save-count: 1\n---\nBody.\n`,
          path: null,
          title: "",
          tags: [],
          marks: [],
          pending: false,
          pendingDelete: false,
          conflictCopy: false,
          neverPush: false,
          problems: [],
          unreadable: false,
        },
      };
    },
  };
  const state = { vaultId: "v-1" };
  const screen = mount(() =>
    VaultColumns({
      vaultId: state.vaultId,
      itemId: null,
      vaults: [{ id: "v-1", name: null, nameUnreadable: false, goneOnServer: false, items: 20, updatedAt: 0 }],
      notes: views,
      trashCount: 0,
      note: null,
      noteMissing: false,
      progress: null,
      onRename() {},
      onCreate() {},
      onSelectVault() {},
      client,
    }),
  );
  const buttons = () => findAll(screen.output, Button);
  const exportButton = () => buttons().find((one) => one.props.onClick !== undefined);
  assert.notEqual(exportButton(), undefined, "the Export button is not on screen");
  exportButton().props.onClick();
  screen.render();
  await new Promise((resolve) => setTimeout(resolve, 30)); // a few notes are in flight
  state.vaultId = "v-2";
  screen.render(); // the switch runs its effect
  await new Promise((resolve) => setTimeout(resolve, 300)); // the old build would finish all 20 here
  screen.render();
  assert.equal(calls.length < 10, true, `the old run went on reading notes (${calls.length} of 20)`);
  const button = exportButton();
  assert.equal(button.props.disabled, false, "the button stayed disabled after the vault switch");
  assert.equal(textOf(button).trim(), "Export", `the button still says ${textOf(button).trim()}`);
  assert.equal(downloads.length, 0, "the superseded run still downloaded");
});

test("an unmount releases the object URL", async () => {
  const { client } = await realClient("uid-be-7");
  await seed(client);
  const { screen, press } = await mountColumns(client);
  press("Export");
  assert.equal(
    await until(async () => {
      screen.render();
      return downloads.length >= 1;
    }),
    true,
    "no download started",
  );
  screen.unmount();
  assert.equal(
    await until(async () => {
      await flush();
      return revoked.length >= 1;
    }),
    true,
    "the unmount did not release the object URL",
  );
  assert.equal(objectUrls.size, 0);
});
