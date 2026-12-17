// The vault HTTP transport over a fake fetchFn (brief cases C1 to C14).
// Spec: dropitx-api docs/API.md, "Internal — Encrypted vaults and sync".
import { test } from "node:test";
import assert from "node:assert/strict";
import { createVaultTransport } from "./transport-http.ts";

const VAULT = "11111111-1111-4111-8111-111111111111";
const VAULT2 = "22222222-2222-4222-8222-222222222222";
const ITEM = "33333333-3333-4333-8333-333333333333";
const DEK = "k".repeat(80);
const CURRENT_DEK = "m".repeat(80);

function container(bytes) {
  const out = new Uint8Array(16 + bytes.length);
  out.set([0x44, 0x58, 0x45, 0x31]); // DXE1
  out.set(bytes, 4);
  return out;
}

const SENT_CONTAINER = container([1, 2, 3, 4]);
const SENT_BLOB_B64 = Buffer.from(SENT_CONTAINER).toString("base64");
const CURRENT_BLOB_B64 = Buffer.from(container([9, 9, 9])).toString("base64");

function jsonRes(status, body, headers = {}) {
  return new Response(JSON.stringify(body), { status, headers });
}

function itemMetaFields(id, revision, seq) {
  return {
    id,
    revision,
    seq,
    deleted: false,
    enc_version: 1,
    size_bytes: SENT_CONTAINER.length,
    created_at: "2026-12-17T10:00:00.000Z",
    updated_at: "2026-12-17T10:00:00.000Z",
  };
}

function liveItem(id, revision, seq, { dek = CURRENT_DEK, blob = CURRENT_BLOB_B64 } = {}) {
  return {
    ...itemMetaFields(id, revision, seq),
    dek_wrapped: dek,
    blob,
  };
}

function tombstone(id, revision, seq) {
  return { ...itemMetaFields(id, revision, seq), deleted: true, size_bytes: 0, dek_wrapped: null, blob: null };
}

/** A fake fetchFn: a script of answers (a Response, a throwing function, or a function of the request). */
function fakeFetch(script) {
  const requests = [];
  const fetchFn = async (path, init) => {
    requests.push({ path, init });
    const next = script.shift();
    if (typeof next === "function") return next(path, init);
    if (next instanceof Response) return next;
    throw new Error("the script ran dry");
  };
  return { fetchFn, requests };
}

const vaultWithNoName = { id: VAULT, name: null, name_dek_wrapped: null, cursor: 0, created_at: "2026-12-17T10:00:00.000Z", updated_at: "2026-12-17T10:00:00.000Z" };
const nameB64 = Buffer.from(container([7, 7])).toString("base64");
const vaultWithName = { ...vaultWithNoName, id: VAULT2, name: nameB64, name_dek_wrapped: DEK, cursor: 4 };

test("C1: listVaults reads two vaults and the limit", async () => {
  const { fetchFn, requests } = fakeFetch([
    jsonRes(200, { vaults: [vaultWithNoName, vaultWithName], vault_limit: 1 }),
  ]);
  const t = createVaultTransport({ fetchFn });
  const result = await t.listVaults();
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.value, { vaults: [vaultWithNoName, vaultWithName], vault_limit: 1 });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].path, "/api/vaults");
  assert.equal(requests[0].init.method, "GET");
  assert.equal(requests[0].init.body, undefined);
});

test("C2: createVault sends the JSON body; limit and bad name refusals", async () => {
  const { fetchFn, requests } = fakeFetch([
    jsonRes(201, vaultWithNoName),
    jsonRes(403, { detail: { code: "vault_limit_reached", vault_limit: 1, vault_count: 1 } }),
    jsonRes(400, { detail: { code: "invalid_name" } }),
  ]);
  const t = createVaultTransport({ fetchFn });
  const created = await t.createVault({ name: null, name_dek_wrapped: null });
  assert.equal(created.ok, true);
  assert.equal(requests[0].path, "/api/vaults");
  assert.equal(requests[0].init.method, "POST");
  assert.equal(requests[0].init.body, '{"name":null,"name_dek_wrapped":null}');
  assert.equal(requests[0].init.headers["Content-Type"], "application/json");

  const limited = await t.createVault({ name: null, name_dek_wrapped: null });
  assert.deepEqual(limited, { ok: false, refusal: { code: "vault_limit_reached", vault_limit: 1, vault_count: 1 } });

  const bad = await t.createVault({ name: null, name_dek_wrapped: null });
  assert.deepEqual(bad, { ok: false, refusal: { code: "bad_request", server_code: "invalid_name" } });
});

