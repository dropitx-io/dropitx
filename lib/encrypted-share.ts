/**
 * The encrypted share page's logic (PR 5): which state the page stands in, and
 * the one open step that turns the fetched content body into `meta` + plaintext.
 *
 * Pure module: imported by the client components under `app/(content)/s/[slug]/`
 * and run under node --test. It imports neither the account-key session nor the
 * passphrase policy (A6); `lib/crypto` has no dependency of its own and pulls
 * nothing else in.
 */
import { CryptoError, DEFAULT_MAX_PLAIN, decryptItem, wipe } from "./crypto/index.ts";
import type { ItemMeta } from "./crypto/item.ts";

export type EncryptedShareState = "missing-key" | "gate" | "reveal" | "open";

/** The share facts the state decision reads; a `Pick` of the API's ShareMeta. */
export interface EncryptedShareFacts {
  is_owner: boolean;
  has_password: boolean;
  burn_after_reading: boolean;
  one_time_download: boolean;
}

/**
 * The fixed order: a missing key beats the gate, the gate beats the reveal,
 * and everything else fetches in the browser and opens.
 */
export function encryptedShareState(share: EncryptedShareFacts, hasKey: boolean): EncryptedShareState {
  if (!hasKey) return "missing-key";
  if (!share.is_owner && share.has_password) return "gate";
  if (share.burn_after_reading || share.one_time_download) return "reveal";
  return "open";
}

export type EncryptedShareErrorReason = "changed" | "too-large";

const REASON_WORDS: Record<EncryptedShareErrorReason, string> = {
  changed: "Wrong key or the content was changed.",
  "too-large": "This page is larger than 50 MiB and cannot be opened here.",
};

/** Why a content answer could not be used: the page is gone, the address is rate-limited, or the network failed. */
export type ContentErrorKind = "unavailable" | "rate-limited" | "network";

/**
 * The status decision for the content request, as a pure function: 404 and 410
 * mean the share is gone, 429 is the address's own rate limit, and every other
 * refused status is a network failure. A measured 429 must not speak of a bad
 * connection.
 */
export function contentErrorKind(status: number): ContentErrorKind {
  if (status === 404 || status === 410) return "unavailable";
  if (status === 429) return "rate-limited";
  return "network";
}

/** Every error state the encrypted page's body can stand in, by its words. */
export type EncryptedPageErrorKind = EncryptedShareErrorReason | ContentErrorKind;

const PAGE_ERROR_WORDS: Record<EncryptedPageErrorKind, string> = {
  changed: REASON_WORDS.changed,
  "too-large": REASON_WORDS["too-large"],
  unavailable: "This share is no longer available.",
  "rate-limited": "This address opened pages on this site too many times in a minute. Wait a minute, then try again.",
  network: "Could not load the page. Check your connection and try again.",
};

const ONCE_SPENT_SENTENCE = " This link was set to open once, and that open is now used. Ask for a new link.";

/**
 * The words for the page's error state. On a page that deletes itself on its
 * first read, a `changed` answer usually means the one open is already spent —
 * often by the wrong key of an earlier visit — so the sentence says so and asks
 * for a new link. Every other kind keeps its own sentence.
 */
export function encryptedErrorWords(kind: EncryptedPageErrorKind, selfDeleting: boolean): string {
  if (kind === "changed" && selfDeleting) return PAGE_ERROR_WORDS.changed + ONCE_SPENT_SENTENCE;
  return PAGE_ERROR_WORDS[kind];
}

/** The open step's own error: a stable reason, never key bytes in the message. */
export class EncryptedShareError extends Error {
  readonly reason: EncryptedShareErrorReason;

  constructor(reason: EncryptedShareErrorReason) {
    super(REASON_WORDS[reason]);
    this.name = "EncryptedShareError";
    this.reason = reason;
  }
}

export interface ShareContentBody {
  content: string;
  encoding: string;
}

export interface OpenedEncryptedItem {
  meta: ItemMeta;
  plaintext: Uint8Array;
}

/**
 * The open step: strict-decode the container and decrypt it with the key from
 * the link, capped at the product's 50 MiB. Every failure of the shape, the key
 * or the bytes is one reason (`changed`); only over the cap is `too-large`.
 * The data key is wiped when this returns or throws — the caller never keeps it
 * (a reload reads the fragment again).
 */
export async function openEncryptedShare(
  body: ShareContentBody,
  dataKey: Uint8Array,
): Promise<OpenedEncryptedItem> {
  try {
    if (body.encoding !== "base64") throw new EncryptedShareError("changed");
    const container = decodeStrictBase64(body.content);
    if (container === null) throw new EncryptedShareError("changed");
    try {
      return await decryptItem(container, dataKey, { maxPlainSize: DEFAULT_MAX_PLAIN });
    } catch (err) {
      if (err instanceof CryptoError && err.code === "TOO_LARGE") throw new EncryptedShareError("too-large");
      throw new EncryptedShareError("changed");
    }
  } finally {
    wipe(dataKey);
  }
}

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/**
 * Standard base64, strict: alphabet, length a multiple of four, at most two
 * padding characters and only at the end. Returns null on anything else — the
 * caller shows one sentence for a shape it cannot open.
 */
export function decodeStrictBase64(text: string): Uint8Array | null {
  if (text.length === 0 || text.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(text)) return null;
  const padding = text.endsWith("==") ? 2 : text.endsWith("=") ? 1 : 0;
  const out = new Uint8Array((text.length / 4) * 3 - padding);
  let buffer = 0;
  let bits = 0;
  let written = 0;
  for (const symbol of text) {
    if (symbol === "=") break;
    const value = BASE64_ALPHABET.indexOf(symbol);
    if (value < 0) return null;
    buffer = (buffer << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[written++] = (buffer >> bits) & 0xff;
    }
  }
  return written === out.length ? out : null;
}
