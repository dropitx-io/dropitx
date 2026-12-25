// The store contract (K1 to K14), run against every VaultStore.
// `makeStore()` must return a fresh empty store; `extra` may carry helpers a
// backend needs (the IndexedDB name check uses databaseNames).

/**
 * A valid StoredItem with pendings and bytes, for the byte-preserving cases.
 */
function item(overrides = {}) {
  const bytes = new Uint8Array([1, 2, 3, 4]);
  return {
    vaultId: "v1",
    id: "item-1",
    server: { revision: 1, seq: 1, deleted: false, updatedAt: "2026-12-18T00:00:00.000Z" },
    base: { blob: bytes, dekWrapped: "k".repeat(80) },
    highestCount: 1,
    highestCountDigest: "aa".repeat(32),
    pending: { blob: new Uint8Array([9, 8]), dekWrapped: "j".repeat(80), count: 2, pushAtRevision: 1, createdAt: 1, copyOf: null, neverPush: false },
    copiesMade: 0,
    pendingDelete: null,
    aside: null,
    marks: ["refused-version"],
    answered: ["bb".repeat(32)],
    updatedAt: 1,
    ...overrides,
  };
}

function trashEntry(overrides = {}) {
  return {
    entryId: "t1",
    vaultId: "v1",
    itemId: "item-1",
    blob: new Uint8Array([7, 7]),
    dekWrapped: "k".repeat(80),
    count: 2,
    deletedAt: 1000,
    tombstoneRevision: 3,
    ...overrides,
  };
}

