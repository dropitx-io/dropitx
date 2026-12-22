// The fake vault server through the real HTTP transport (brief rows R1 to
// R14). Rows that name requests the transport may not send (a non-number
// cursor, a malformed wrapped key, a missing expected_revision) go straight
// to the server's fetchFn, which is the server-side shape those rows check.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createFakeVaultServer } from "./fake-vault-server.ts";
import { createVaultTransport } from "../transport-http.ts";

const ITEM_A = "33333333-3333-4333-8333-333333333333";
const ITEM_B = "44444444-4444-4444-8444-444444444444";
const ITEM_C = "55555555-5555-4555-8555-555555555555";
const DEK = "k".repeat(80);
const DEK2 = "j".repeat(80);

function container(bytes, total = 16 + bytes.length) {
  const out = new Uint8Array(total);
  out.set([0x44, 0x58, 0x45, 0x31]); // DXE1
  out.set(bytes, 4);
  return out;
}

function nameContainer(seed) {
  return Buffer.from(container([seed, seed, seed])).toString("base64");
}

const notDxe1 = new Uint8Array(20).fill(7);

async function createVaultOver(t, { name = null, dek = null } = {}) {
  return t.createVault({ name, name_dek_wrapped: dek });
}

async function putOver(t, vaultId, itemId, bytes, { dek = DEK, expected = 0 } = {}) {
  return t.putItem(vaultId, itemId, { container: bytes, dek_wrapped: dek, expected_revision: expected });
}

async function jsonOf(promise) {
  const res = await promise;
  const body = await res.json();
  return { status: res.status, body, headers: res.headers };
}

