/**
 * The editor's encryption support (PR 4b): the pure decisions and wire shapes
 * behind publishing and opening encrypted pages. No React, no storage API —
 * the client components under `components/` call it, and node --test runs it.
 * Imports stay relative with the `.ts` extension, as in `lib/crypto/` and
 * `lib/account-key-session.ts`.
 */

import {
  b64urlDecode,
  b64urlEncode,
  utf8Decode,
  validateItemMeta,
  withKeyFragment,
} from "./crypto/index.ts";
import type { ItemMeta } from "./crypto/item.ts";
import { decodeStrictBase64 } from "./encrypted-share.ts";

/** The name an untitled page keeps inside its container. */
export const UNTITLED_NAME = "Untitled document";

const NAME_MAX_CODE_POINTS = 1024;

// Below U+0020, U+007F, and the bidi overrides: never inside a name.
const DROPPED_POINT = /[\u0000-\u001F\u007F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/;

function isLoneSurrogate(point: string): boolean {
  if (point.length !== 1) return false;
  const code = point.charCodeAt(0);
  return code >= 0xd800 && code <= 0xdfff;
}

/**
 * The container meta for a page: the title, markdown, text. Control characters,
 * U+007F, the bidi overrides and lone surrogates are dropped (a lone surrogate
 * cannot be encoded as UTF-8 and would corrupt the meta frame), the rest is
 * trimmed and cut to 1,024 code points; `UNTITLED_NAME` when nothing is left.
 * The result always passes `validateItemMeta`.
 */
export function buildItemMeta(title: string): ItemMeta {
  const points: string[] = [];
  for (const point of Array.from(title)) {
    if (DROPPED_POINT.test(point) || isLoneSurrogate(point)) continue;
    points.push(point);
  }
  let name = points.join("").trim();
  if (Array.from(name).length > NAME_MAX_CODE_POINTS) {
    name = Array.from(name).slice(0, NAME_MAX_CODE_POINTS).join("");
  }
  return validateItemMeta({ v: 1, name: name || UNTITLED_NAME, mime: "text/markdown", kind: "text" });
}

/** The link that carries the data key after the hash: `url#key=<base64url>`. */
export function encryptLink(url: string, dataKey: Uint8Array): string {
  return withKeyFragment(url, dataKey);
}

// --- uploaded images ---

/** The path segment of the editor's upload route. */
const UPLOADED_PATH = "/public/uploads/";

/** An inline Markdown image mark: `![alt](url)` or `![alt](url "title")`. */
const IMAGE_MARK = /!\[[^\]]*\]\(([^()\s]+)(?:\s+"[^"]*")?\)/g;

/**
 * The distinct image URLs of Markdown image marks whose path holds the editor's
 * upload route. Every other URL is left alone.
 */
export function findUploadedImages(content: string): string[] {
  const found: string[] = [];
  for (const match of content.matchAll(IMAGE_MARK)) {
    const url = match[1];
    if (!url.includes(UPLOADED_PATH)) continue;
    if (!found.includes(url)) found.push(url);
  }
  return found;
}

/** The most bytes one embedded image may hold: 5 MiB. */
export const MAX_EMBEDDED_IMAGE_BYTES = 5 * 1024 * 1024;

const EMBEDDABLE_MIMES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

/** True for the four raster types an encrypted page may keep inside itself. */
export function isEmbeddableImage(mime: string): boolean {
  return EMBEDDABLE_MIMES.has(mime);
}

const EXTENSION_MIMES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
};