test("C3: renameVault patches JSON; then 404 vault_not_found", async () => {
  const { fetchFn, requests } = fakeFetch([
    jsonRes(200, vaultWithName),
    jsonRes(404, { detail: { code: "vault_not_found" } }),
  ]);
  const t = createVaultTransport({ fetchFn });
  const renamed = await t.renameVault(VAULT2, { name: nameB64, name_dek_wrapped: DEK });
  assert.equal(renamed.ok, true);
  assert.equal(requests[0].path, `/api/vaults/${VAULT2}`);
  assert.equal(requests[0].init.method, "PATCH");
  assert.deepEqual(JSON.parse(requests[0].init.body), { name: nameB64, name_dek_wrapped: DEK });
  const missing = await t.renameVault(VAULT2, { name: nameB64, name_dek_wrapped: DEK });
  assert.deepEqual(missing, { ok: false, refusal: { code: "vault_not_found" } });
});

test("C4: deleteVault answers 204, then 404", async () => {
  const { fetchFn, requests } = fakeFetch([
    new Response(null, { status: 204 }),
    jsonRes(404, { detail: { code: "vault_not_found" } }),
  ]);
  const t = createVaultTransport({ fetchFn });
  const deleted = await t.deleteVault(VAULT);
  assert.deepEqual(deleted, { ok: true, value: null });
  assert.equal(requests[0].init.method, "DELETE");
  const missing = await t.deleteVault(VAULT);
  assert.deepEqual(missing, { ok: false, refusal: { code: "vault_not_found" } });
});

test("C5: pull builds the query and decodes the blob; the tombstone has two nulls", async () => {
  const { fetchFn, requests } = fakeFetch([
    jsonRes(200, { items: [liveItem(ITEM, 1, 13), tombstone(ITEM, 2, 14)], cursor: 14, has_more: false }),
  ]);
  const t = createVaultTransport({ fetchFn });
  const result = await t.pull(VAULT, 12, 200);
  assert.equal(result.ok, true);
  assert.equal(requests[0].path, `/api/vaults/${VAULT}/changes?since=12&limit=200`);
  if (!result.ok) return;
  assert.equal(result.value.items.length, 2);
  const live = result.value.items[0];
  assert.deepEqual(live.blob, container([9, 9, 9]));
  assert.equal(live.dek_wrapped, CURRENT_DEK);
  const gone = result.value.items[1];
  assert.equal(gone.deleted, true);
  assert.equal(gone.blob, null);
  assert.equal(gone.dek_wrapped, null);
  assert.equal(result.value.cursor, 14);
  assert.equal(result.value.has_more, false);
});

test("C6: pull refusals: bad cursor, missing vault, wrong order, a tombstone with a blob", async () => {
  const outOfOrder = { items: [liveItem(ITEM, 1, 15), liveItem(ITEM, 2, 14)], cursor: 15, has_more: false };
  const tombWithBlob = { ...tombstone(ITEM, 3, 16), blob: CURRENT_BLOB_B64 };
  const { fetchFn } = fakeFetch([
    jsonRes(400, { detail: { code: "invalid_cursor" } }),
    jsonRes(404, { detail: { code: "vault_not_found" } }),
    jsonRes(200, outOfOrder),
    jsonRes(200, { items: [tombWithBlob], cursor: 16, has_more: false }),
  ]);
  const t = createVaultTransport({ fetchFn });
  const badCursor = await t.pull(VAULT, 0, 100);
  assert.deepEqual(badCursor, { ok: false, refusal: { code: "bad_request", server_code: "invalid_cursor" } });

  const missing = await t.pull(VAULT, 0, 100);
  assert.deepEqual(missing, { ok: false, refusal: { code: "vault_not_found" } });

  const unordered = await t.pull(VAULT, 0, 100);
  assert.equal(unordered.ok, false);
  if (!unordered.ok) assert.equal(unordered.refusal.code, "bad_response");
  if (!unordered.ok) assert.equal(unordered.refusal.where, "changes.items");

  const withBlob = await t.pull(VAULT, 0, 100);
  assert.equal(withBlob.ok, false);
  if (!withBlob.ok) assert.equal(withBlob.refusal.where, "item.blob");
});

