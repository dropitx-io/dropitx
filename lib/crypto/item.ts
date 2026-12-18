/**
 * Encrypted items: the DXE1 container format (spec: docs/e2ee-dxe1.md, sections 5 and 8).
 *
 * H          = "DXE1" || u32be(chunk_size) || u64be(plain_len)
 * P          = u32be(meta_len) || meta_utf8 || content
 * aad_i      = H || u32be(i) || (0x01 if i is the last chunk else 0x00)
 * container  = H || for each chunk: u32be(12 + len(chunk_i) + 16) || iv_i || ct_i
 */

import { concatBytes, equalBytes, utf8Encode, utf8Decode, wipe } from "./bytes.ts";
import type { Rng } from "./bytes.ts";
import { CryptoError } from "./errors.ts";
import { unwrapKey, wrapContextItem, wrapKey } from "./account.ts";

export const DEFAULT_CHUNK = 1048576;
export const MIN_CHUNK = 1024;
export const MAX_CHUNK = 1048576;
export const MAX_META_LEN = 16384;
/** 50 MiB: the reader guard and the Stage 1 product cap (tests pass maxPlainSize to go higher). */
export const DEFAULT_MAX_PLAIN = 52428800;

const KEY_LEN = 32;
const IV_LEN = 12;
const TAG_LEN = 16;
const HEADER_LEN = 16;
const NAME_MAX_CODE_POINTS = 1024;
const MIME_PATTERN = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/;
const MAGIC = utf8Encode("DXE1");

export interface ItemMeta {
  v: 1;
  /** The id of the item (vault-item-format section 3). Absent on a vault-name container. */
  id?: string;
  name: string;
  mime: string;
  kind: "text" | "binary";
}

/** The id of an item container: 1 to 64 characters, each a digit, a lower-case ASCII letter or `-`. */
const ITEM_ID_PATTERN = /^[0-9a-z-]{1,64}$/;

export interface EncryptedItem {
  container: Uint8Array;
  dataKey: Uint8Array;
  meta: ItemMeta;
}

/** Validate an item meta object from untrusted JSON. Throws BAD_FORMAT on anything else. */
export function validateItemMeta(meta: unknown): ItemMeta {
  if (typeof meta !== "object" || meta === null || Array.isArray(meta)) {
    throw new CryptoError("BAD_FORMAT");
  }
  const record = meta as Record<string, unknown>;
  if (record.v !== 1) throw new CryptoError("BAD_FORMAT");
  if (typeof record.name !== "string" || typeof record.mime !== "string" || typeof record.kind !== "string") {
    throw new CryptoError("BAD_FORMAT");
  }
  if (countCodePoints(record.name) > NAME_MAX_CODE_POINTS) throw new CryptoError("BAD_FORMAT");
  if (hasLoneSurrogates(record.name)) throw new CryptoError("BAD_FORMAT");
  if (!MIME_PATTERN.test(record.mime)) throw new CryptoError("BAD_FORMAT");
  if (record.kind !== "text" && record.kind !== "binary") throw new CryptoError("BAD_FORMAT");
  if (record.id !== undefined) {
    if (typeof record.id !== "string" || !ITEM_ID_PATTERN.test(record.id)) throw new CryptoError("BAD_FORMAT");
  }
  // Key order is part of the sealed bytes: v, id, name, mime, kind.
  return record.id === undefined
    ? { v: 1, name: record.name, mime: record.mime, kind: record.kind }
    : { v: 1, id: record.id, name: record.name, mime: record.mime, kind: record.kind };
}

/**
 * Seal one item version. Draws the data key (32) and then one IV (12) per chunk, in order,
 * from rng. chunkSize must be within MIN_CHUNK..MAX_CHUNK.
 */
