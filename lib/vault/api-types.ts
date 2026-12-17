/**
 * Strict parsers of the vault API's JSON answers.
 * Spec: dropitx-api `docs/API.md`, "Internal — Encrypted vaults and sync"
 * (item and vault shapes) and `app/internal/vaults.py` (the payloads).
 *
 * The server is not trusted (contract section 1): every answer goes through
 * these parsers and a wrong shape is refused, never repaired or guessed.
 * Each returns { ok: true, value } or { ok: false, where }.
 */

import type { ChangesPage, ItemDto, ItemMetaDto, VaultDto } from "./transport.ts";

export type Parsed<T> = { ok: true; value: T } | { ok: false; where: string };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const STANDARD_BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;
const WRAPPED_KEY_RE = /^[A-Za-z0-9_-]{80}$/;

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_RE.test(value);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A safe integer, never negative. */
function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isTimestamp(value: unknown): value is string {
  return typeof value === "string";
}

/** Standard base64 (letters, digits, +, /, then = at the end only) that decodes. */
export function decodeStandardBase64(value: unknown): Uint8Array | null {
  if (typeof value !== "string") return null;
  if (!STANDARD_BASE64_RE.test(value)) return null;
  let binary: string;
  try {
    binary = atob(value);
  } catch {
    return null;
  }
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

function parseItemMetaFields(
  raw: Record<string, unknown>,
  prefix: string,
): { ok: true; meta: ItemMetaDto } | { ok: false; where: string } {
  if (!isUuid(raw.id)) return { ok: false, where: `${prefix}.id` };
  if (!isCount(raw.revision)) return { ok: false, where: `${prefix}.revision` };
  if (!isCount(raw.seq)) return { ok: false, where: `${prefix}.seq` };
  if (typeof raw.deleted !== "boolean") return { ok: false, where: `${prefix}.deleted` };
  if (!isCount(raw.enc_version)) return { ok: false, where: `${prefix}.enc_version` };
  if (!isCount(raw.size_bytes)) return { ok: false, where: `${prefix}.size_bytes` };
  if (!isTimestamp(raw.created_at)) return { ok: false, where: `${prefix}.created_at` };
  if (!isTimestamp(raw.updated_at)) return { ok: false, where: `${prefix}.updated_at` };
  return {
    ok: true,
    meta: {
      id: raw.id,
      revision: raw.revision,
      seq: raw.seq,
      deleted: raw.deleted,
      enc_version: raw.enc_version,
      size_bytes: raw.size_bytes,
      created_at: raw.created_at,
      updated_at: raw.updated_at,
    },
  };
}

/** Parse an item metadata object (`ItemMeta`). */
export function parseItemMeta(raw: unknown): Parsed<ItemMetaDto> {
  if (!isObject(raw)) return { ok: false, where: "meta" };
  const meta = parseItemMetaFields(raw, "meta");
  return meta.ok ? { ok: true, value: meta.meta } : { ok: false, where: meta.where };
}

/** Parse a full item (`Item`): metadata plus dek_wrapped and blob. */
export function parseItem(raw: unknown): Parsed<ItemDto> {
  if (!isObject(raw)) return { ok: false, where: "item" };
  const meta = parseItemMetaFields(raw, "item");
  if (!meta.ok) return { ok: false, where: meta.where };
  const deleted = meta.meta.deleted;
  const hasBlobKey = "blob" in raw;
  const hasDekKey = "dek_wrapped" in raw;
  if (deleted) {
    if (!hasBlobKey || !hasDekKey) return { ok: false, where: "item" };
    if (raw.blob !== null) return { ok: false, where: "item.blob" };
    if (raw.dek_wrapped !== null) return { ok: false, where: "item.dek_wrapped" };
    return {
      ok: true,
      value: { ...meta.meta, dek_wrapped: null, blob: null },
    };
  }
  if (raw.dek_wrapped === null || typeof raw.dek_wrapped !== "string" || !WRAPPED_KEY_RE.test(raw.dek_wrapped)) {
    return { ok: false, where: "item.dek_wrapped" };
  }
  if (raw.blob === null) return { ok: false, where: "item.blob" };
  const blob = decodeStandardBase64(raw.blob);
  if (blob === null) return { ok: false, where: "item.blob" };
  return {
    ok: true,
    value: { ...meta.meta, dek_wrapped: raw.dek_wrapped, blob },
  };
}

/** Whether the raw object has the keys `blob` and `dek_wrapped` (a full item). */
export function hasFullItemKeys(raw: Record<string, unknown>): boolean {
  return "blob" in raw && "dek_wrapped" in raw;
}

/** Parse a vault object. */
export function parseVault(raw: unknown): Parsed<VaultDto> {
  if (!isObject(raw)) return { ok: false, where: "vault" };
  if (!isUuid(raw.id)) return { ok: false, where: "vault.id" };
  const nameSet = raw.name !== null;
  const wrappedSet = raw.name_dek_wrapped !== null;
  if (nameSet !== wrappedSet) return { ok: false, where: "vault.name" };
  let name: string | null = null;
  if (nameSet) {
    if (decodeStandardBase64(raw.name) === null) return { ok: false, where: "vault.name" };
    name = raw.name as string;
  }
  let nameDek: string | null = null;
  if (wrappedSet) {
    if (typeof raw.name_dek_wrapped !== "string" || !WRAPPED_KEY_RE.test(raw.name_dek_wrapped)) {
      return { ok: false, where: "vault.name_dek_wrapped" };
    }
    nameDek = raw.name_dek_wrapped;
  }
  if (!isCount(raw.cursor)) return { ok: false, where: "vault.cursor" };
  if (!isTimestamp(raw.created_at)) return { ok: false, where: "vault.created_at" };
  if (!isTimestamp(raw.updated_at)) return { ok: false, where: "vault.updated_at" };
  return {
    ok: true,
    value: {
      id: raw.id,
      name,
      name_dek_wrapped: nameDek,
      cursor: raw.cursor,
      created_at: raw.created_at,
      updated_at: raw.updated_at,
    },
  };
}

/**
 * Parse a changes page: items in `seq` order, each after `since`, the cursor
 * at the last item's `seq` (or `since` when the page is empty).
 */
export function parseChangesPage(raw: unknown, since: number): Parsed<ChangesPage> {
  if (!isObject(raw)) return { ok: false, where: "changes" };
  if (!Array.isArray(raw.items)) return { ok: false, where: "changes.items" };
  const items: ItemDto[] = [];
  let previous = since;
  for (const entry of raw.items) {
    const item = parseItem(entry);
    if (!item.ok) return { ok: false, where: item.where };
    if (item.value.seq <= previous) return { ok: false, where: "changes.items" };
    previous = item.value.seq;
    items.push(item.value);
  }
  if (!isCount(raw.cursor)) return { ok: false, where: "changes.cursor" };
  const expectedCursor = items.length > 0 ? items[items.length - 1].seq : since;
  if (raw.cursor !== expectedCursor) return { ok: false, where: "changes.cursor" };
  if (typeof raw.has_more !== "boolean") return { ok: false, where: "changes.has_more" };
  return { ok: true, value: { items, cursor: raw.cursor, has_more: raw.has_more } };
}

/** Parse `{vaults: [...], vault_limit}` of GET /api/vaults. */
export function parseVaultList(raw: unknown): Parsed<{ vaults: VaultDto[]; vault_limit: number }> {
  if (!isObject(raw)) return { ok: false, where: "vaults" };
  if (!Array.isArray(raw.vaults)) return { ok: false, where: "vaults.vaults" };
  const vaults: VaultDto[] = [];
  for (const entry of raw.vaults) {
    const vault = parseVault(entry);
    if (!vault.ok) return { ok: false, where: vault.where };
    vaults.push(vault.value);
  }
  if (!isCount(raw.vault_limit)) return { ok: false, where: "vaults.vault_limit" };
  return { ok: true, value: { vaults, vault_limit: raw.vault_limit } };
}

/**
 * Parse the error envelope `{"detail": {...}}`. Null when the body is not a
 * JSON object with a `detail` object.
 */
export function parseDetail(raw: unknown): Record<string, unknown> | null {
  if (!isObject(raw)) return null;
  const detail = raw.detail;
  if (!isObject(detail)) return null;
  return detail;
}