test("C7: putItem with expected_revision 0 sends multipart without the field, 201 creates", async () => {
  const { fetchFn, requests } = fakeFetch([
    jsonRes(201, itemMetaFields(ITEM, 1, 1)),
  ]);
  const t = createVaultTransport({ fetchFn });
  const result = await t.putItem(VAULT, ITEM, { container: SENT_CONTAINER, dek_wrapped: DEK, expected_revision: 0 });
  assert.equal(requests[0].path, `/api/vaults/${VAULT}/items/${ITEM}`);
  assert.equal(requests[0].init.method, "PUT");
  assert.equal(requests[0].init.headers, undefined); // no content type set by hand
  const form = requests[0].init.body;
  assert.equal(form instanceof FormData, true);
  const file = form.get("file");
  assert.deepEqual(new Uint8Array(await file.arrayBuffer()), SENT_CONTAINER);
  assert.equal(file.type, "application/octet-stream");
  assert.equal(file.name, "item.dxe");
  assert.equal(form.get("dek_wrapped"), DEK);
  assert.equal(form.get("expected_revision"), null);
  assert.deepEqual(result, {
    ok: true,
    value: { created: true, meta: itemMetaFields(ITEM, 1, 1) },
  });
});

test("C8: putItem with expected_revision 7 sends the string field, 200 replaces", async () => {
  const { fetchFn, requests } = fakeFetch([
    jsonRes(200, itemMetaFields(ITEM, 2, 2)),
  ]);
  const t = createVaultTransport({ fetchFn });
  const result = await t.putItem(VAULT, ITEM, { container: SENT_CONTAINER, dek_wrapped: DEK, expected_revision: 7 });
  const form = requests[0].init.body;
  assert.equal(form.get("expected_revision"), "7");
  assert.deepEqual(result, {
    ok: true,
    value: { created: false, meta: itemMetaFields(ITEM, 2, 2) },
  });
});

test("C9: the three shapes of a 409 current, and no echo of what was sent", async () => {
  const full = { detail: { code: "revision_conflict", current_revision: 3, current: liveItem(ITEM, 3, 3) } };
  const none = { detail: { code: "revision_conflict", current_revision: 0, current: null } };
  const metaOnly = { detail: { code: "revision_conflict", current_revision: 5, current: itemMetaFields(ITEM, 5, 5) } };
  const { fetchFn } = fakeFetch([jsonRes(409, full), jsonRes(409, none), jsonRes(409, metaOnly)]);
  const t = createVaultTransport({ fetchFn });
  const input = { container: SENT_CONTAINER, dek_wrapped: DEK, expected_revision: 2 };

  const first = await t.putItem(VAULT, ITEM, input);
  assert.equal(first.ok, false);
  if (!first.ok && first.refusal.code === "revision_conflict") {
    assert.equal(first.refusal.current_revision, 3);
    assert.equal(first.refusal.current.kind, "item");
    assert.deepEqual(first.refusal.current.item.blob, container([9, 9, 9]));
    const text = JSON.stringify(first.refusal);
    assert.equal(text.includes(SENT_BLOB_B64), false);
    assert.equal(text.includes(DEK), false);
  } else {
    assert.fail("first was not a revision_conflict");
  }

  const second = await t.putItem(VAULT, ITEM, input);
  assert.equal(second.ok, false);
  if (!second.ok && second.refusal.code === "revision_conflict") {
    assert.equal(second.refusal.current_revision, 0);
    assert.equal(second.refusal.current, null);
    assert.equal(JSON.stringify(second.refusal).includes(DEK), false);
  } else {
    assert.fail("second was not a revision_conflict");
  }

  const third = await t.putItem(VAULT, ITEM, input);
  assert.equal(third.ok, false);
  if (!third.ok && third.refusal.code === "revision_conflict") {
    assert.equal(third.refusal.current.kind, "meta");
    assert.equal(third.refusal.current.meta.revision, 5);
    assert.equal(JSON.stringify(third.refusal).includes(DEK), false);
  } else {
    assert.fail("third was not a revision_conflict");
  }
});