export async function encryptItem(
  plaintext: Uint8Array,
  meta: ItemMeta,
  rng?: Rng,
  opts?: { chunkSize?: number; maxPlainSize?: number },
): Promise<EncryptedItem> {
  const validMeta = validateItemMeta(meta);
  const chunkSize = opts?.chunkSize ?? DEFAULT_CHUNK;
  if (!Number.isInteger(chunkSize) || chunkSize < MIN_CHUNK || chunkSize > MAX_CHUNK) {
    throw new CryptoError("BAD_FORMAT");
  }
  // The writer guard equals the reader guard: reject before building anything.
  const maxPlainSize = opts?.maxPlainSize ?? DEFAULT_MAX_PLAIN;
  if (!Number.isSafeInteger(maxPlainSize) || maxPlainSize < 0) throw new CryptoError("BAD_FORMAT");
  if (plaintext.length > maxPlainSize) throw new CryptoError("TOO_LARGE");
  const metaJson = JSON.stringify(validMeta);
  const metaBytes = utf8Encode(metaJson);
  if (metaBytes.length > MAX_META_LEN) throw new CryptoError("BAD_FORMAT");
  // The reader caps plain_len = 4 + meta_len + content; the writer refuses the same
  // sum before the body is built, so nothing is sealed that the reader would reject.
  const plainLen = 4 + metaBytes.length + plaintext.length;
  if (plainLen > maxPlainSize) throw new CryptoError("TOO_LARGE");
  const body = concatBytes(u32be(metaBytes.length), metaBytes, plaintext);
  const count = Math.max(1, Math.ceil(plainLen / chunkSize));
  const dataKey = draw(rng, KEY_LEN);
  // A wrong-length draw never reaches SubtleCrypto as a raw exception.
  if (dataKey.length !== KEY_LEN) throw new CryptoError("BAD_FORMAT");
  const header = concatBytes(MAGIC, u32be(chunkSize), u64be(plainLen));
  const aesKey = await importAesKey(dataKey);
  const parts: Uint8Array[] = [header];
  for (let i = 0; i < count; i++) {
    const iv = draw(rng, IV_LEN);
    const chunk = body.slice(i * chunkSize, (i + 1) * chunkSize);
    const isLast = i === count - 1;
    const aad = concatBytes(header, u32be(i), new Uint8Array([isLast ? 1 : 0]));
    const ciphertext = await globalThis.crypto.subtle.encrypt(
      { name: "AES-GCM", iv: toBuffer(iv), additionalData: toBuffer(aad), tagLength: 128 },
      aesKey,
      toBuffer(chunk),
    );
    parts.push(concatBytes(u32be(IV_LEN + chunk.length + TAG_LEN), iv, new Uint8Array(ciphertext)));
  }
  return { container: concatBytes(...parts), dataKey, meta: validMeta };
}

/**
 * Open a container, checking structure before any cryptography or large allocation
 * (spec section 5, in order). Throws UNSUPPORTED_VERSION, BAD_FORMAT, TOO_LARGE,
 * CORRUPT or DECRYPT_FAILED.
 */
export async function decryptItem(
  container: Uint8Array,
  dataKey: Uint8Array,
  opts?: { maxPlainSize?: number },
): Promise<{ meta: ItemMeta; plaintext: Uint8Array }> {
  if (dataKey.length !== KEY_LEN) throw new CryptoError("BAD_FORMAT");
  const maxPlainSize = opts?.maxPlainSize ?? DEFAULT_MAX_PLAIN;
  if (!Number.isSafeInteger(maxPlainSize) || maxPlainSize < 0) throw new CryptoError("BAD_FORMAT");
  const magicPresent = container.length >= MAGIC.length && equalBytes(container.slice(0, MAGIC.length), MAGIC);
  if (!magicPresent && container.length >= MAGIC.length) throw new CryptoError("UNSUPPORTED_VERSION");
  if (container.length < HEADER_LEN + 4 + IV_LEN + TAG_LEN) throw new CryptoError("BAD_FORMAT");

  const view = new DataView(container.buffer, container.byteOffset, container.byteLength);
  const chunkSize = view.getUint32(4, false);
  if (chunkSize < MIN_CHUNK || chunkSize > MAX_CHUNK) throw new CryptoError("BAD_FORMAT");
  const plainLenBig = view.getBigUint64(8, false);
  if (plainLenBig > BigInt(Number.MAX_SAFE_INTEGER)) throw new CryptoError("TOO_LARGE");
  const plainLen = Number(plainLenBig);
  if (plainLen > maxPlainSize) throw new CryptoError("TOO_LARGE");

  const count = Math.max(1, Math.ceil(plainLen / chunkSize));
  const expectedLen = HEADER_LEN + 32 * count + plainLen; // 32 = 4-byte length + IV + tag, per chunk
  if (container.length !== expectedLen) throw new CryptoError("CORRUPT");

  const aesKey = await importAesKey(dataKey);
  const header = container.slice(0, HEADER_LEN);
  const chunks: Uint8Array[] = [];
  let plaintext: Uint8Array | null = null;
  try {
    let offset = HEADER_LEN;
    for (let i = 0; i < count; i++) {
      const declared = view.getUint32(offset, false);
      const want = Math.min(chunkSize, plainLen - i * chunkSize);
      if (declared !== IV_LEN + want + TAG_LEN) throw new CryptoError("CORRUPT");
      const iv = container.slice(offset + 4, offset + 4 + IV_LEN);
      const ciphertext = container.slice(offset + 4 + IV_LEN, offset + 4 + declared);
      const isLast = i === count - 1;
      const aad = concatBytes(header, u32be(i), new Uint8Array([isLast ? 1 : 0]));
      let plain: ArrayBuffer;
      try {
        plain = await globalThis.crypto.subtle.decrypt(
          { name: "AES-GCM", iv: toBuffer(iv), additionalData: toBuffer(aad), tagLength: 128 },
          aesKey,
          toBuffer(ciphertext),
        );
      } catch {
        throw new CryptoError("DECRYPT_FAILED");
      }
      chunks.push(new Uint8Array(plain));
      offset += 4 + declared;
    }
    plaintext = concatBytes(...chunks);
    if (plaintext.length < 4) throw new CryptoError("BAD_FORMAT");

    const plainView = new DataView(plaintext.buffer, plaintext.byteOffset, plaintext.byteLength);
    const metaLen = plainView.getUint32(0, false);
    if (metaLen > MAX_META_LEN || 4 + metaLen > plaintext.length) throw new CryptoError("BAD_FORMAT");
    let metaText: string;
    try {
      metaText = utf8Decode(plaintext.slice(4, 4 + metaLen));
    } catch {
      throw new CryptoError("BAD_FORMAT");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(metaText);
    } catch {
      throw new CryptoError("BAD_FORMAT");
    }
    // The returned plaintext is the one copy that leaves: a fresh slice, so the
    // chunk answers and the concatenated buffer are zeroed behind it, on success
    // and on every throw.
    return { meta: validateItemMeta(parsed), plaintext: plaintext.slice(4 + metaLen) };
  } finally {
    for (const chunk of chunks) wipe(chunk);
    if (plaintext !== null) wipe(plaintext);
  }
}