test("R1: vault creates, the shape, and the vault limit", async () => {
  const server = createFakeVaultServer({ vaultLimit: 2 });
  const t = createVaultTransport({ fetchFn: server.fetch });
  const first = await createVaultOver(t);
  assert.equal(first.ok, true);
  if (first.ok) {
    assert.match(first.value.id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    assert.equal(first.value.cursor, 0);
    assert.equal(first.value.name, null);
    assert.equal(first.value.name_dek_wrapped, null);
  }
  const nameB64 = nameContainer(1);
  const second = await createVaultOver(t, { name: nameB64, dek: DEK });
  assert.equal(second.ok, true);
  if (second.ok) {
    assert.equal(second.value.name, nameB64);
    assert.equal(second.value.name_dek_wrapped, DEK);
  }
  const third = await createVaultOver(t);
  assert.deepEqual(third, {
    ok: false,
    refusal: { code: "vault_limit_reached", vault_limit: 2, vault_count: 2 },
  });
});

test("R2: vault name validation", async () => {
  const server = createFakeVaultServer();
  const t = createVaultTransport({ fetchFn: server.fetch });
  const onlyName = await t.createVault({ name: nameContainer(1), name_dek_wrapped: null });
  assert.deepEqual(onlyName, { ok: false, refusal: { code: "bad_request", server_code: "invalid_name" } });

  const direct = (body) => server.fetch("/api/vaults", { method: "POST", body: JSON.stringify(body) });
  const notBase64 = await jsonOf(direct({ name: "plain text", name_dek_wrapped: DEK }));
  assert.equal(notBase64.status, 400);
  assert.equal(notBase64.body.detail.code, "invalid_name");

  const noMagic = await jsonOf(direct({ name: Buffer.from(notDxe1).toString("base64"), name_dek_wrapped: DEK }));
  assert.equal(noMagic.status, 400);
  assert.equal(noMagic.body.detail.code, "bad_container");

  const bigName = await jsonOf(direct({ name: Buffer.from(new Uint8Array(4097)).toString("base64"), name_dek_wrapped: DEK }));
  assert.equal(bigName.status, 413);
  assert.equal(bigName.body.detail.code, "name_too_large");
  assert.equal(bigName.body.detail.max_bytes, 4096);
});

test("R3: the list is oldest first with the limit", async () => {
  const server = createFakeVaultServer({ vaultLimit: 3 });
  const t = createVaultTransport({ fetchFn: server.fetch });
  const ids = [];
  for (let i = 0; i < 3; i++) {
    const created = await createVaultOver(t, { name: nameContainer(i), dek: DEK });
    if (created.ok) ids.push(created.value.id);
  }
  const list = await t.listVaults();
  assert.equal(list.ok, true);
  if (list.ok) {
    assert.equal(list.value.vault_limit, 3);
    assert.deepEqual(list.value.vaults.map((vault) => vault.id), ids);
  }
});

test("R4: get, patch, clear, delete, and the two 404s", async () => {
  const server = createFakeVaultServer();
  const t = createVaultTransport({ fetchFn: server.fetch });
  const created = await createVaultOver(t);
  assert.equal(created.ok, true);
  const id = created.ok ? created.value.id : "";

  const got = await t.listVaults(); // the transport has no getVault; read through the fake's own answer
  const directGet = await jsonOf(server.fetch(`/api/vaults/${id}`));
  assert.equal(directGet.status, 200);
  assert.equal(directGet.body.name, null);
  assert.equal(got.ok, true);

  const nameB64 = nameContainer(9);
  const patched = await t.renameVault(id, { name: nameB64, name_dek_wrapped: DEK });
  assert.equal(patched.ok, true);
  if (patched.ok) assert.equal(patched.value.name, nameB64);

  const cleared = await t.renameVault(id, { name: null, name_dek_wrapped: null });
  assert.equal(cleared.ok, true);
  if (cleared.ok) {
    assert.equal(cleared.value.name, null);
    assert.equal(cleared.value.name_dek_wrapped, null);
  }

  const deleted = await t.deleteVault(id);
  assert.deepEqual(deleted, { ok: true, value: null });

  const gone = await jsonOf(server.fetch(`/api/vaults/${id}`));
  assert.equal(gone.status, 404);
  assert.equal(gone.body.detail.code, "vault_not_found");

  const malformed = await jsonOf(server.fetch("/api/vaults/not-a-uuid"));
  assert.equal(malformed.status, 404);
  assert.equal(malformed.body.detail.code, "vault_not_found");
});

test("R5: paging five items two at a time", async () => {
  const server = createFakeVaultServer();
  const t = createVaultTransport({ fetchFn: server.fetch });
  const created = await createVaultOver(t);
  const v = created.ok ? created.value.id : "";
  for (const itemId of [ITEM_A, ITEM_B, ITEM_C]) {
    await putOver(t, v, itemId, container([1]));
  }
  // five items: two more ids
  const id4 = "66666666-6666-4666-8666-666666666666";
  const id5 = "77777777-7777-4777-8777-777777777777";
  await putOver(t, v, id4, container([2]));
  await putOver(t, v, id5, container([3]));

  const page1 = await t.pull(v, 0, 2);
  assert.equal(page1.ok, true);
  if (page1.ok) {
    assert.equal(page1.value.items.length, 2);
    assert.equal(page1.value.has_more, true);
    assert.equal(page1.value.cursor, page1.value.items[1].seq);
  }
  const page2 = await t.pull(v, page1.ok ? page1.value.cursor : 0, 2);
  assert.equal(page2.ok, true);
  if (page2.ok) {
    assert.equal(page2.value.items.length, 2);
    assert.equal(page2.value.has_more, true);
    assert.equal(page2.value.cursor, page2.value.items[1].seq);
  }
  const page3 = await t.pull(v, page2.ok ? page2.value.cursor : 0, 2);
  assert.equal(page3.ok, true);
  if (page3.ok) {
    assert.equal(page3.value.items.length, 1);
    assert.equal(page3.value.has_more, false);
  }
  const page4 = await t.pull(v, page3.ok ? page3.value.cursor : 0, 2);
  assert.equal(page4.ok, true);
  if (page4.ok) {
    assert.equal(page4.value.items.length, 0);
    assert.equal(page4.value.cursor, page3.ok ? page3.value.cursor : -1);
    assert.equal(page4.value.has_more, false);
  }
});

test("R6: a pull shows each item once at its latest state; the query is validated", async () => {
  const server = createFakeVaultServer();
  const t = createVaultTransport({ fetchFn: server.fetch });
  const created = await createVaultOver(t);
  const v = created.ok ? created.value.id : "";
  await putOver(t, v, ITEM_A, container([1]));
  await putOver(t, v, ITEM_A, container([2]), { expected: 1 });
  await putOver(t, v, ITEM_A, container([3]), { expected: 2 });
  await putOver(t, v, ITEM_B, container([4]));
  const del = await t.deleteItem(v, ITEM_B, 1);
  assert.equal(del.ok, true);

  const pull = await t.pull(v, 0, 100);
  assert.equal(pull.ok, true);
  if (pull.ok) {
    assert.equal(pull.value.items.length, 2);
    const a = pull.value.items[0];
    assert.deepEqual(a.blob, container([3]));
    assert.equal(a.revision, 3);
    const b = pull.value.items[1];
    assert.equal(b.deleted, true);
    assert.equal(b.blob, null);
    assert.equal(b.dek_wrapped, null);
    assert.equal(pull.value.cursor, b.seq);
    assert.equal(pull.value.has_more, false);
  }

  const abc = await jsonOf(server.fetch(`/api/vaults/${v}/changes?since=abc&limit=100`));
  assert.equal(abc.status, 400);
  assert.equal(abc.body.detail.code, "invalid_cursor");

  const negative = await jsonOf(server.fetch(`/api/vaults/${v}/changes?since=-1&limit=100`));
  assert.equal(negative.status, 400);
  assert.equal(negative.body.detail.code, "invalid_cursor");

  const zeroLimit = await jsonOf(server.fetch(`/api/vaults/${v}/changes?since=0&limit=0`));
  assert.equal(zeroLimit.status, 400);
  assert.equal(zeroLimit.body.detail.code, "invalid_limit");

  const bigLimit = await jsonOf(server.fetch(`/api/vaults/${v}/changes?since=0&limit=201`));
  assert.equal(bigLimit.status, 400);
  assert.equal(bigLimit.body.detail.code, "invalid_limit");
});

test("R7: the byte budget stops the page after the first item", async () => {
  const server = createFakeVaultServer({ pageByteBudget: 1000 });
  const t = createVaultTransport({ fetchFn: server.fetch });
  const created = await createVaultOver(t);
  const v = created.ok ? created.value.id : "";
  for (const itemId of [ITEM_A, ITEM_B, ITEM_C]) {
    await putOver(t, v, itemId, container(new Uint8Array(584), 600));
  }
  const pull = await t.pull(v, 0, 200);
  assert.equal(pull.ok, true);
  if (pull.ok) {
    assert.equal(pull.value.items.length, 1);
    assert.equal(pull.value.has_more, true);
  }
});

test("R8: put creates, replaces, and refuses a stale or duplicate push", async () => {
  const server = createFakeVaultServer();
  const t = createVaultTransport({ fetchFn: server.fetch });
  const created = await createVaultOver(t);
  const v = created.ok ? created.value.id : "";

  const create = await putOver(t, v, ITEM_A, container([1]));
  assert.equal(create.ok, true);
  if (create.ok) {
    assert.equal(create.value.created, true);
    assert.equal(create.value.meta.revision, 1);
    assert.equal(create.value.meta.seq, 1);
    assert.equal(create.value.meta.deleted, false);
    assert.equal(create.value.meta.size_bytes, 17);
  }

  const replace = await putOver(t, v, ITEM_A, container([2]), { expected: 1, dek: DEK2 });
  assert.equal(replace.ok, true);
  if (replace.ok) {
    assert.equal(replace.value.created, false);
    assert.equal(replace.value.meta.revision, 2);
    assert.equal(replace.value.meta.seq, 2);
  }

  const stale = await putOver(t, v, ITEM_A, container([3]), { expected: 1 });
  assert.equal(stale.ok, false);
  if (!stale.ok && stale.refusal.code === "revision_conflict") {
    assert.equal(stale.refusal.current_revision, 2);
    assert.equal(stale.refusal.current.kind, "item");
    if (stale.refusal.current.kind === "item") {
      assert.deepEqual(stale.refusal.current.item.blob, container([2]));
      assert.equal(stale.refusal.current.item.dek_wrapped, DEK2);
    }
  } else {
    assert.fail("the stale push was not a revision_conflict");
  }

  const duplicate = await putOver(t, v, ITEM_A, container([4]));
  assert.equal(duplicate.ok, false);
  if (!duplicate.ok && duplicate.refusal.code === "revision_conflict") {
    assert.equal(duplicate.refusal.current.kind, "item");
  } else {
    assert.fail("the duplicate create was not a revision_conflict");
  }

  const unknown = await putOver(t, v, ITEM_C, container([5]), { expected: 5 });
  assert.deepEqual(unknown, { ok: false, refusal: { code: "item_not_found" } });
});

test("R9: the server's put refusals", async () => {
  const server = createFakeVaultServer({ itemLimit: 2 });
  const t = createVaultTransport({ fetchFn: server.fetch });
  const created = await createVaultOver(t);
  const v = created.ok ? created.value.id : "";

  const directPut = async (itemId, bytes, dek, expected) => {
    const form = new FormData();
    form.append("file", new Blob([bytes], { type: "application/octet-stream" }), "item.dxe");
    form.append("dek_wrapped", dek);
    if (expected !== null) form.append("expected_revision", expected);
    return jsonOf(server.fetch(`/api/vaults/${v}/items/${itemId}`, { method: "PUT", body: form }));
  };

  const noMagic = await directPut(ITEM_A, notDxe1, DEK, null);
  assert.equal(noMagic.status, 400);
  assert.equal(noMagic.body.detail.code, "bad_container");

  const withEquals = await directPut(ITEM_A, container([1]), "k".repeat(79) + "=", null);
  assert.equal(withEquals.status, 400);
  assert.equal(withEquals.body.detail.code, "invalid_base64url");

  const shortDek = await directPut(ITEM_A, container([1]), "k".repeat(79), null);
  assert.equal(shortDek.status, 400);
  assert.equal(shortDek.body.detail.code, "invalid_length");

  const underscore = await directPut(ITEM_A, container([1]), DEK, "1_0");
  assert.equal(underscore.status, 400);
  assert.equal(underscore.body.detail.code, "invalid_expected_revision");

  const tooLarge = await directPut(ITEM_A, container([1], 10 * 1024 * 1024 + 1), DEK, null);
  assert.equal(tooLarge.status, 413);
  assert.equal(tooLarge.body.detail.code, "item_too_large");
  assert.equal(tooLarge.body.detail.max_bytes, 10485760);

  await directPut(ITEM_A, container([1]), DEK, null);
  await directPut(ITEM_B, container([2]), DEK, null);
  const form = new FormData();
  form.append("file", new Blob([container([3])], { type: "application/octet-stream" }), "item.dxe");
  form.append("dek_wrapped", DEK);
  const overLimit = await jsonOf(server.fetch(`/api/vaults/${v}/items/${ITEM_C}`, { method: "PUT", body: form }));
  assert.equal(overLimit.status, 403);
  assert.equal(overLimit.body.detail.code, "item_limit_reached");
  assert.equal(overLimit.body.detail.item_limit, 2);
});

test("R10: deletes, tombstones, and the restore push", async () => {
  const server = createFakeVaultServer();
  const t = createVaultTransport({ fetchFn: server.fetch });
  const created = await createVaultOver(t);
  const v = created.ok ? created.value.id : "";
  await putOver(t, v, ITEM_A, container([1]));
  const tomb = await t.deleteItem(v, ITEM_A, 1);
  assert.equal(tomb.ok, true);
  if (tomb.ok) {
    assert.equal(tomb.value.deleted, true);
    assert.equal(tomb.value.revision, 2);
    assert.equal(tomb.value.size_bytes, 0);
  }
  const state1 = server.state().get(v);

  const again = await t.deleteItem(v, ITEM_A, 2);
  assert.equal(again.ok, true);
  if (again.ok) {
    assert.equal(again.value.deleted, true);
    assert.equal(again.value.revision, 2);
  }
  const state2 = server.state().get(v);
  assert.equal(state2.cursor, state1.cursor); // no new change

  const stale = await t.deleteItem(v, ITEM_A, 1);
  assert.equal(stale.ok, false);
  if (!stale.ok) assert.equal(stale.refusal.code, "revision_conflict");

  const missing = await jsonOf(server.fetch(`/api/vaults/${v}/items/${ITEM_B}`));
  assert.equal(missing.status, 404);

  const noRevision = await jsonOf(server.fetch(`/api/vaults/${v}/items/${ITEM_A}`, { method: "DELETE" }));
  assert.equal(noRevision.status, 400);
  assert.equal(noRevision.body.detail.code, "invalid_expected_revision");

  const unknownItem = await t.deleteItem(v, ITEM_B, 1);
  assert.deepEqual(unknownItem, { ok: false, refusal: { code: "item_not_found" } });

  const restore = await putOver(t, v, ITEM_A, container([9]), { expected: 2 });
  assert.equal(restore.ok, true);
  if (restore.ok) {
    assert.equal(restore.value.created, false);
    assert.equal(restore.value.meta.deleted, false);
    assert.equal(restore.value.meta.revision, 3);
  }
  const state3 = server.state().get(v);
  assert.equal(state3.items.get(ITEM_A).deleted, false);
});

test("R11: the write limit with a moving clock", async () => {
  let clock = 1_000_000;
  const server = createFakeVaultServer({ writesPerMinute: 3, now: () => clock });
  const t = createVaultTransport({ fetchFn: server.fetch });
  const created = await createVaultOver(t);
  assert.equal(created.ok, true);
  const v = created.ok ? created.value.id : "";
  clock += 1;
  const first = await putOver(t, v, ITEM_A, container([1]));
  assert.equal(first.ok, true);
  clock += 1;
  const second = await putOver(t, v, ITEM_B, container([2]));
  assert.equal(second.ok, true);
  clock += 1;
  const third = await putOver(t, v, ITEM_C, container([3]));
  assert.equal(third.ok, false);
  if (!third.ok && third.refusal.code === "rate_limited") {
    assert.ok(third.refusal.retry_after >= 1);
  } else {
    assert.fail("the fourth write was not rate limited");
  }
  const state = server.state().get(v);
  assert.equal(state.items.size, 2); // nothing was written

  clock += 61_000;
  const retried = await putOver(t, v, ITEM_C, container([3]));
  assert.equal(retried.ok, true);
});

test("R12: every answer carries Cache-Control: no-store", async () => {
  const server = createFakeVaultServer({ writesPerMinute: Infinity });
  let lastResponse = null;
  const capture = async (path, init) => {
    const res = await server.fetch(path, init);
    lastResponse = res;
    return res;
  };
  const t = createVaultTransport({ fetchFn: capture });
  const answers = [];
  const track = async (promise) => {
    lastResponse = null;
    const result = await promise;
    if (lastResponse !== null) answers.push(lastResponse);
    return result;
  };
  const direct = async (promise) => {
    const res = await promise;
    answers.push(res);
    return res;
  };

  const created = await track(createVaultOver(t));
  const v = created.ok ? created.value.id : "";
  await track(t.listVaults());
  await track(t.renameVault(v, { name: nameContainer(3), name_dek_wrapped: DEK }));
  await track(t.renameVault(v, { name: null, name_dek_wrapped: null }));
  await track(putOver(t, v, ITEM_A, container([1])));
  await track(putOver(t, v, ITEM_A, container([2]), { expected: 9 })); // 409
  await track(putOver(t, v, ITEM_B, container([2]), { expected: 5 })); // 404
  await track(putOver(t, v, ITEM_B, notDxe1)); // 400
  await track(t.pull(v, 0, 100)); // 200
  await direct(jsonOf(server.fetch(`/api/vaults/${v}/changes?since=abc&limit=100`))); // 400
  await direct(jsonOf(server.fetch(`/api/vaults/${v}/changes?since=0&limit=0`))); // 400
  await direct(server.fetch("/api/vaults/not-a-uuid")); // 404
  await track(t.getItem(v, ITEM_A)); // 200
  await track(t.deleteItem(v, ITEM_A, 1)); // 200 tombstone
  await track(t.deleteItem(v, ITEM_A, 2)); // 200 again
  await track(t.deleteItem(v, ITEM_A, 2)); // 409 stale
  await track(createVaultOver(t)); // 403 vault limit (Free 1)
  server.setFaults([{ kind: "answer", method: "GET", path: `/api/vaults/${v}/changes*`, status: 500, body: { detail: { code: "boom" } } }]);
  await track(t.pull(v, 0, 100)); // faulted 500

  // The rate-limited answers of R11's shape.
  let clock = 9_000_000;
  const limited = createFakeVaultServer({ writesPerMinute: 1, now: () => clock });
  const limitedCapture = async (path, init) => {
    const res = await limited.fetch(path, init);
    answers.push(res);
    return res;
  };
  const lt = createVaultTransport({ fetchFn: limitedCapture });
  const firstVault = await track(createVaultOver(lt));
  await track(putOver(lt, firstVault.ok ? firstVault.value.id : v, ITEM_A, container([1]))); // 429
  await direct(limited.fetch(`/api/vaults/${firstVault.ok ? firstVault.value.id : v}/changes?since=0&limit=100`, { method: "GET" }));

  assert.ok(answers.length >= 19);
  const statuses = new Set(answers.map((res) => res.status));
  for (const res of answers) {
    assert.equal(res.headers.get("Cache-Control"), "no-store");
  }
  for (const expected of [200, 201, 400, 403, 404, 409, 429, 500]) {
    assert.equal(statuses.has(expected), true, `the sweep missed a ${expected}`);
  }
});

test("R13: the whole flow through the transport", async () => {
  const server = createFakeVaultServer();
  const t = createVaultTransport({ fetchFn: server.fetch });
  const created = await createVaultOver(t);
  const v = created.ok ? created.value.id : "";
  const bytes = container([1, 2, 3]);
  const put = await putOver(t, v, ITEM_A, bytes);
  assert.equal(put.ok, true);

  const first = await t.pull(v, 0, 100);
  assert.equal(first.ok, true);
  if (first.ok) {
    assert.equal(first.value.items.length, 1);
    assert.deepEqual(first.value.items[0].blob, bytes);
  }

  const del = await t.deleteItem(v, ITEM_A, 1);
  assert.equal(del.ok, true);

  const second = await t.pull(v, 0, 100);
  assert.equal(second.ok, true);
  if (second.ok) {
    assert.equal(second.value.items.length, 1);
    const item = second.value.items[0];
    assert.equal(item.deleted, true);
    assert.equal(item.blob, null);
    assert.equal(item.dek_wrapped, null);
  }
});

test("R14a: the answer fault fires once and the handler does not run", async () => {
  const server = createFakeVaultServer();
  const t = createVaultTransport({ fetchFn: server.fetch });
  server.setFaults([{ kind: "answer", method: "GET", path: "/api/vaults", status: 500, body: { detail: { code: "boom" } } }]);
  const faulted = await t.listVaults();
  assert.deepEqual(faulted, { ok: false, refusal: { code: "server_error", status: 500 } });
  const after = await t.listVaults();
  assert.equal(after.ok, true);
  if (after.ok) assert.equal(after.value.vaults.length, 0);
});

test("R14b: the lost-answer fault writes the state and reports network, once", async () => {
  const server = createFakeVaultServer();
  const t = createVaultTransport({ fetchFn: server.fetch });
  const created = await createVaultOver(t);
  const v = created.ok ? created.value.id : "";
  server.setFaults([{ kind: "lost-answer", method: "PUT", path: `/api/vaults/${v}/items/${ITEM_A}` }]);
  const lost = await putOver(t, v, ITEM_A, container([1]));
  assert.deepEqual(lost, { ok: false, refusal: { code: "network" } });
  const state = server.state().get(v);
  assert.equal(state.items.get(ITEM_A).deleted, false); // the write landed

  const next = await putOver(t, v, ITEM_B, container([2])); // the fault was spent
  assert.equal(next.ok, true);
});

test("R14c: the meta-only-conflict fault stays until cleared", async () => {
  const server = createFakeVaultServer();
  const t = createVaultTransport({ fetchFn: server.fetch });
  const created = await createVaultOver(t);
  const v = created.ok ? created.value.id : "";
  await putOver(t, v, ITEM_A, container([1]));
  server.setFaults([{ kind: "meta-only-conflict" }]);
  const first = await putOver(t, v, ITEM_A, container([2]), { expected: 9 });
  assert.equal(first.ok, false);
  if (!first.ok && first.refusal.code === "revision_conflict") {
    assert.equal(first.refusal.current.kind, "meta");
  } else {
    assert.fail("the stale push was not a revision_conflict");
  }
  const second = await putOver(t, v, ITEM_A, container([3]), { expected: 9 });
  if (!second.ok && second.refusal.code === "revision_conflict") {
    assert.equal(second.refusal.current.kind, "meta");
  }
  server.setFaults([]);
  const cleared = await putOver(t, v, ITEM_A, container([4]), { expected: 9 });
  if (!cleared.ok && cleared.refusal.code === "revision_conflict") {
    assert.equal(cleared.refusal.current.kind, "item");
  }
});

test("R14d: the swap-item fault swaps pull pages and 409 bodies until cleared", async () => {
  const server = createFakeVaultServer();
  const t = createVaultTransport({ fetchFn: server.fetch });
  const created = await createVaultOver(t);
  const v = created.ok ? created.value.id : "";
  const put = await putOver(t, v, ITEM_A, container([1]));
  const revision = put.ok ? put.value.meta.revision : 0;
  const seq = put.ok ? put.value.meta.seq : 0;
  const swapped = container([42, 42]);
  server.setFaults([{ kind: "swap-item", itemId: ITEM_A, blob: swapped, dek_wrapped: "z".repeat(80) }]);

  const pull = await t.pull(v, 0, 100);
  assert.equal(pull.ok, true);
  if (pull.ok) {
    assert.deepEqual(pull.value.items[0].blob, swapped);
    assert.equal(pull.value.items[0].dek_wrapped, "z".repeat(80));
    assert.equal(pull.value.items[0].revision, revision); // its current revision and seq
    assert.equal(pull.value.items[0].seq, seq);
  }

  const conflict = await putOver(t, v, ITEM_A, container([2]), { expected: 99 });
  if (!conflict.ok && conflict.refusal.code === "revision_conflict") {
    assert.equal(conflict.refusal.current.kind, "item");
    if (conflict.refusal.current.kind === "item") {
      assert.deepEqual(conflict.refusal.current.item.blob, swapped);
    }
  } else {
    assert.fail("the stale push was not a revision_conflict");
  }

  server.setFaults([]);
  const cleared = await t.pull(v, 0, 100);
  if (cleared.ok) assert.deepEqual(cleared.value.items[0].blob, container([1]));
});

test("R14e: history lists every version oldest first", async () => {
  const server = createFakeVaultServer();
  const t = createVaultTransport({ fetchFn: server.fetch });
  const created = await createVaultOver(t);
  const v = created.ok ? created.value.id : "";
  await putOver(t, v, ITEM_A, container([1]));
  await putOver(t, v, ITEM_A, container([2]), { expected: 1, dek: DEK2 });
  await putOver(t, v, ITEM_A, container([3]), { expected: 2 });

  const history = server.history(v, ITEM_A);
  assert.equal(history.length, 3);
  assert.deepEqual(history.map((version) => version.revision), [1, 2, 3]);
  assert.deepEqual(history[0].blob, container([1]));
  assert.deepEqual(history[1].blob, container([2]));
  assert.equal(history[1].dek_wrapped, DEK2);
  assert.deepEqual(history[2].blob, container([3]));
  assert.deepEqual(server.history(v, ITEM_B), []);
});

test("R15: the write limit answers Retry-After in whole seconds (F1)", async () => {
  const server = createFakeVaultServer({ writesPerMinute: 1 });
  const first = await jsonOf(server.fetch("/api/vaults", { method: "POST", body: '{"name":null,"name_dek_wrapped":null}' }));
  assert.equal(first.status, 201);
  const second = await jsonOf(server.fetch("/api/vaults", { method: "POST", body: '{"name":null,"name_dek_wrapped":null}' }));
  assert.equal(second.status, 429);
  const header = second.headers.get("Retry-After");
  assert.equal(/^\d+$/.test(header), true, `Retry-After was ${header}`);
  const seconds = Number(header);
  assert.ok(seconds >= 1 && seconds <= 60, `Retry-After was ${seconds}`);
});

test("R16: a wildcard fault path and method match every request they start with", async () => {
  const server = createFakeVaultServer();
  const t = createVaultTransport({ fetchFn: server.fetch });
  const created = await createVaultOver(t);
  const v = created.ok ? created.value.id : "";
  await putOver(t, v, ITEM_A, container([1]));
  server.setFaults([{ kind: "answer", method: "*", path: `/api/vaults/${v}/changes?since=0*`, status: 500, body: { detail: { code: "boom" } } }]);
  const page1 = await t.pull(v, 0, 200);
  assert.deepEqual(page1, { ok: false, refusal: { code: "server_error", status: 500 } });
  const page2 = await t.pull(v, 1, 200);
  assert.equal(page2.ok, true); // since=1 does not start with since=0
  server.setFaults([{ kind: "answer", method: "PUT", path: `/api/vaults/${v}/items/*`, status: 500, body: { detail: { code: "boom" } } }]);
  const put = await putOver(t, v, ITEM_B, container([2]));
  assert.equal(put.ok, false);
  if (!put.ok) assert.equal(put.refusal.code, "server_error");
});

test("R17: the server-write fault stores the bytes as the item's next change", async () => {
  const server = createFakeVaultServer();
  const t = createVaultTransport({ fetchFn: server.fetch });
  const created = await createVaultOver(t);
  const v = created.ok ? created.value.id : "";
  const put = await putOver(t, v, ITEM_A, container([1]));
  const revision = put.ok ? put.value.meta.revision : 0;
  const cursorBefore = server.state().get(v).cursor;
  server.setFaults([{ kind: "server-write", itemId: ITEM_A, blob: container([42]), dekWrapped: DEK2 }]);

  const state = server.state().get(v); // a state read triggers nothing; the fault fires at the next request
  const pulled = await t.pull(v, 0, 200);
  assert.equal(pulled.ok, true);
  if (pulled.ok) {
    assert.equal(pulled.value.items.length, 1);
    assert.deepEqual(pulled.value.items[0].blob, container([42]));
    assert.equal(pulled.value.items[0].dek_wrapped, DEK2);
    assert.equal(pulled.value.items[0].deleted, false); // live afterwards
    assert.equal(pulled.value.items[0].revision, revision + 1);
    assert.equal(pulled.value.items[0].seq, cursorBefore + 1);
  }
  assert.equal(server.state().get(v).cursor, cursorBefore + 1);
  // Fires once: a second pull shows the same state, no further change.
  const again = await t.pull(v, 0, 200);
  if (again.ok) assert.equal(again.value.items[0].revision, revision + 1);
  void state;
});
