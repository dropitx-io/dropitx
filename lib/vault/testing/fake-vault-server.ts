/**
 * An in-memory model of the vault API (dropitx-api `app/internal/vaults.py`
 * and API.md "Internal — Encrypted vaults and sync", main 39ffc39), for tests
 * only. It is a `fetchFn` of the shape `createVaultTransport` takes, so the
 * tests run the real HTTP transport over it.
 *
 * The same rules as the server: ciphertext only, ASCII-digit numbers, a
 * per-vault change cursor, compare-and-set pushes on the revision, tombstones
 * with no bytes, bounded pull pages, a write rate limit, and
 * `Cache-Control: no-store` on every answer. Faults let a test replay what a
 * hostile or flaky server does.
 */

export interface FakeVaultOptions {
  vaultLimit?: number; // default 1
  itemLimit?: number; // default 50_000 (live rows and tombstones together)
  writesPerMinute?: number; // default 120; Infinity turns the limit off
  pageByteBudget?: number; // default 8 * 1024 * 1024
  now?: () => number; // default Date.now
}

export type FakeFault =
  /** The next request with this method and path gets this status and JSON body. The real handler does not run. Fires once. */
  | { kind: "answer"; method: string; path: string; status: number; body: unknown }
  /** The real handler runs and changes the state; then the answer is lost: fetchFn throws. Fires once. */
  | { kind: "lost-answer"; method: string; path: string }
  /** From now on every 409 body carries only the metadata of the current item. Stays until the faults are cleared. */
  | { kind: "meta-only-conflict" }
  /** From now on, pull pages and 409 bodies show these bytes for the item, at its current revision and seq. Stays until the faults are cleared. */
  | { kind: "swap-item"; itemId: string; blob: Uint8Array; dek_wrapped: string }
  /** Fires once at the next request: the server stores these bytes as the item's next change (revision + 1, next cursor), and the item is live afterwards. */
  | { kind: "server-write"; itemId: string; blob: Uint8Array; dekWrapped: string };

export interface FakeVaultCall {
  method: string;
  path: string;
  fileBytes: number | null;
}

export interface FakeVersion {
  revision: number;
  seq: number;
  deleted: boolean;
  blob: Uint8Array | null;
  dek_wrapped: string | null;
}

export interface FakeItemState {
  id: string;
  revision: number;
  seq: number;
  deleted: boolean;
  size_bytes: number;
  dek_wrapped: string | null;
  blob: Uint8Array | null;
}

export interface FakeVaultState {
  id: string;
  name: Uint8Array | null;
  name_dek_wrapped: string | null;
  cursor: number;
  created_at: string;
  updated_at: string;
  items: ReadonlyMap<string, FakeItemState>;
}