test("C10: the refusal mapping of 403, 404, 413 and 400, and no echo of what was sent", async () => {
  const { fetchFn } = fakeFetch([
    jsonRes(403, { detail: { code: "item_limit_reached", item_limit: 50000, item_count: 50000 } }),
    jsonRes(403, { detail: { code: "insufficient_scope" } }),
    jsonRes(404, { detail: { code: "item_not_found" } }),
    jsonRes(413, { detail: { code: "item_too_large", max_bytes: 10485760 } }),
    jsonRes(413, { detail: { code: "storage_limit", used_bytes: 10, limit_bytes: 20 } }),
    jsonRes(400, { detail: { code: "bad_container" } }),
  ]);
  const t = createVaultTransport({ fetchFn });
  const input = { container: SENT_CONTAINER, dek_wrapped: DEK, expected_revision: 1 };

  const refusals = [];
  for (let i = 0; i < 6; i++) {
    const result = await t.putItem(VAULT, ITEM, input);
    assert.equal(result.ok, false);
    refusals.push(result.ok ? null : result.refusal);
  }
  assert.deepEqual(refusals[0], { code: "item_limit_reached", item_limit: 50000, item_count: 50000 });
  assert.deepEqual(refusals[1], { code: "forbidden", server_code: "insufficient_scope" });
  assert.deepEqual(refusals[2], { code: "item_not_found" });
  assert.deepEqual(refusals[3], { code: "item_too_large", max_bytes: 10485760 });
  assert.deepEqual(refusals[4], { code: "storage_limit", used_bytes: 10, limit_bytes: 20 });
  assert.deepEqual(refusals[5], { code: "bad_request", server_code: "bad_container" });
  for (const refusal of refusals) {
    const text = JSON.stringify(refusal);
    assert.equal(text.includes(SENT_BLOB_B64), false);
    assert.equal(text.includes(DEK), false);
  }
});

test("C11: deleteItem sends the query, checks deleted, maps its failures", async () => {
  const tomb = { ...itemMetaFields(ITEM, 2, 2), deleted: true, size_bytes: 0 };
  const live = itemMetaFields(ITEM, 2, 2);
  const { fetchFn, requests } = fakeFetch([
    jsonRes(200, tomb),
    jsonRes(200, live),
    jsonRes(400, { detail: { code: "invalid_expected_revision" } }),
    jsonRes(409, { detail: { code: "revision_conflict", current_revision: 3, current: null } }),
  ]);
  const t = createVaultTransport({ fetchFn });

  const deleted = await t.deleteItem(VAULT, ITEM, 7);
  assert.equal(requests[0].path, `/api/vaults/${VAULT}/items/${ITEM}?expected_revision=7`);
  assert.equal(requests[0].init.method, "DELETE");
  assert.equal(deleted.ok, true);
  if (deleted.ok) assert.equal(deleted.value.deleted, true);

  const notDeleted = await t.deleteItem(VAULT, ITEM, 7);
  assert.equal(notDeleted.ok, false);
  if (!notDeleted.ok) assert.equal(notDeleted.refusal.code, "bad_response");

  const bad = await t.deleteItem(VAULT, ITEM, 7);
  assert.deepEqual(bad, { ok: false, refusal: { code: "bad_request", server_code: "invalid_expected_revision" } });

  const conflict = await t.deleteItem(VAULT, ITEM, 7);
  assert.equal(conflict.ok, false);
  if (!conflict.ok && conflict.refusal.code === "revision_conflict") {
    assert.equal(conflict.refusal.current_revision, 3);
    assert.equal(conflict.refusal.current, null);
  } else {
    assert.fail("the delete conflict was not a revision_conflict");
  }
});