/** SHA-256 of the whole container: the item's commitment. */
export async function containerCommitment(container: Uint8Array): Promise<Uint8Array> {
  return sha256(container);
}

/** Wrap the data key for the owner, bound to this exact container (draws one IV). */
export async function wrapItemKey(
  container: Uint8Array,
  dataKey: Uint8Array,
  itemWrapKey: Uint8Array,
  rng?: Rng,
): Promise<Uint8Array> {
  if (dataKey.length !== KEY_LEN || itemWrapKey.length !== KEY_LEN) throw new CryptoError("BAD_FORMAT");
  return wrapKey(itemWrapKey, dataKey, await wrapContextItem(container), rng);
}

/** Unwrap the data key; wrong container, wrong key or changed bytes all throw DECRYPT_FAILED. */
export async function unwrapItemKey(
  container: Uint8Array,
  wrappedDataKey: Uint8Array,
  itemWrapKey: Uint8Array,
): Promise<Uint8Array> {
  if (itemWrapKey.length !== KEY_LEN) throw new CryptoError("BAD_FORMAT");
  return unwrapKey(itemWrapKey, wrappedDataKey, await wrapContextItem(container));
}

// --- helpers ---

function toBuffer(bytes: Uint8Array): ArrayBuffer {
  const out = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(out).set(bytes);
  return out;
}

function draw(rng: Rng | undefined, n: number): Uint8Array {
  const bytes = rng ? rng(n) : globalThis.crypto.getRandomValues(new Uint8Array(n));
  if (bytes.length !== n) throw new CryptoError("BAD_FORMAT");
  return bytes;
}

function u32be(value: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value, false);
  return out;
}

function u64be(value: number): Uint8Array {
  if (!Number.isSafeInteger(value) || value < 0) throw new CryptoError("BAD_FORMAT");
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, BigInt(value), false);
  return out;
}

function countCodePoints(text: string): number {
  let n = 0;
  let i = 0;
  while (i < text.length) {
    const code = text.codePointAt(i) ?? 0;
    i += code > 0xffff ? 2 : 1;
    n += 1;
  }
  return n;
}

function hasLoneSurrogates(text: string): boolean {
  for (const symbol of text) {
    const code = symbol.codePointAt(0) ?? 0;
    if (code >= 0xd800 && code <= 0xdfff) return true;
  }
  return false;
}

async function importAesKey(raw: Uint8Array): Promise<CryptoKey> {
  return globalThis.crypto.subtle.importKey("raw", toBuffer(raw), { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
}

async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", toBuffer(bytes)));
}
