/**
 * The dashboard's Copy link for a DXE1-encrypted item (PR 5, B3).
 *
 * The step that needs React state — mounting the unlock dialog when the row's
 * account key is locked — stays in the components under `components/links/`;
 * this module is the flow after that decision, with its side effects (HTTP,
 * clipboard, toast) injected, so the tests run under node --test with fakes.
 *
 * A separate module, not part of `lib/encrypted-share.ts`: the share page
 * imports that file, and the share page must import neither the account-key
 * session nor anything that reaches it.
 *
 * One content read counts a view and consumes a burn or one-time share for the
 * owner too (`app/public/shares.py`, `_consume_share`), so a self-deleting item
 * is refused here with no request at all, and a normal item's copy costs one
 * view — a known limitation until the API has an owner read without side
 * effects.
 */
import { AccountKeyError, type AccountKeyGuard } from "./account-key-session.ts";
import { b64urlDecode, wipe, withKeyFragment } from "./crypto/index.ts";
import { decodeStrictBase64 } from "./encrypted-share.ts";

export interface CopyEncryptedLinkDeps {
  authFetch: (path: string, init?: RequestInit) => Promise<Response>;
  clipboard: { writeText(text: string): Promise<void> };
  toast: { success(text: string): unknown; error(text: string): unknown };
  shareUrl: (slug: string) => string;
  /** Throws when the tab does not hold the account key; the flow then sends nothing. */
  session: {
    requireUnlocked(): void;
    unwrapItemDataKey(container: Uint8Array, dekWrapped: Uint8Array): Promise<Uint8Array>;
    /** Reads the account the copy started under, once, before the first await. */
    captureAccountKeyGuard(): AccountKeyGuard;
    /** Throws when the signed-in account moved since the guard was captured. */
    assertAccountKeyGuard(guard: AccountKeyGuard): void;
  };
}

export interface EncryptedCopyItem {
  burn_after_reading: boolean;
  one_time_download: boolean;
}

export type EncryptedCopyOutcome =
  | { kind: "copied"; url: string }
  | { kind: "self-deleting" }
  | { kind: "locked" }
  | { kind: "unrecoverable" }
  | { kind: "unavailable" }
  | { kind: "clipboard-refused" }
  | { kind: "network" };

const TOAST_SUCCESS = "Link copied with its key. Anyone who has it can read the page.";
const TOAST_SELF_DELETING =
  "This link deletes itself when opened, so its key cannot be fetched again. Use the link you copied when you published.";
const TOAST_LOCKED = "The key locked. Unlock it and try again.";
const TOAST_UNRECOVERABLE = "This item's key could not be recovered.";
const TOAST_UNAVAILABLE = "This link is no longer available.";
const TOAST_CLIPBOARD_REFUSED = "Your browser blocked the copy. Allow clipboard access for this site, then try again.";
const TOAST_NETWORK = "Could not copy the link. Check your connection and try again.";

/** The exact wire byte length of an item wrap: iv(12) + key(32) + tag(16). */
const ITEM_WRAP_BYTES = 60;

/**
 * The locked check comes before the self-deleting refusal (B3's order): a locked
 * tab stops at once, and after the unlock the next click meets the refusal.
 * Nothing is copied unless everything above succeeded.
 */