function vault(overrides = {}) {
  return {
    id: "v1",
    name: { blob: new Uint8Array([5, 5, 5]), dekWrapped: "k".repeat(80) },
    cursor: 0,
    goneOnServer: false,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

const deepEqualBytes = (a, b) => a.length === b.length && a.every((byte, i) => byte === b[i]);

export function runStoreContract(name, makeStore, extra = {}) {
  const test = extra.test;
  const assert = extra.assert;

  test(`${name} K1: an empty store lists nothing`, async () => {
    const store = await makeStore();
    assert.deepEqual(await store.listVaults(), []);
    assert.deepEqual(await store.listItems("v1"), []);
    assert.equal(await store.getItem("v1", "item-1"), null);
    assert.deepEqual(await store.listTrash("v1"), []);
    assert.equal(await store.getSyncMeta(), null);
  });

  test(`${name} K2: vaults upsert and replace`, async () => {
    const store = await makeStore();
    await store.putVaults([vault()]);
    assert.equal((await store.listVaults()).length, 1);
    await store.putVaults([vault({ cursor: 5 })]);
    const list = await store.listVaults();
    assert.equal(list.length, 1);
    assert.equal(list[0].cursor, 5);
  });

  test(`${name} K3: items round-trip byte for byte and are copied in and out`, async () => {
    const store = await makeStore();
    const original = item();
    await store.commit({ vaultId: "v1", items: [original] });
    // A change to the value after the put does not change the store.
    original.pending.blob[0] = 200;
    original.marks.push("vault-full");
    const read = await store.getItem("v1", "item-1");
    assert.equal(deepEqualBytes(read.pending.blob, new Uint8Array([9, 8])), true);
    assert.deepEqual(read.marks, ["refused-version"]);
    assert.equal(deepEqualBytes(read.base.blob, new Uint8Array([1, 2, 3, 4])), true);
    // A change to the returned value does not change the store.
    read.base.blob[0] = 100;
    read.answered.push("cc".repeat(32));
    const again = await store.getItem("v1", "item-1");
    assert.equal(deepEqualBytes(again.base.blob, new Uint8Array([1, 2, 3, 4])), true);
    assert.deepEqual(again.answered, ["bb".repeat(32)]);
    assert.deepEqual(again.server, { revision: 1, seq: 1, deleted: false, updatedAt: "2026-12-18T00:00:00.000Z" });
  });

  test(`${name} K4: one commit replaces an item and removes another`, async () => {
    const store = await makeStore();
    await store.commit({ vaultId: "v1", items: [item(), item({ id: "item-2", pending: null })] });
    await store.commit({
      vaultId: "v1",
      items: [item({ id: "item-1", pending: null })],
      removedItems: ["item-2"],
    });
    const list = await store.listItems("v1");
    assert.deepEqual(list.map((one) => one.id), ["item-1"]);
    assert.equal(list[0].pending, null);
  });

  test(`${name} K5: a commit's cursor moves that vault's cursor only`, async () => {
    const store = await makeStore();
    await store.putVaults([vault(), vault({ id: "v2" })]);
    await store.commit({ vaultId: "v1", cursor: 42 });
    const list = await store.listVaults();
    assert.deepEqual(list.map((one) => one.cursor).sort((a, b) => a - b), [0, 42]);
    assert.equal(list.find((one) => one.id === "v1").cursor, 42);
    assert.equal(list.find((one) => one.id === "v2").cursor, 0);
  });

  test(`${name} K6: trash entries are per vault and removed by entry id`, async () => {
    const store = await makeStore();
    await store.commit({
      vaultId: "v1",
      trash: [trashEntry(), trashEntry({ entryId: "t2", itemId: "item-2" })],
    });
    await store.putVaults([vault({ id: "v2" })]);
    await store.commit({ vaultId: "v2", trash: [trashEntry({ entryId: "t3", vaultId: "v2" })] });
    assert.deepEqual((await store.listTrash("v1")).map((one) => one.entryId).sort(), ["t1", "t2"]);
    assert.deepEqual((await store.listTrash("v2")).map((one) => one.entryId), ["t3"]);
    await store.removeTrash(["t1"]);
    assert.deepEqual((await store.listTrash("v1")).map((one) => one.entryId), ["t2"]);
  });

  test(`${name} K17: the trash is listed without bytes, and one copy is read with them`, async () => {
    const store = await makeStore();
    assert.deepEqual(await store.listTrashInfo("v1"), []);
    assert.equal(await store.getTrash("v1", "t1"), null);
    const entries = [
      trashEntry({ blob: new Uint8Array(3000).fill(7), digest: "d".repeat(64), label: "kept-aside" }),
      trashEntry({ entryId: "t2", itemId: "item-2", blob: new Uint8Array(0) }),
    ];
    await store.commit({ vaultId: "v1", trash: entries });
    await store.commit({ vaultId: "v2", trash: [trashEntry({ entryId: "t3", vaultId: "v2" })] });
    const infos = await store.listTrashInfo("v1");
    assert.deepEqual(infos.map((one) => one.entryId), (await store.listTrash("v1")).map((one) => one.entryId)); // the same order
    for (const entry of entries) {
      const { blob, ...rest } = entry;
      assert.deepEqual(infos.find((one) => one.entryId === entry.entryId), { ...rest, size: blob.length });
      const read = await store.getTrash("v1", entry.entryId);
      assert.deepEqual({ ...read, blob: [...read.blob] }, { ...entry, blob: [...blob] });
    }
    assert.equal(await store.getTrash("v1", "t3"), null); // a copy of another vault
    const read = await store.getTrash("v1", "t1");
    read.blob[0] = 9;
    assert.equal((await store.getTrash("v1", "t1")).blob[0], 7); // a caller's change stays outside
    await store.removeTrash(["t1"]);
    assert.equal(await store.getTrash("v1", "t1"), null);
    assert.deepEqual((await store.listTrashInfo("v1")).map((one) => one.entryId), ["t2"]);
  });

  test(`${name} K7: a commit is all or nothing`, async () => {
    const store = await makeStore();
    await store.commit({ vaultId: "v1", items: [item()] });
    await assert.rejects(
      store.commit({ vaultId: "v1", items: [item({ id: "" })], removedItems: ["item-1"] }),
    );
    const read = await store.getItem("v1", "item-1");
    assert.notEqual(read, null); // the removal did not happen either
    await assert.rejects(
      store.commit({ vaultId: "v1", items: [item({ id: "item-2", pending: { blob: "not bytes", dekWrapped: "k".repeat(80), count: 1, pushAtRevision: 0, createdAt: 1, copyOf: null, neverPush: false } })] }),
    );
    assert.equal(await store.getItem("v1", "item-2"), null);
    await assert.rejects(store.commit({ vaultId: "", items: [] }));
  });

  test(`${name} K8: removeVault removes its items and trash and leaves other vaults`, async () => {
    const store = await makeStore();
    await store.putVaults([vault(), vault({ id: "v2" })]);
    await store.commit({ vaultId: "v1", items: [item()], trash: [trashEntry()] });
    await store.commit({ vaultId: "v2", items: [item({ vaultId: "v2", id: "item-9" })] });
    await store.removeVault("v1");
    assert.deepEqual((await store.listVaults()).map((one) => one.id), ["v2"]);
    assert.deepEqual(await store.listItems("v1"), []);
    assert.deepEqual(await store.listTrash("v1"), []);
    assert.deepEqual((await store.listItems("v2")).map((one) => one.id), ["item-9"]);
  });

  test(`${name} K9: the sync meta is put, got and cleared`, async () => {
    const store = await makeStore();
    assert.equal(await store.getSyncMeta(), null);
    await store.putSyncMeta({ pausedUntil: 1234 });
    assert.deepEqual(await store.getSyncMeta(), { pausedUntil: 1234 });
    await store.putSyncMeta(null);
    assert.equal(await store.getSyncMeta(), null);
  });

  test(`${name} K9b: a commit writes the waiting ids with the cursor; one without them leaves them`, async () => {
    const store = await makeStore();
    await store.putVaults([vault()]);
    await store.commit({ vaultId: "v1", cursor: 7, reAsk: ["item-2", "item-1"] });
    assert.deepEqual((await store.listVaults())[0].reAsk, ["item-2", "item-1"]); // the order is the wait
    await store.commit({ vaultId: "v1", cursor: 8 });
    assert.deepEqual([(await store.listVaults())[0].cursor, (await store.listVaults())[0].reAsk], [8, ["item-2", "item-1"]]);
    await store.commit({ vaultId: "v1", reAsk: [] });
    assert.deepEqual([(await store.listVaults())[0].cursor, (await store.listVaults())[0].reAsk], [8, []]);
    await assert.rejects(store.commit({ vaultId: "v1", cursor: 9, reAsk: [""] }));
    assert.equal((await store.listVaults())[0].cursor, 8); // all of it is written or none
  });

  test(`${name} K10: stores of one uid share data; another uid sees nothing`, async () => {
    if (!extra.openSharedUidPair) return; // the memory store has no uid; this case is for the IndexedDB backend
    const [shared, reopened, other] = await extra.openSharedUidPair();
    await shared.putVaults([vault()]);
    assert.deepEqual((await reopened.listVaults()).map((one) => one.id), ["v1"]);
    assert.deepEqual(await other.listVaults(), []);
  });

  test(`${name} K11: 450 items of 2 KB commit and list under 2 s`, async () => {
    const store = await makeStore();
    const started = performance.now();
    const items = [];
    for (let i = 0; i < 450; i += 1) {
      const id = `item-${String(i).padStart(4, "0")}`;
      items.push(item({ id, pending: { blob: new Uint8Array(2048), dekWrapped: "k".repeat(80), count: 1, pushAtRevision: 0, createdAt: 1, copyOf: null, neverPush: false } }));
    }
    await store.commit({ vaultId: "v1", items });
    const list = await store.listItems("v1");
    const elapsed = performance.now() - started;
    assert.equal(list.length, 450);
    assert.ok(elapsed < 2000, `${name} took ${elapsed} ms`);
  });

  test(`${name} K12: listItems order is by id`, async () => {
    const store = await makeStore();
    await store.commit({
      vaultId: "v1",
      items: [item({ id: "c" }), item({ id: "a" }), item({ id: "b" })],
    });
    assert.deepEqual((await store.listItems("v1")).map((one) => one.id), ["a", "b", "c"]);
  });

  test(`${name} K13: the database is named after the uid, as given`, async () => {
    if (!extra.databaseNames) return; // only the IndexedDB backend has a database name
    await extra.openOddUidStore("Uid-With_Case ");
    const names = await extra.databaseNames();
    assert.equal(names.includes("dropitx-vault:Uid-With_Case "), true);
  });

  test(`${name} K14: the database holds exactly the four object stores`, async () => {
    if (!extra.openTrackedStore) return; // only the IndexedDB backend has object stores
    const storeNames = await extra.openTrackedStore();
    assert.deepEqual([...storeNames].sort(), ["items", "meta", "trash", "vaults"]);
  });

  test(`${name} K15: the r7 fields round-trip; a record stored without them reads as 0`, async () => {
    const store = await makeStore();
    await store.commit({
      vaultId: "v1",
      items: [
        item({ id: "with", copiesMade: 3, aside: { blob: new Uint8Array([5]), dekWrapped: null, digest: "cc".repeat(32), revision: 2, seq: 2, keptAt: 777 } }),
        item({ id: "without", copiesMade: undefined, aside: { blob: new Uint8Array([6]), dekWrapped: null, digest: "dd".repeat(32), revision: 3, seq: 3 } }),
      ],
    });
    const withFields = await store.getItem("v1", "with");
    assert.equal(withFields.copiesMade, 3); // carried
    assert.equal(withFields.aside.keptAt, 777); // carried
    const withoutFields = await store.getItem("v1", "without");
    // The store does not invent the fields: the reader sees them absent and
    // reads 0 (the engine reads copiesMade ?? 0 and keptAt ?? 0).
    assert.equal(withoutFields.copiesMade, undefined);
    assert.equal(withoutFields.aside.keptAt, undefined);
    assert.equal(withoutFields.copiesMade ?? 0, 0);
    assert.equal(withoutFields.aside.keptAt ?? 0, 0);
  });

  test(`${name} K16: a trash entry's r7a fields round-trip; an entry stored without them reads as before`, async () => {
    const store = await makeStore();
    await store.commit({
      vaultId: "v1",
      trash: [
        trashEntry({ entryId: "t10", digest: "ee".repeat(32), label: "kept-aside" }),
        trashEntry({ entryId: "t11" }),
      ],
    });
    const entries = await store.listTrash("v1");
    const withFields = entries.find((one) => one.entryId === "t10");
    assert.equal(withFields.digest, "ee".repeat(32)); // carried
    assert.equal(withFields.label, "kept-aside"); // carried
    const withoutFields = entries.find((one) => one.entryId === "t11");
    // The store does not invent the fields: an entry stored without them reads as before.
    assert.equal(withoutFields.digest, undefined);
    assert.equal(withoutFields.label, undefined);
    // The blob is still copied on the way in and out.
    withFields.blob[0] = 200;
    const again = await store.listTrash("v1");
    assert.equal(again.find((one) => one.entryId === "t10").blob[0], 7);
  });
}