export interface FakeVaultServer {
  fetch: (path: string, init?: RequestInit) => Promise<Response>;
  /** The vaults with their items, for a test to read. */
  state(): ReadonlyMap<string, FakeVaultState>;
  /** What the clients sent: method, path, and the byte length of the `file` part. No ciphertext, no keys. */
  calls(): readonly FakeVaultCall[];
  /** Every version an item had, oldest first, so a test can replay an old container. */
  history(vaultId: string, itemId: string): readonly FakeVersion[];
  setFaults(faults: readonly FakeFault[]): void;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ASCII_DIGITS = /^[0-9]{1,19}$/;
const STANDARD_BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;
const DXE1_MAGIC = [68, 88, 69, 49]; // "DXE1"
const WRAP_LEN = 60;
const MAX_VAULT_ITEM_BYTES = 10 * 1024 * 1024;
const MAX_VAULT_NAME_BYTES = 4096;
const MIN_CONTAINER_BYTES = 16;
const MAX_CURSOR = 2 ** 62;
const PULL_DEFAULT_LIMIT = 100;
const PULL_MAX_LIMIT = 200;
const WRITE_WINDOW_MS = 60_000;

interface InternalItem {
  id: string;
  revision: number;
  seq: number;
  deleted: boolean;
  createdAt: number;
  updatedAt: number;
  dek: string | null;
  blob: Uint8Array | null;
  history: FakeVersion[];
}

interface InternalVault {
  id: string;
  name: Uint8Array | null;
  nameDek: string | null;
  cursor: number;
  createdAt: number;
  updatedAt: number;
  items: Map<string, InternalItem>;
}

interface FaultSlot {
  fault: FakeFault;
  used: boolean;
}

/** `method: "*"` matches every method; a `path` ending in `*` matches every path that starts with it. */
function faultMatches(fault: { method: string; path: string }, method: string, rawPath: string): boolean {
  if (fault.method !== "*" && fault.method.toUpperCase() !== method) return false;
  if (fault.path.endsWith("*")) return rawPath.startsWith(fault.path.slice(0, -1));
  return fault.path === rawPath;
}

export function createFakeVaultServer(options: FakeVaultOptions = {}): FakeVaultServer {
  const vaultLimit = options.vaultLimit ?? 1;
  const itemLimit = options.itemLimit ?? 50_000;
  const writesPerMinute = options.writesPerMinute ?? 120;
  const pageByteBudget = options.pageByteBudget ?? 8 * 1024 * 1024;
  const now = options.now ?? Date.now;

  const vaults = new Map<string, InternalVault>();
  const calls: FakeVaultCall[] = [];
  let faults: FaultSlot[] = [];

  // --- small helpers -------------------------------------------------------

  function iso(time: number): string {
    return new Date(time).toISOString();
  }

  function jsonResponse(status: number, payload: unknown, extraHeaders: Record<string, string> = {}): Response {
    return new Response(JSON.stringify(payload), {
      status,
      headers: { "Cache-Control": "no-store", "Content-Type": "application/json", ...extraHeaders },
    });
  }

  function errorResponse(status: number, detail: Record<string, unknown>, extraHeaders: Record<string, string> = {}): Response {
    return jsonResponse(status, { detail }, extraHeaders);
  }

  function b64Encode(bytes: Uint8Array): string {
    let binary = "";
    for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
    return btoa(binary);
  }

  /** Standard base64 that decodes, the way Python's b64decode(validate=True) reads it. */
  function b64DecodeStandard(text: string): Uint8Array | null {
    if (!STANDARD_BASE64_RE.test(text)) return null;
    let binary: string;
    try {
      binary = atob(text);
    } catch {
      return null;
    }
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
    return out;
  }

  type B64UrlResult = { ok: true; bytes: Uint8Array } | { ok: false; code: string };

  /** The rule of e2ee.py `decode_b64url`: canonical base64url of an exact length. */
  function decodeB64url(value: unknown, expectedLen: number): B64UrlResult {
    if (typeof value !== "string" || value === "") return { ok: false, code: "invalid_base64url" };
    if (value.includes("=") || /[^A-Za-z0-9_-]/.test(value)) return { ok: false, code: "invalid_base64url" };
    const b64 = value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (value.length % 4)) % 4);
    let binary: string;
    try {
      binary = atob(b64);
    } catch {
      return { ok: false, code: "invalid_base64url" };
    }
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    const reencoded = btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    if (reencoded !== value) return { ok: false, code: "non_canonical_base64url" };
    if (bytes.length !== expectedLen) return { ok: false, code: "invalid_length" };
    return { ok: true, bytes };
  }

  function isDxe1(bytes: Uint8Array): boolean {
    return bytes.length >= MIN_CONTAINER_BYTES && bytes[0] === DXE1_MAGIC[0] && bytes[1] === DXE1_MAGIC[1] && bytes[2] === DXE1_MAGIC[2] && bytes[3] === DXE1_MAGIC[3];
  }

  function findVault(vaultId: string): InternalVault | null {
    if (!UUID_RE.test(vaultId)) return null;
    return vaults.get(vaultId) ?? null;
  }

  // --- payloads ------------------------------------------------------------

  function metaPayload(item: InternalItem): Record<string, unknown> {
    return {
      id: item.id,
      revision: item.revision,
      seq: item.seq,
      deleted: item.deleted,
      enc_version: 1,
      size_bytes: item.deleted ? 0 : (item.blob as Uint8Array).length,
      created_at: iso(item.createdAt),
      updated_at: iso(item.updatedAt),
    };
  }

  function fullPayload(item: InternalItem): Record<string, unknown> {
    const payload = metaPayload(item);
    payload.dek_wrapped = item.deleted ? null : item.dek;
    payload.blob = item.deleted ? null : b64Encode(item.blob as Uint8Array);
    return payload;
  }

  function vaultPayload(vault: InternalVault): Record<string, unknown> {
    return {
      id: vault.id,
      name: vault.name === null ? null : b64Encode(vault.name),
      name_dek_wrapped: vault.nameDek,
      cursor: vault.cursor,
      created_at: iso(vault.createdAt),
      updated_at: iso(vault.updatedAt),
    };
  }

  /** swap-item: pull pages and 409 bodies show the fault's bytes at the item's current revision and seq. */
  function applyItemFaults(item: InternalItem, payload: Record<string, unknown>): Record<string, unknown> {
    for (const slot of faults) {
      const fault = slot.fault;
      if (fault.kind === "swap-item" && fault.itemId === item.id) {
        payload.blob = b64Encode(fault.blob);
        payload.dek_wrapped = fault.dek_wrapped;
        payload.size_bytes = fault.blob.length;
      }
    }
    return payload;
  }

  function conflictBody(item: InternalItem): Record<string, unknown> {
    const metaOnly = faults.some((slot) => slot.fault.kind === "meta-only-conflict");
    return {
      code: "revision_conflict",
      current_revision: item.revision,
      current: metaOnly ? metaPayload(item) : applyItemFaults(item, fullPayload(item)),
    };
  }

  /** The server-write fault: the bytes become the item's next change, live afterwards. False when no vault holds the id. */
  function applyServerWrite(fault: Extract<FakeFault, { kind: "server-write" }>): boolean {
    for (const vault of vaults.values()) {
      const item = vault.items.get(fault.itemId);
      if (item === undefined) continue;
      vault.cursor += 1;
      item.revision += 1;
      item.seq = vault.cursor;
      item.deleted = false;
      item.updatedAt = now();
      item.dek = fault.dekWrapped;
      item.blob = fault.blob;
      item.history.push({
        revision: item.revision,
        seq: item.seq,
        deleted: false,
        blob: new Uint8Array(fault.blob),
        dek_wrapped: fault.dekWrapped,
      });
      return true;
    }
    return false;
  }

  // --- write rate limit ----------------------------------------------------

  const writeTimes: number[] = [];

  function checkWriteLimit(clock: number): { ok: true } | { ok: false; retryAfter: number } {
    if (writesPerMinute === Infinity) return { ok: true };
    while (writeTimes.length > 0 && writeTimes[0] <= clock - WRITE_WINDOW_MS) writeTimes.shift();
    if (writeTimes.length >= writesPerMinute) {
      const retryAfter = Math.max(1, Math.ceil((writeTimes[0] + WRITE_WINDOW_MS - clock) / 1000));
      return { ok: false, retryAfter };
    }
    return { ok: true };
  }

  function recordWrite(clock: number): void {
    if (writesPerMinute === Infinity) return;
    writeTimes.push(clock);
  }

  // --- name fields ---------------------------------------------------------

  type NameFields = { ok: true; name: Uint8Array | null; dek: string | null } | { ok: false; response: Response };

  function nameFields(bodyValue: unknown): NameFields {
    if (typeof bodyValue !== "object" || bodyValue === null || Array.isArray(bodyValue)) {
      return { ok: false, response: errorResponse(400, { code: "invalid_body" }) };
    }
    const body = bodyValue as Record<string, unknown>;
    const name = body.name ?? null;
    const wrapped = body.name_dek_wrapped ?? null;
    if (name === null && wrapped === null) return { ok: true, name: null, dek: null };
    if (name === null || wrapped === null) {
      return { ok: false, response: errorResponse(400, { code: "invalid_name" }) };
    }
    if (typeof name !== "string" || name === "" || !STANDARD_BASE64_RE.test(name)) {
      return { ok: false, response: errorResponse(400, { code: "invalid_name" }) };
    }
    const nameBytes = b64DecodeStandard(name);
    if (nameBytes === null) return { ok: false, response: errorResponse(400, { code: "invalid_name" }) };
    if (nameBytes.length > MAX_VAULT_NAME_BYTES) {
      return { ok: false, response: errorResponse(413, { code: "name_too_large", max_bytes: MAX_VAULT_NAME_BYTES }) };
    }
    if (!isDxe1(nameBytes)) return { ok: false, response: errorResponse(400, { code: "bad_container" }) };
    const dek = decodeB64url(wrapped, WRAP_LEN);
    if (!dek.ok) return { ok: false, response: errorResponse(400, { code: dek.code }) };
    return { ok: true, name: nameBytes, dek: wrapped as string };
  }

  function asciiInt(value: string | null): number | null {
    if (value === null || !ASCII_DIGITS.test(value)) return null;
    return Number(value);
  }

  // --- routes --------------------------------------------------------------

  async function parseBody(init: RequestInit): Promise<unknown> {
    const body = init.body;
    if (typeof body === "string") {
      try {
        return JSON.parse(body);
      } catch {
        return undefined;
      }
    }
    return undefined;
  }

  function formDataOf(init: RequestInit): FormData | null {
    return init.body instanceof FormData ? init.body : null;
  }

  async function fileBytesOf(init: RequestInit): Promise<Uint8Array | null> {
    const form = formDataOf(init);
    if (form === null) return null;
    const part = form.get("file");
    if (part === null || typeof part === "string") return null;
    return new Uint8Array(await part.arrayBuffer());
  }

  async function handle(method: string, rawPath: string, init: RequestInit): Promise<Response> {
    const clock = now();
    const queryAt = rawPath.indexOf("?");
    const path = queryAt === -1 ? rawPath : rawPath.slice(0, queryAt);
    const query = new URLSearchParams(queryAt === -1 ? "" : rawPath.slice(queryAt + 1));

    // Unknown route: the framework's plain 404.
    if (!path.startsWith("/api/vaults")) {
      return jsonResponse(404, { detail: "Not Found" });
    }

    if (path === "/api/vaults") {
      if (method === "POST") return createVault(clock, init);
      if (method === "GET") return listVaults();
      return jsonResponse(404, { detail: "Not Found" });
    }

    const rest = path.slice("/api/vaults".length);
    const parts = rest.split("/").filter((part) => part !== "");
    if (parts.length === 1) {
      const vaultId = parts[0];
      if (method === "GET") return getVault(vaultId);
      if (method === "PATCH") return patchVault(clock, vaultId, init);
      if (method === "DELETE") return deleteVault(clock, vaultId);
      return jsonResponse(404, { detail: "Not Found" });
    }
    if (parts.length === 2 && parts[1] === "changes" && method === "GET") {
      return pull(parts[0], query);
    }
    if (parts.length === 3 && parts[1] === "items") {
      const vaultId = parts[0];
      const itemId = parts[2];
      if (method === "GET") return getItem(vaultId, itemId);
      if (method === "PUT") return putItem(clock, vaultId, itemId, init);
      if (method === "DELETE") return deleteItem(clock, vaultId, itemId, query);
      return jsonResponse(404, { detail: "Not Found" });
    }
    return jsonResponse(404, { detail: "Not Found" });
  }

  // --- vault routes ----------------------------------------------------------

  async function createVault(clock: number, init: RequestInit): Promise<Response> {
    const limit = checkWriteLimit(clock);
    if (!limit.ok) return errorResponse(429, { code: "rate_limit_exceeded" }, { "Retry-After": String(limit.retryAfter) });
    const fields = nameFields(await parseBody(init));
    if (!fields.ok) return fields.response;
    if (vaults.size >= vaultLimit) {
      return errorResponse(403, { code: "vault_limit_reached", vault_limit: vaultLimit, vault_count: vaults.size });
    }
    const id = crypto.randomUUID();
    const vault: InternalVault = {
      id,
      name: fields.name,
      nameDek: fields.dek,
      cursor: 0,
      createdAt: clock,
      updatedAt: clock,
      items: new Map(),
    };
    vaults.set(id, vault);
    recordWrite(clock);
    return jsonResponse(201, vaultPayload(vault));
  }

  function listVaults(): Response {
    return jsonResponse(200, {
      vaults: [...vaults.values()].map(vaultPayload),
      vault_limit: vaultLimit,
    });
  }

  function getVault(vaultId: string): Response {
    const vault = findVault(vaultId);
    if (vault === null) return errorResponse(404, { code: "vault_not_found" });
    return jsonResponse(200, vaultPayload(vault));
  }

  async function patchVault(clock: number, vaultId: string, init: RequestInit): Promise<Response> {
    const limit = checkWriteLimit(clock);
    if (!limit.ok) return errorResponse(429, { code: "rate_limit_exceeded" }, { "Retry-After": String(limit.retryAfter) });
    const fields = nameFields(await parseBody(init));
    if (!fields.ok) return fields.response;
    const vault = findVault(vaultId);
    if (vault === null) return errorResponse(404, { code: "vault_not_found" });
    vault.name = fields.name;
    vault.nameDek = fields.dek;
    vault.updatedAt = clock;
    recordWrite(clock);
    return jsonResponse(200, vaultPayload(vault));
  }

  function deleteVault(clock: number, vaultId: string): Response {
    const limit = checkWriteLimit(clock);
    if (!limit.ok) return errorResponse(429, { code: "rate_limit_exceeded" }, { "Retry-After": String(limit.retryAfter) });
    const vault = findVault(vaultId);
    if (vault === null) return errorResponse(404, { code: "vault_not_found" });
    vaults.delete(vault.id);
    recordWrite(clock);
    return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
  }

  // --- pull ------------------------------------------------------------------

  function pull(vaultId: string, query: URLSearchParams): Response {
    const sinceRaw = query.get("since");
    let since = 0;
    if (sinceRaw !== null && sinceRaw !== "") {
      const parsed = asciiInt(sinceRaw);
      if (parsed === null || parsed > MAX_CURSOR) return errorResponse(400, { code: "invalid_cursor" });
      since = parsed;
    }
    const limitRaw = query.get("limit");
    let limit = PULL_DEFAULT_LIMIT;
    if (limitRaw !== null && limitRaw !== "") {
      const parsed = asciiInt(limitRaw);
      if (parsed === null || parsed < 1 || parsed > PULL_MAX_LIMIT) return errorResponse(400, { code: "invalid_limit" });
      limit = parsed;
    }
    const vault = findVault(vaultId);
    if (vault === null) return errorResponse(404, { code: "vault_not_found" });

    const candidates = [...vault.items.values()].filter((item) => item.seq > since).sort((a, b) => a.seq - b.seq);
    const page: InternalItem[] = [];
    let bytes = 0;
    for (const item of candidates) {
      const itemBytes = item.deleted ? 0 : (item.blob as Uint8Array).length;
      if (page.length === 0 || bytes + itemBytes <= pageByteBudget) {
        page.push(item);
        bytes += itemBytes;
        if (page.length >= limit) break;
      } else {
        break;
      }
    }
    const hasMore = page.length < candidates.length;
    const cursor = page.length > 0 ? page[page.length - 1].seq : since;
    return jsonResponse(200, {
      items: page.map((item) => applyItemFaults(item, fullPayload(item))),
      cursor,
      has_more: hasMore,
    });
  }

  // --- items -----------------------------------------------------------------

  function getItem(vaultId: string, itemId: string): Response {
    const vault = findVault(vaultId);
    if (vault === null) return errorResponse(404, { code: "vault_not_found" });
    if (!UUID_RE.test(itemId)) return errorResponse(404, { code: "item_not_found" });
    const item = vault.items.get(itemId);
    if (item === undefined) return errorResponse(404, { code: "item_not_found" });
    return jsonResponse(200, fullPayload(item));
  }

  function parseExpectedRevision(raw: string | null, allowZero: boolean): { ok: true; value: number } | { ok: false; response: Response } {
    if (raw === null || raw === "") {
      if (allowZero) return { ok: true, value: 0 };
      return { ok: false, response: errorResponse(400, { code: "invalid_expected_revision" }) };
    }
    const parsed = asciiInt(raw);
    if (parsed === null) return { ok: false, response: errorResponse(400, { code: "invalid_expected_revision" }) };
    if (parsed < (allowZero ? 0 : 1) || parsed > 2_147_483_647) {
      return { ok: false, response: errorResponse(400, { code: "invalid_expected_revision" }) };
    }
    return { ok: true, value: parsed };
  }

  async function putItem(clock: number, vaultId: string, itemId: string, init: RequestInit): Promise<Response> {
    if (!UUID_RE.test(itemId)) return errorResponse(404, { code: "item_not_found" });
    const limit = checkWriteLimit(clock);
    if (!limit.ok) return errorResponse(429, { code: "rate_limit_exceeded" }, { "Retry-After": String(limit.retryAfter) });
    const form = formDataOf(init);
    const dekText = form?.get("dek_wrapped");
    const expected = parseExpectedRevision(form?.get("expected_revision")?.toString() ?? null, true);
    if (!expected.ok) return expected.response;
    const dek = decodeB64url(dekText ?? null, WRAP_LEN);
    if (!dek.ok) return errorResponse(400, { code: dek.code });
    const wrappedKey = dekText as string;
    const blob = await fileBytesOf(init);
    if (blob === null) return errorResponse(400, { code: "bad_container" });
    if (blob.length > MAX_VAULT_ITEM_BYTES) {
      return errorResponse(413, { code: "item_too_large", max_bytes: MAX_VAULT_ITEM_BYTES });
    }
    if (!isDxe1(blob)) return errorResponse(400, { code: "bad_container" });
    const vault = findVault(vaultId);
    if (vault === null) return errorResponse(404, { code: "vault_not_found" });

    if (expected.value === 0) {
      const existing = vault.items.get(itemId);
      if (existing !== undefined) {
        return errorResponse(409, conflictBody(existing));
      }
      if (vault.items.size >= itemLimit) {
        return errorResponse(403, { code: "item_limit_reached", item_limit: itemLimit, item_count: vault.items.size });
      }
      vault.cursor += 1;
      const item: InternalItem = {
        id: itemId,
        revision: 1,
        seq: vault.cursor,
        deleted: false,
        createdAt: clock,
        updatedAt: clock,
        dek: wrappedKey,
        blob,
        history: [],
      };
      item.history.push({ revision: item.revision, seq: item.seq, deleted: false, blob: new Uint8Array(blob), dek_wrapped: wrappedKey });
      vault.items.set(itemId, item);
      recordWrite(clock);
      return jsonResponse(201, metaPayload(item));
    }

    const item = vault.items.get(itemId);
    if (item === undefined) return errorResponse(404, { code: "item_not_found" });
    if (item.revision !== expected.value) {
      return errorResponse(409, conflictBody(item));
    }
    vault.cursor += 1;
    item.revision += 1;
    item.seq = vault.cursor;
    item.deleted = false;
    item.updatedAt = clock;
    item.dek = wrappedKey;
    item.blob = blob;
    item.history.push({ revision: item.revision, seq: item.seq, deleted: false, blob: new Uint8Array(blob), dek_wrapped: wrappedKey });
    recordWrite(clock);
    return jsonResponse(200, metaPayload(item));
  }

  function deleteItem(clock: number, vaultId: string, itemId: string, query: URLSearchParams): Response {
    if (!UUID_RE.test(itemId)) return errorResponse(404, { code: "item_not_found" });
    const limit = checkWriteLimit(clock);
    if (!limit.ok) return errorResponse(429, { code: "rate_limit_exceeded" }, { "Retry-After": String(limit.retryAfter) });
    const expected = parseExpectedRevision(query.get("expected_revision"), false);
    if (!expected.ok) return expected.response;
    const vault = findVault(vaultId);
    if (vault === null) return errorResponse(404, { code: "vault_not_found" });
    const item = vault.items.get(itemId);
    if (item === undefined) return errorResponse(404, { code: "item_not_found" });
    if (item.revision !== expected.value) {
      return errorResponse(409, conflictBody(item));
    }
    if (!item.deleted) {
      vault.cursor += 1;
      item.revision += 1;
      item.seq = vault.cursor;
      item.deleted = true;
      item.updatedAt = clock;
      item.dek = null;
      item.blob = null;
      item.history.push({ revision: item.revision, seq: item.seq, deleted: true, blob: null, dek_wrapped: null });
      recordWrite(clock);
    }
    return jsonResponse(200, metaPayload(item));
  }

  // --- the fetchFn ------------------------------------------------------------

  return {
    async fetch(path, init = {}) {
      const method = typeof init.method === "string" ? init.method.toUpperCase() : "GET";
      const filePart = init.body instanceof FormData ? init.body.get("file") : null;
      const fileBytes = filePart !== null && typeof filePart !== "string" ? (await filePart.arrayBuffer()).byteLength : null;
      calls.push({ method, path, fileBytes });

      for (const slot of faults) {
        const fault = slot.fault;
        if (slot.used) continue;
        if (fault.kind === "server-write") {
          // A server that repeats an old version, invents one, or brings a
          // deleted item back: the bytes land as the item's next change.
          if (applyServerWrite(fault)) slot.used = true;
          continue;
        }
        if (fault.kind === "answer" && faultMatches(fault, method, path)) {
          slot.used = true;
          return jsonResponse(fault.status, fault.body);
        }
        if (fault.kind === "lost-answer" && faultMatches(fault, method, path)) {
          slot.used = true;
          await handle(method, path, init);
          throw new Error("fake vault server: the answer was lost");
        }
      }
      return handle(method, path, init);
    },

    state(): ReadonlyMap<string, FakeVaultState> {
      const out = new Map<string, FakeVaultState>();
      for (const vault of vaults.values()) {
        const items = new Map<string, FakeItemState>();
        for (const item of vault.items.values()) {
          items.set(item.id, {
            id: item.id,
            revision: item.revision,
            seq: item.seq,
            deleted: item.deleted,
            size_bytes: item.deleted ? 0 : (item.blob as Uint8Array).length,
            dek_wrapped: item.dek,
            blob: item.blob,
          });
        }
        out.set(vault.id, {
          id: vault.id,
          name: vault.name,
          name_dek_wrapped: vault.nameDek,
          cursor: vault.cursor,
          created_at: iso(vault.createdAt),
          updated_at: iso(vault.updatedAt),
          items,
        });
      }
      return out;
    },

    calls(): readonly FakeVaultCall[] {
      return calls;
    },

    history(vaultId: string, itemId: string): readonly FakeVersion[] {
      const vault = vaults.get(vaultId);
      const item = vault?.items.get(itemId);
      return item ? item.history.map((version) => ({ ...version, blob: version.blob ? new Uint8Array(version.blob) : null })) : [];
    },

    setFaults(next: readonly FakeFault[]): void {
      faults = next.map((fault) => ({ fault, used: false }));
    },
  };
}