export async function copyEncryptedShareLink(
  deps: CopyEncryptedLinkDeps,
  slug: string,
  item: EncryptedCopyItem,
): Promise<EncryptedCopyOutcome> {
  const guard = deps.session.captureAccountKeyGuard();
  try {
    deps.session.assertAccountKeyGuard(guard);
    deps.session.requireUnlocked();
  } catch (error) {
    return finished(deps, mapFlowError(error));
  }
  if (item.burn_after_reading || item.one_time_download) {
    return finished(deps, { kind: "self-deleting" });
  }

  const path = `/api/shares/${encodeURIComponent(slug)}`;
  let metaRes: Response;
  try {
    metaRes = await deps.authFetch(path);
  } catch {
    return finished(deps, { kind: "network" });
  }
  if (metaRes.status === 404 || metaRes.status === 410) return finished(deps, { kind: "unavailable" });
  if (!metaRes.ok) return finished(deps, { kind: "network" });
  const metaBody = (await metaRes.json().catch(() => null)) as { dek_wrapped_owner?: unknown } | null;
  const dekWrapped = typeof metaBody?.dek_wrapped_owner === "string" ? tryB64urlDecode(metaBody.dek_wrapped_owner) : null;
  if (dekWrapped === null) return finished(deps, { kind: "unrecoverable" });
  // The state can move while the meta was on the wire — a lock, a page hide, a
  // second user — so the lock and the copy's own account guard are checked
  // again before anything more is fetched: a content read counts a view and
  // consumes self-deleting shares.
  try {
    deps.session.assertAccountKeyGuard(guard);
    deps.session.requireUnlocked();
  } catch (error) {
    return finished(deps, mapFlowError(error));
  }
  // A wrap of any other length is not this product's wrap: refusing it here
  // keeps the wrong-shape answer from costing a content read.
  if (dekWrapped.length !== ITEM_WRAP_BYTES) return finished(deps, { kind: "unrecoverable" });

  let contentRes: Response;
  try {
    contentRes = await deps.authFetch(`${path}/content`);
  } catch {
    return finished(deps, { kind: "network" });
  }
  if (contentRes.status === 404 || contentRes.status === 410) return finished(deps, { kind: "unavailable" });
  if (!contentRes.ok) return finished(deps, { kind: "network" });
  const contentBody = (await contentRes.json().catch(() => null)) as
    | { content?: unknown; encoding?: unknown }
    | null;
  if (contentBody === null || contentBody.encoding !== "base64" || typeof contentBody.content !== "string") {
    return finished(deps, { kind: "unrecoverable" });
  }
  const container = decodeStrictBase64(contentBody.content);
  if (container === null) return finished(deps, { kind: "unrecoverable" });

  let dataKey: Uint8Array | null = null;
  try {
    dataKey = await deps.session.unwrapItemDataKey(container, dekWrapped);
    // The switch can land between the helper's own last check and this line, so
    // the guard is asserted before the link string exists: a key the tab may no
    // longer hold never reaches the text that would leave the page.
    deps.session.assertAccountKeyGuard(guard);
    const url = withKeyFragment(deps.shareUrl(slug), dataKey);
    // The copy's last check, with no await between it and the write: an account
    // that moved inside the final await is caught here, so the clipboard never
    // carries another account's key. A hit lands in the catch below — the data
    // key is wiped in the finally, and the outcome and the toast are the
    // second user's.
    deps.session.assertAccountKeyGuard(guard);
    try {
      await deps.clipboard.writeText(url);
    } catch {
      // The browser refused the clipboard: a connection sentence would be false.
      return finished(deps, { kind: "clipboard-refused" });
    }
    deps.toast.success(TOAST_SUCCESS);
    return { kind: "copied", url };
  } catch (error) {
    return finished(deps, mapFlowError(error));
  } finally {
    // The copied link holds the key now; the bytes in memory must not outlive the click.
    if (dataKey !== null) wipe(dataKey);
  }
}

function mapFlowError(error: unknown): EncryptedCopyOutcome {
  if (error instanceof AccountKeyError && error.code === "INVALID_STATE") return { kind: "locked" };
  return { kind: "unrecoverable" };
}

/** Every outcome but `copied` speaks through one error toast; nothing was copied. */
function finished(deps: CopyEncryptedLinkDeps, outcome: EncryptedCopyOutcome): EncryptedCopyOutcome {
  switch (outcome.kind) {
    case "self-deleting":
      deps.toast.error(TOAST_SELF_DELETING);
      break;
    case "locked":
      deps.toast.error(TOAST_LOCKED);
      break;
    case "unrecoverable":
      deps.toast.error(TOAST_UNRECOVERABLE);
      break;
    case "unavailable":
      deps.toast.error(TOAST_UNAVAILABLE);
      break;
    case "clipboard-refused":
      deps.toast.error(TOAST_CLIPBOARD_REFUSED);
      break;
    case "network":
      deps.toast.error(TOAST_NETWORK);
      break;
    default:
      break;
  }
  return outcome;
}

function tryB64urlDecode(text: string): Uint8Array | null {
  try {
    return b64urlDecode(text);
  } catch {
    return null;
  }
}
