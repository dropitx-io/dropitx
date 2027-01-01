import assert from "node:assert/strict";
import { test } from "node:test";
import { mount, runHooksOf, settle } from "../../lib/test-support/component-harness.mjs";

runHooksOf("components/vault/use-vault-data.ts");
const { useVaultData } = await import("./use-vault-data.ts");

const ok = (value) => Promise.resolve({ ok: true, value });
const working = () => ({
  vaults: () => ok([{ id: "v1" }]),
  notes: () => ok([{ id: "a" }, { id: "b" }]),
  trashCount: () => ok(2),
  waitingDeletes: () => ok(0),
  noteText: (_vault, id) => ok({ id, text: `text of ${id}` }),
});

function reading(client) {
  const props = { itemId: "a", reloadKey: 0 };
  const hook = mount(() => useVaultData(client, "uid-a", "v1", props.itemId, props.reloadKey));
  return {
    props,
    data: async () => {
      hook.render();
      await settle();
      return hook.render();
    },
    atOnce: () => hook.render(),
  };
}

test("the note on screen is never the one of another address", async () => {
  const client = working();
  const read = reading(client);
  assert.equal((await read.data()).note.id, "a");
  client.noteText = () => new Promise(() => {});
  read.props.itemId = "b";
  const next = read.atOnce();
  assert.equal(next.note, null);
  assert.equal(next.noteMissing, false);
});

test("a read that answers locked keeps nothing", async () => {
  const client = working();
  const read = reading(client);
  assert.equal((await read.data()).notes.length, 2);
  const locked = () => Promise.resolve({ ok: false, code: "locked" });
  client.vaults = client.notes = client.trashCount = client.noteText = locked;
  read.props.reloadKey = 1;
  const data = await read.data();
  assert.deepEqual([data.vaults, data.notes, data.trashCount, data.note], [null, null, null, null]);
});

test("a note read that answers locked keeps nothing by itself", async () => {
  const client = working();
  const read = reading(client);
  assert.equal((await read.data()).note.id, "a");
  // The other reads do not answer, so only the note read can clear.
  client.vaults = client.notes = client.trashCount = () => new Promise(() => {});
  client.noteText = () => Promise.resolve({ ok: false, code: "locked" });
  read.props.reloadKey = 1;
  const data = await read.data();
  assert.deepEqual([data.vaults, data.notes, data.trashCount, data.note], [null, null, null, null]);
});

for (const name of ["vaults", "notes", "trashCount", "noteText"]) {
  test(`a ${name} read that throws is reported, and a reload reads again`, async () => {
    const client = working();
    client[name] = () => Promise.reject(new Error("the device refused the read"));
    const read = reading(client);
    assert.equal((await read.data()).failed, true);
    Object.assign(client, working());
    read.props.reloadKey = 1;
    const data = await read.data();
    assert.equal(data.failed, false);
    assert.equal(data.note.id, "a");
    assert.equal(data.notes.length, 2);
  });
}