/** The image mime a URL's extension names, or null. */
export function mimeFromUrl(url: string): string | null {
  const clean = url.split("#")[0].split("?")[0];
  const dot = clean.lastIndexOf(".");
  if (dot < 0 || dot === clean.length - 1) return null;
  return EXTENSION_MIMES[clean.slice(dot + 1).toLowerCase()] ?? null;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/** `data:<mime>;base64,<bytes>` — the data URL one image becomes. */
export function dataUrlFromBytes(mime: string, bytes: Uint8Array): string {
  return `data:${mime};base64,${bytesToBase64(bytes)}`;
}

/** How one image is read for inlining: its mime (or null) and its bytes. */
export interface ImageRead {
  mime: string | null;
  bytes: Uint8Array;
}

export interface InlinedImages {
  content: string;
  failed: string[];
}

/**
 * Every image URL becomes a data URL in the content. The mime comes from the
 * read or from the extension and must be one of the four raster types; an
 * image over `MAX_EMBEDDED_IMAGE_BYTES` is refused too. Any failure: the
 * content is returned unchanged and `failed` lists the URLs — the caller sends
 * nothing.
 */
export async function inlineImages(
  content: string,
  urls: string[],
  read: (url: string) => Promise<ImageRead>,
): Promise<InlinedImages> {
  const failed: string[] = [];
  const replacements: Array<[string, string]> = [];
  for (const url of urls) {
    try {
      const image = await read(url);
      const mime = image.mime ?? mimeFromUrl(url);
      if (!mime || !isEmbeddableImage(mime)) {
        failed.push(url);
        continue;
      }
      if (image.bytes.length > MAX_EMBEDDED_IMAGE_BYTES) {
        failed.push(url);
        continue;
      }
      replacements.push([url, dataUrlFromBytes(mime, image.bytes)]);
    } catch {
      failed.push(url);
    }
  }
  if (failed.length > 0) return { content, failed };
  // Longest URL first, so one URL that prefixes another cannot eat its
  // replacement. The swap happens inside Markdown image marks only: a link
  // with the same URL, or the URL in plain text, stays as it is.
  replacements.sort((a, b) => b[0].length - a[0].length);
  /** The mark with its URL capture swapped; the first `](` ends the alt text. */
  const swapMark = (mark: string, url: string, dataUrl: string): string => {
    const start = mark.indexOf("](") + 2;
    if (mark.slice(start, start + url.length) !== url) return mark;
    return mark.slice(0, start) + dataUrl + mark.slice(start + url.length);
  };
  let inlined = content;
  for (const [url, dataUrl] of replacements) {
    inlined = inlined.replace(IMAGE_MARK, (mark, markUrl: string) =>
      markUrl === url ? swapMark(mark, url, dataUrl) : mark,
    );
  }
  return { content: inlined, failed: [] };
}

// --- the publish form ---

/** The multipart file part's constant name: the title never travels outside the container. */
export const PUBLISH_FILE_NAME = "page.dxe";

export interface EncryptedPublishFormInput {
  container: Uint8Array;
  /** The owner wrap from `sealItem`, 60 bytes; encoded base64url on the wire. */
  dekWrappedOwner: Uint8Array;
  isPrivate?: boolean;
  expiresIn?: string;
  burnAfterReading?: boolean;
  oneTimeDownload?: boolean;
  maxDownloads?: number;
  password?: string;
}

/**
 * The multipart body of POST /api/encrypted and PUT /api/encrypted/{slug}:
 * exactly `file`, `dek_wrapped_owner`, and the options that are set. Nothing
 * else, ever — no title, no passphrase, no data key.
 */
export function buildEncryptedPublishForm(input: EncryptedPublishFormInput): FormData {
  const form = new FormData();
  // `buffer.slice` hands Blob a plain ArrayBuffer (a view's ArrayBufferLike
  // type is not a BlobPart), and Blob copies the bytes anyway.
  const containerBytes = input.container.buffer.slice(
    input.container.byteOffset,
    input.container.byteOffset + input.container.byteLength,
  ) as ArrayBuffer;
  form.append(
    "file",
    new Blob([containerBytes], { type: "application/octet-stream" }),
    PUBLISH_FILE_NAME,
  );
  form.append("dek_wrapped_owner", b64urlEncode(input.dekWrappedOwner));
  if (input.isPrivate !== undefined) form.append("is_private", String(input.isPrivate));
  if (input.expiresIn) form.append("expires_in", input.expiresIn);
  if (input.burnAfterReading !== undefined) form.append("burn_after_reading", String(input.burnAfterReading));
  if (input.oneTimeDownload !== undefined) form.append("one_time_download", String(input.oneTimeDownload));
  if (input.maxDownloads !== undefined) form.append("max_downloads", String(input.maxDownloads));
  if (input.password) form.append("password", input.password);
  return form;
}

// --- the editor's two switches ---

/**
 * True only while the page itself is an encrypted page — one loaded as a DXE1
 * row, or one this editor published or updated with encryption: then the
 * panes, the preview and the publish bar step aside while the tab is not
 * unlocked. A plain page keeps its editor even with the switch on; the bar's
 * Publish stays disabled with its reason instead.
 */
export function shouldHideWhileLocked(pageIsEncrypted: boolean): boolean {
  return pageIsEncrypted;
}

/** True only when the page is plain and the switch is off: drafts stay local then. */
export function draftsAllowed(encryptOn: boolean, loadedEncrypted: boolean): boolean {
  return !encryptOn && !loadedEncrypted;
}

/** The Encrypt switch's start for an opened page: on for a DXE1 row, off otherwise. */
export function initialEncryptSwitch(loadedEncrypted: boolean): boolean {
  return loadedEncrypted;
}

// --- opening a DXE1 page ---

/** The /content body of a DXE1 row, as the API sends it. */
export interface EncryptedBodyShape {
  content?: unknown;
  encoding?: unknown;
  dek_wrapped_owner?: unknown;
}

export type DecodedEncryptedBody =
  | { ok: true; meta: ItemMeta; plaintext: string }
  | { ok: false };

/**
 * The /content body of a DXE1 row, read the way items 5 and 9 read it: the
 * container is standard base64 with padding (the API writes `base64.b64encode`,
 * so `+`, `/` and `=` appear), and `dek_wrapped_owner` is base64url. A body
 * whose encoding is not `base64`, whose container the strict standard decoder
 * refuses, or whose wrap does not decode, is not text on screen: `ok: false`.
 * An `open` that throws (a lock mid-way, a key that does not open the
 * container) propagates — the caller decides the pane from the error.
 */
export async function decodeEncryptedBody(
  body: EncryptedBodyShape,
  open: (container: Uint8Array, dekWrapped: Uint8Array) => Promise<{ meta: ItemMeta; plaintext: Uint8Array }>,
): Promise<DecodedEncryptedBody> {
  if (body.encoding !== "base64") return { ok: false };
  const container = decodeStrictBase64(typeof body.content === "string" ? body.content : "");
  if (container === null) return { ok: false };
  if (typeof body.dek_wrapped_owner !== "string") return { ok: false };
  let dekWrapped: Uint8Array;
  try {
    dekWrapped = b64urlDecode(body.dek_wrapped_owner);
  } catch {
    return { ok: false };
  }
  const opened = await open(container, dekWrapped);
  return { ok: true, meta: opened.meta, plaintext: utf8Decode(opened.plaintext) };
}

// --- a second user in the tab ---

/**
 * True only when both uids are non-null and differ: a uid arriving after a
 * sign-out that belongs to someone else. The caller remembers the last non-null
 * uid across sign-outs, so "a uid, a sign-out, the same uid" is false and "a
 * uid, a sign-out, another uid" is true.
 */
export function userChanged(before: string | null, after: string | null): boolean {
  return before !== null && after !== null && before !== after;
}

// --- the title an update sends, the name a loaded row shows ---

/**
 * The title an update sends: on a turn-off, the trimmed title whenever it is
 * non-empty — an encrypted row has no title on the server (it lives inside
 * the container), so `initialTitle` says nothing about it and an unchanged
 * title must still be sent. Otherwise today's rule: sent only when the user
 * changed it. `null` sends nothing.
 */
export function updateTitleToSend(title: string, initialTitle: string, turningEncryptionOff: boolean): string | null {
  const trimmed = title.trim();
  if (turningEncryptionOff) return trimmed || null;
  return trimmed && trimmed !== initialTitle ? trimmed : null;
}

/**
 * The name a loaded row shows in the title field: the title, else the
 * filename of a plain row only — a DXE1 row's filename is `<slug>.dxe`,
 * never a name to show — else `undefined`.
 */
export function loadedDisplayName(meta: {
  title?: string | null;
  filename?: string | null;
  encrypted?: boolean;
}): string | undefined {
  if (meta.title) return meta.title;
  if (!meta.encrypted && meta.filename) return meta.filename;
  return undefined;
}

// --- a save that never leaves as another account ---

/** What a save needs around its request: the account's guard and the drawn bytes. */
export interface SendEncryptedSaveDeps {
  /** Throws when the signed-in account moved since the save started. */
  assertMoved: () => void;
  /** The request, invoked only after `assertMoved` came back, with no await between. */
  send: () => Promise<Response>;
  /** Wipes what the save drew (the sealed item's data key). */
  wipe: () => void;
}

export type SendEncryptedSaveResult = { sent: true; response: Response } | { sent: false };

/**
 * One save, held to the account that started it: the assert runs with no
 * await between it and `send` — a hit wipes what was drawn and sends
 * nothing. After an answer the assert runs again: on a hit `{ sent: false }`
 * and the caller stores no result row and shows no toast, so nothing of the
 * answer enters the page.
 */
export async function sendEncryptedSave(deps: SendEncryptedSaveDeps): Promise<SendEncryptedSaveResult> {
  const hit = (): { sent: false } => {
    deps.wipe();
    return { sent: false };
  };
  try {
    deps.assertMoved();
  } catch {
    return hit();
  }
  const response = await deps.send();
  try {
    deps.assertMoved();
  } catch {
    return hit();
  }
  return { sent: true, response };
}

/**
 * True when the account's assert returns: the answer may enter the page.
 * False when it throws — the caller ends the flow with nothing shown. The
 * caller keeps no `await` between this line and the adoption it guards, so a
 * change inside the answer's own read is seen before anything is adopted.
 */
export function stillSameAccount(assertMoved: () => void): boolean {
  try {
    assertMoved();
    return true;
  } catch {
    return false;
  }
}

// --- the words a failed encrypted publish or update shows ---

const SHARE_STATE_CONFLICT_WORDS = "This page changed on another device. Load it again, then retry.";

/**
 * The words for a refused encrypted publish or update. The API's own detail
 * codes first: a 409 `share_state_conflict` (the row moved under this write)
 * and a 413 `storage_limit` (the API's message after the given prefix — U4).
 * Everything else keeps the words `apiDetailWords` computed from the same
 * detail: a string detail as is, a validation list joined, otherwise the
 * fallback.
 */
export function encryptedApiErrorWords(
  status: number,
  detail: unknown,
  storagePrefix: string,
  plainWords: string,
): string {
  if (detail && typeof detail === "object" && !Array.isArray(detail)) {
    const record = detail as Record<string, unknown>;
    if (status === 409 && record.code === "share_state_conflict") return SHARE_STATE_CONFLICT_WORDS;
    if (record.code === "storage_limit" && typeof record.message === "string") {
      return `${storagePrefix}${record.message}`;
    }
  }
  return plainWords;
}