test("C12: 429 reads Retry-After: 7, then 60 without the header, then 60 for a non-number", async () => {
  const { fetchFn } = fakeFetch([
    jsonRes(429, { detail: { code: "rate_limit_exceeded" } }, { "Retry-After": "7" }),
    jsonRes(429, { detail: { code: "rate_limit_exceeded" } }),
    jsonRes(429, { detail: { code: "rate_limit_exceeded" } }, { "Retry-After": "soon" }),
  ]);
  const t = createVaultTransport({ fetchFn });
  const first = await t.deleteVault(VAULT);
  assert.deepEqual(first, { ok: false, refusal: { code: "rate_limited", retry_after: 7 } });
  const second = await t.deleteVault(VAULT);
  assert.deepEqual(second, { ok: false, refusal: { code: "rate_limited", retry_after: 60 } });
  const third = await t.deleteVault(VAULT);
  assert.deepEqual(third, { ok: false, refusal: { code: "rate_limited", retry_after: 60 } });
});

test("C13: unauthorized, server_error, network, timeout, and bad bodies", async () => {
  const hanging = async (path, init) =>
    new Promise((_, reject) => {
      init.signal.addEventListener("abort", () => reject(new Error("aborted")));
    });
  const { fetchFn } = fakeFetch([
    jsonRes(401, { detail: "no session" }),
    jsonRes(500, { detail: "Vault operation failed" }),
    () => {
      throw new Error("the network is gone");
    },
    hanging,
    new Response("not json", { status: 200 }),
    jsonRes(200, {}),
  ]);
  const t = createVaultTransport({ fetchFn, timeoutMs: 50 });

  const unauthorized = await t.listVaults();
  assert.deepEqual(unauthorized, { ok: false, refusal: { code: "unauthorized" } });

  const serverError = await t.listVaults();
  assert.deepEqual(serverError, { ok: false, refusal: { code: "server_error", status: 500 } });

  const thrown = await t.listVaults();
  assert.deepEqual(thrown, { ok: false, refusal: { code: "network" } });

  const timedOut = await t.listVaults();
  assert.deepEqual(timedOut, { ok: false, refusal: { code: "network" } });

  const notJson = await t.listVaults();
  assert.equal(notJson.ok, false);
  if (!notJson.ok) assert.equal(notJson.refusal.code, "bad_response");

  const empty = await t.listVaults();
  assert.equal(empty.ok, false);
  if (!empty.ok) assert.equal(empty.refusal.code, "bad_response");
});

test("C14: every wrong argument throws before any request", async () => {
  const { fetchFn, requests } = fakeFetch([]);
  const t = createVaultTransport({ fetchFn });
  const upper = "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA";

  assert.throws(() => t.renameVault("not-a-uuid", { name: null, name_dek_wrapped: null }));
  assert.throws(() => t.deleteVault(upper));
  assert.throws(() => t.pull(VAULT, -1, 10));
  assert.throws(() => t.pull(VAULT, 1.5, 10));
  assert.throws(() => t.pull(VAULT, 0, 0));
  assert.throws(() => t.pull(VAULT, 0, 201));
  assert.throws(() => t.getItem("nope", ITEM));
  assert.throws(() => t.getItem(VAULT, "nope"));
  assert.throws(() => t.putItem(VAULT, ITEM, { container: SENT_CONTAINER, dek_wrapped: DEK, expected_revision: -1 }));
  assert.throws(() => t.putItem(VAULT, ITEM, { container: SENT_CONTAINER, dek_wrapped: DEK, expected_revision: 2.5 }));
  assert.throws(() => t.putItem(VAULT, ITEM, { container: SENT_CONTAINER, dek_wrapped: "short", expected_revision: 0 }));
  assert.throws(() => t.putItem(VAULT, ITEM, { container: new Uint8Array(0), dek_wrapped: DEK, expected_revision: 0 }));
  assert.throws(() => t.deleteItem(VAULT, ITEM, -1));

  assert.equal(requests.length, 0);
});

test("C15: the timeout covers the body read, not just the headers (F2)", async () => {
  // A real fetch ties the body stream to the request's signal: when the abort
  // fires mid-body, the stream errors and the read rejects. The fake does the same.
  const neverEnding = async (path, init) =>
    new Response(
      new ReadableStream({
        start(controller) {
          init.signal.addEventListener("abort", () => controller.error(new Error("the body never finished")));
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  const t = createVaultTransport({ fetchFn: neverEnding, timeoutMs: 50 });
  const started = performance.now();
  const result = await t.listVaults();
  assert.deepEqual(result, { ok: false, refusal: { code: "network" } });
  assert.ok(performance.now() - started < 2_000, "the call did not stop at the timeout");
});
