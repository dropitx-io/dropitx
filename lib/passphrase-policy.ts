/**
 * Passphrase policy for the account key, at the product level (spec:
 * docs/e2ee-dxe1.md keeps the module floor at 8 code points; this policy asks
 * for 15 — the account passphrase has no second factor, and OWASP's
 * Authentication Cheat Sheet treats passwords under 15 characters as weak
 * without MFA). Checks, in order: no lone surrogate, on the bundled common
 * list, then NFC length 15..128 code points. No strength score — a
 * verdict and a one-line hint, that is all.
 *
 * The common list ships as 9,728 SHA-256 digests (lib/passphrase-blocklist.generated.ts,
 * built by scripts/build-passphrase-blocklist.mjs: every entry of the pinned
 * SecLists source whose NFC-lowercased form has at least 15 code points, one
 * digest per distinct entry). It is loaded lazily on the first common check, so
 * the main bundle never carries it. No network call at use time.
 *
 * This module is imported dynamically (by the account-key dialogs and by the
 * account-key session) precisely so that the generated data stays out of the
 * main bundle.
 */

import { normalizePassphrase } from "./crypto/account.ts";
import { wipe } from "./crypto/bytes.ts";

export const PASSPHRASE_MIN_CODE_POINTS = 15;
export const PASSPHRASE_MAX_CODE_POINTS = 128;

/** One line, always the same, shown whenever a passphrase is refused. */
export const PASSPHRASE_HINT = "Try 4 or 5 unrelated words.";

/**
 * The one sentence for a passphrase that could not be checked (the common list
 * failed to load). The passphrase is still refused — fail closed — and this is
 * what every caller shows: in the browser the failed import is not retried for
 * the life of the document, so a reload heals it.
 */
export const PASSPHRASE_UNCHECKED_HINT =
  "We could not check the passphrase. Check your connection and reload the page.";

export type PassphrasePolicyReason = "too_short" | "too_long" | "lone_surrogate" | "common" | "unchecked";

export interface PassphraseAssessment {
  ok: boolean;
  reason?: PassphrasePolicyReason;
  hint: string;
}

const DIGEST_LEN = 16;

let digestIndex: string[] | null = null;
let digestIndexLoading: Promise<string[]> | null = null;

/** The sorted digest hexes of the common list, loaded once; a failed load is not cached. */
function loadCommonDigests(): Promise<string[]> {
  if (digestIndex) return Promise.resolve(digestIndex);
  let loading = digestIndexLoading;
  if (loading === null) {
    loading = import("./passphrase-blocklist.generated.ts").then((mod) => {
      const binary = atob(mod.COMMON_PASSPHRASE_DIGESTS_B64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      const hexes: string[] = [];
      for (let offset = 0; offset < bytes.length; offset += DIGEST_LEN) {
        let hex = "";
        for (let i = 0; i < DIGEST_LEN; i++) hex += bytes[offset + i].toString(16).padStart(2, "0");
        hexes.push(hex);
      }
      digestIndex = hexes; // the generator sorted the digests before encoding
      return hexes;
    });
    digestIndexLoading = loading;
  }
  // A rejected load clears itself, so the next check loads again; checks that
  // arrived while the load was in flight still share this same promise, and the
  // failure still refuses the passphrase (fail closed).
  return loading.catch((error) => {
    if (digestIndexLoading === loading) digestIndexLoading = null;
    throw error;
  });
}

/** SHA-256 over the NFC-normalized lowercased text; the first 16 digest bytes as hex. */
async function digestOf(normalizedLowercased: string): Promise<string> {
  const bytes = new TextEncoder().encode(normalizedLowercased);
  let full: Uint8Array | null = null;
  try {
    full = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", bytes));
    let hex = "";
    for (let i = 0; i < DIGEST_LEN; i++) hex += full[i].toString(16).padStart(2, "0");
    return hex;
  } finally {
    // The passphrase's UTF-8 bytes and the full digest are wiped, not left to
    // the collector; only the 16-byte hex prefix leaves the call.
    wipe(bytes);
    if (full !== null) wipe(full);
  }
}

function binarySearch(sorted: string[], value: string): boolean {
  let low = 0;
  let high = sorted.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const candidate = sorted[mid];
    if (candidate === value) return true;
    if (candidate < value) low = mid + 1;
    else high = mid - 1;
  }
  return false;
}

/**
 * True when the candidate is on the bundled common-password list. The candidate
 * is hashed the same way the list was built: NFC, lowercased, SHA-256, first 16
 * bytes, binary search over the sorted digests.
 */
export async function isCommonPassphrase(normalized: string): Promise<boolean> {
  const [digest, sorted] = await Promise.all([
    digestOf(normalized.normalize("NFC").toLowerCase()),
    loadCommonDigests(),
  ]);
  return binarySearch(sorted, digest);
}

/**
 * The product verdict for a passphrase as the user typed it. Checks in order:
 * lone surrogate, common list, then length. Lengths are counted as a reader
 * counts them: code points after NFC (a surrogate pair is one code point, a
 * combining sequence composes before counting). A lone surrogate is refused
 * outright — UTF-8 would replace it with U+FFFD, so two different passphrases
 * would open one account. The common check runs before the length check, so an
 * entry of the common list is refused as common whatever its length.
 */
export async function assessPassphrase(input: string): Promise<PassphraseAssessment> {
  const normalized = normalizePassphrase(input);
  for (const symbol of normalized) {
    const code = symbol.codePointAt(0) ?? 0;
    if (code >= 0xd800 && code <= 0xdfff) {
      return { ok: false, reason: "lone_surrogate", hint: PASSPHRASE_HINT };
    }
  }
  let common: boolean;
  try {
    common = await isCommonPassphrase(normalized);
  } catch {
    // The common list failed to load: refuse the passphrase (fail closed) and
    // say why, instead of an unhandled rejection with no words.
    return { ok: false, reason: "unchecked", hint: PASSPHRASE_UNCHECKED_HINT };
  }
  if (common) return { ok: false, reason: "common", hint: PASSPHRASE_HINT };
  const length = [...normalized].length;
  if (length < PASSPHRASE_MIN_CODE_POINTS) return { ok: false, reason: "too_short", hint: PASSPHRASE_HINT };
  if (length > PASSPHRASE_MAX_CODE_POINTS) return { ok: false, reason: "too_long", hint: PASSPHRASE_HINT };
  return { ok: true, hint: PASSPHRASE_HINT };
}
