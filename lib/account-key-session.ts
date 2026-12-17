/**
 * The account key session (DXE1, docs/e2ee-dxe1.md): module-level state that keeps
 * the account's key material in tab memory only — never a storage API, never a
 * URL, never a log. The server sees only what PUT /api/account/key accepts: two
 * wrapped copies of the master key and public KDF parameters.
 *
 * Loading rule (so the tests run under Node): this module imports nothing from
 * `lib/api-client.ts`, `lib/firebase/*` or any `@/` alias file. The provider hands
 * it its HTTP function once (`configureAccountKeySession({ fetch: authFetch })`),
 * and timers are injectable for the auto-lock tests. Imports are relative with
 * the `.ts` extension, as in `lib/crypto/`.
 *
 * Status: "unknown" before the first refresh, "none" when the account has no key,
 * "locked" when a record exists but this tab holds no keys, "unlocked" when the
 * master key is in memory. While unlocked, memory holds: salt, masterKey,
 * itemWrapKey (derived once), the record's wraps, kdf.iterations, recordUpdatedAt
 * and passphraseDigest (the first 16 bytes of SHA-256 over the NFC passphrase —
 * the next PR refuses a page password equal to the account passphrase). No
 * passphrase string is ever kept.
 *
 * Lock generation: `lock()` wipes the key arrays in place, so a flow that holds a
 * reference and then awaits would keep going over zeroed bytes. Every flow that
 * starts unlocked captures the generation and checks it after each await, before
 * it reads key material and before it sends a PUT; a mismatch throws
 * INVALID_STATE and sends nothing.
 *
 * Record pinning: a flow's PUT carries exactly the record the flow read at its
 * start. Each flow captures the record (salt, both wraps, iterations, updated_at)
 * before its first await and passes that object down; `replaceWith` compares it
 * with the live record right before sending. A `refresh()` that adopts another
 * record mid-flow stops the flow with INVALID_STATE before anything is sent.
 *
 * Page-hidden generation: `notifyAccountKeyPageHidden()` raises a generation even
 * while the tab is locked, so a flow that starts from locked or none stops when
 * the page hides mid-flight (before its PUT it rejects INVALID_STATE; when its
 * PUT already landed it adopts the record and stays locked).
 */

import {
  CryptoError,
  PBKDF2_ITERATIONS,
  b64urlDecode,
  b64urlEncode,
  createAccount,
  decryptItem,
  deriveItemWrapKey,
  encryptItem,
  equalBytes,
  newRecoveryWrap,
  normalizePassphrase,
  recoverAccount,
  rewrapAccountPassphrase,
  unlockAccount,
  unwrapItemKey,
  wipe,
  wrapItemKey,
} from "./crypto/index.ts";
import type { ItemMeta } from "./crypto/item.ts";
import type { Rng } from "./crypto/bytes.ts";
import { assessPassphrase } from "./passphrase-policy.ts";
import type { PassphraseAssessment } from "./passphrase-policy.ts";

export type AccountKeyStatus = "unknown" | "none" | "locked" | "unlocked";

export interface AccountKeySnapshot {
  status: AccountKeyStatus;
}

/** The wire shape of GET/PUT /api/account/key (base64url strings). */
export interface AccountKeyRecordDto {
  v: number;
  kdf: { id: string; iterations: number };
  salt: string;
  mk_wrapped_pass: string;
  mk_wrapped_recovery: string;
  updated_at: string;
}

const KDF_ID = "PBKDF2-SHA256";
const AUTO_LOCK_MS = 15 * 60 * 1000;

export type AccountKeyErrorCode =
  | "POLICY"
  | "CONFLICT"
  | "EXISTS"
  | "INVALID_STATE"
  | "SERVER_REJECTED"
  | "RATE_LIMITED"
  | "NETWORK";

/** The session's own error: a stable code, never key material in the message. */
export class AccountKeyError extends Error {
  readonly code: AccountKeyErrorCode;
  readonly status?: number;
  readonly serverCode?: string;
  readonly policy?: PassphraseAssessment;
  /** True when the write may have landed although the answer refused: the words must not claim nothing was changed. */
  readonly mayHaveLanded?: boolean;
  /** True when the signed-in account changed mid-flow: the words speak of the other account, not of a lock. */
  readonly userChanged?: boolean;

  constructor(
    code: AccountKeyErrorCode,
    options?: {
      status?: number;
      serverCode?: string;
      policy?: PassphraseAssessment;
      message?: string;
      mayHaveLanded?: boolean;
      userChanged?: boolean;
    },
  ) {
    super(options?.message ?? ACCOUNT_KEY_ERROR_MESSAGES[code]);
    this.name = "AccountKeyError";
    this.code = code;
    this.status = options?.status;
    this.serverCode = options?.serverCode;
    this.policy = options?.policy;
    this.mayHaveLanded = options?.mayHaveLanded;
    this.userChanged = options?.userChanged;
  }
}

const ACCOUNT_KEY_ERROR_MESSAGES: Record<AccountKeyErrorCode, string> = {
  POLICY: "The passphrase does not meet the policy.",
  CONFLICT: "The account key changed on another device.",
  EXISTS: "An account key already exists for this account.",
  INVALID_STATE: "The key locked during the operation.",
  SERVER_REJECTED: "The server refused the record.",
  RATE_LIMITED: "Too many attempts.",
  NETWORK: "Could not reach the server.",
};

type FetchFn = (path: string, init?: RequestInit) => Promise<Response>;
type ScheduleFn = (fn: () => void, ms: number) => unknown;
type CancelFn = (handle: unknown) => void;

export interface AccountKeySessionConfig {
  fetch: FetchFn;
  scheduleTimeout?: ScheduleFn;
  cancelTimeout?: CancelFn;
  /**
   * Reads the signed-in account's uid now, straight from the auth SDK — not only
   * through the user-change callback, which a fast account switch can outrun.
   * When no reader is configured, the uid comparison in a flow's checks is skipped.
   */
  currentUserUid?: () => string | null;
}

const defaultSchedule: ScheduleFn = (fn, ms) => setTimeout(fn, ms);
const defaultCancel: CancelFn = (handle) => clearTimeout(handle as number);

// --- module-level state ---

let fetchFn: FetchFn | null = null;
let scheduleFn: ScheduleFn = defaultSchedule;
let cancelFn: CancelFn = defaultCancel;
let uidReader: (() => string | null) | null = null;

// The single source of truth for the status is `snapshot.status`.
// The generation rises by one on every real lock; flows compare against it.
let lockGeneration = 0;

// The page-hidden generation rises on every pagehide, locked or not: a flow that
// started from locked or none captures it and stops when the page hid mid-flight.
let pageGeneration = 0;

// The user generation rises only when the signed-in account changes to a
// different uid — never on a sign-out, which keeps the record for the same
// user's return. A flow that captured it stops once the account moved, even
// when the callback's reset has already cleared everything it could see.
let userGeneration = 0;

// The last non-null uid ever told, never reset by a sign-out. A sign-out keeps
// the record fields (the same user signing back in refreshes into them, as PR 42
// decided), but the account that follows a sign-out may be a different person;
// this is what the user-change reset is measured against.
let lastKnownAccountUid: string | null = null;

// The stored record's public fields, kept while the record exists (locked or unlocked).
let recordSalt: Uint8Array | null = null;
let recordMkWrappedPass: Uint8Array | null = null;
let recordMkWrappedRecovery: Uint8Array | null = null;
let recordIterations: number | null = null;
let recordUpdatedAt: string | null = null;
// The uid the reader answered when the held record was adopted — the owner of
// the record and keys in tab memory. Null when no record is held, and when a
// record was adopted while the reader answered nothing (its owner then
// unknown). Cleared with the record.
let recordUid: string | null = null;

// Key material, present only while unlocked. Zeroed by lock().
let masterKey: Uint8Array | null = null;
let itemWrapKey: Uint8Array | null = null;
let passphraseDigest: Uint8Array | null = null;

let autoLockHandle: unknown = null;

const listeners = new Set<() => void>();
let snapshot: AccountKeySnapshot = { status: "unknown" };

function setStatus(next: AccountKeyStatus): void {
  if (snapshot.status === next) return;
  snapshot = { status: next };
  for (const listener of listeners) listener();
}

/** Subscribe for useSyncExternalStore; the snapshot identity changes only when the status does. */
export function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getAccountKeySnapshot(): AccountKeySnapshot {
  return snapshot;
}

/** The status without a subscription (tests, non-reactive callers). */
export function getAccountKeyStatus(): AccountKeyStatus {
  return snapshot.status;
}

/** Hand the session its HTTP function (and optional timers) once, from the provider. */
export function configureAccountKeySession(config: AccountKeySessionConfig): void {
  fetchFn = config.fetch;
  scheduleFn = config.scheduleTimeout ?? defaultSchedule;
  cancelFn = config.cancelTimeout ?? defaultCancel;
  uidReader = config.currentUserUid ?? null;
}

async function doFetch(path: string, init?: RequestInit): Promise<Response> {
  if (!fetchFn) throw new AccountKeyError("INVALID_STATE", { message: "The session has no fetch function; configure it first." });
  try {
    return await fetchFn(path, init);
  } catch (error) {
    if (error instanceof CryptoError) throw error;
    throw new AccountKeyError("NETWORK");
  }
}

/**
 * Maps an HTTP answer that is not ok. 409 is the compare-and-swap conflict and 429
 * the rate limit; every other status — 400, 401, 403, 404, 5xx — is the server
 * refusing this record, and carries its status. NETWORK is only for a transport
 * failure, never for an answered request.
 */
async function errorFromResponse(res: Response): Promise<AccountKeyError> {
  if (res.status === 409) return new AccountKeyError("CONFLICT", { status: res.status });
  if (res.status === 429) return new AccountKeyError("RATE_LIMITED", { status: res.status });
  const body = (await res.json().catch(() => null)) as { detail?: { code?: unknown } } | null;
  const serverCode = typeof body?.detail?.code === "string" ? body.detail.code : undefined;
  return new AccountKeyError("SERVER_REJECTED", { status: res.status, serverCode });
}

/** The exact wire byte lengths the format defines: salt 16, wrap iv(12)+key(32)+tag(16). */
const RECORD_SALT_BYTES = 16;
const RECORD_WRAP_BYTES = 60;

/** True when the value decodes as canonical base64url to exactly `length` bytes. */
function isB64urlOfLength(value: unknown, length: number): value is string {
  if (typeof value !== "string") return false;
  try {
    return b64urlDecode(value).length === length;
  } catch {
    return false;
  }
}

/**
 * The record a 200 answer carries, before it may be adopted. A body that lacks any
 * of the six public fields, whose kdf is not the one this client derives, whose
 * iterations is not an integer, or whose salt and wraps are not the exact byte
 * lengths the format defines, is refused as SERVER_REJECTED — never adopted.
 */
async function recordFromResponse(res: Response): Promise<AccountKeyRecordDto> {
  const body = (await res.json().catch(() => null)) as AccountKeyRecordDto | null;
  if (
    !body ||
    body.v !== 1 ||
    body.kdf?.id !== KDF_ID ||
    !Number.isInteger(body.kdf?.iterations) ||
    !isB64urlOfLength(body.salt, RECORD_SALT_BYTES) ||
    !isB64urlOfLength(body.mk_wrapped_pass, RECORD_WRAP_BYTES) ||
    !isB64urlOfLength(body.mk_wrapped_recovery, RECORD_WRAP_BYTES) ||
    typeof body.updated_at !== "string"
  ) {
    throw new AccountKeyError("SERVER_REJECTED", { status: res.status });
  }
  return body;
}

function adoptRecord(record: AccountKeyRecordDto): void {
  recordSalt = b64urlDecode(record.salt);
  recordMkWrappedPass = b64urlDecode(record.mk_wrapped_pass);
  recordMkWrappedRecovery = b64urlDecode(record.mk_wrapped_recovery);
  recordIterations = record.kdf.iterations;
  recordUpdatedAt = record.updated_at;
  recordUid = uidReader !== null ? uidReader() : null;
}

/**
 * The digest a page password is compared against: the first 16 bytes of SHA-256
 * over the NFC passphrase. The UTF-8 bytes and the full digest are wiped before
 * the 16-byte prefix is returned; only the prefix outlives the call.
 */
async function passphraseDigestOf(passphrase: string): Promise<Uint8Array> {
  const bytes = new TextEncoder().encode(normalizePassphrase(passphrase));
  let full: Uint8Array | null = null;
  try {
    full = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", bytes));
    return full.slice(0, 16);
  } finally {
    wipe(bytes);
    if (full !== null) wipe(full);
  }
}

function assertUnlocked(): { masterKey: Uint8Array; itemWrapKey: Uint8Array } {
  if (snapshot.status !== "unlocked" || !masterKey || !itemWrapKey) {
    throw new AccountKeyError("INVALID_STATE");
  }
  return { masterKey, itemWrapKey };
}

/**
 * The record a flow captured at its start: its PUT carries exactly these fields,
 * whatever a concurrent refresh adopts meanwhile. The arrays are the live record
 * arrays at capture time — adoptRecord replaces them wholesale and never wipes
 * them, so the captured bytes stay intact for the flow.
 */
interface CapturedRecord {
  salt: Uint8Array;
  mkWrappedPass: Uint8Array;
  mkWrappedRecovery: Uint8Array;
  iterations: number | null;
  updatedAt: string;
}

/** Reads the record fields once, at the start of a flow that will use them. */
function captureRecord(): CapturedRecord {
  if (!recordSalt || !recordUpdatedAt || !recordMkWrappedPass || !recordMkWrappedRecovery) {
    throw new AccountKeyError("INVALID_STATE");
  }
  return {
    salt: recordSalt,
    mkWrappedPass: recordMkWrappedPass,
    mkWrappedRecovery: recordMkWrappedRecovery,
    iterations: recordIterations,
    updatedAt: recordUpdatedAt,
  };
}

/** True when the tab's record fields are still exactly the record the flow captured. */
function recordStillCaptured(captured: CapturedRecord): boolean {
  return (
    recordSalt !== null &&
    recordUpdatedAt !== null &&
    recordMkWrappedPass !== null &&
    recordMkWrappedRecovery !== null &&
    equalBytes(recordSalt, captured.salt) &&
    equalBytes(recordMkWrappedPass, captured.mkWrappedPass) &&
    equalBytes(recordMkWrappedRecovery, captured.mkWrappedRecovery) &&
    recordIterations === captured.iterations &&
    recordUpdatedAt === captured.updatedAt
  );
}

// --- lock generation: a lock during a flow must stop it, not corrupt it ---

function captureGeneration(): number {
  return lockGeneration;
}

/** True when a lock happened after this generation was captured. */
function lockedDuring(generation: number): boolean {
  return generation !== lockGeneration;
}

function capturePageGeneration(): number {
  return pageGeneration;
}

/** True when the page hid after this generation was captured. */
function pageMovedDuring(page: number): boolean {
  return page !== pageGeneration;
}

function captureUserGeneration(): number {
  return userGeneration;
}

/** True when the signed-in account changed after this generation was captured. */
function userMovedDuring(user: number): boolean {
  return user !== userGeneration;
}

/**
 * True when the flow's account moved: the user-change callback rose, or the uid
 * reader — read straight from the auth SDK — now answers another account. The
 * SDK switches `auth.currentUser` before it calls the app's listener (the two
 * sit one IndexedDB write apart), so a flow that finishes inside that window
 * must catch the move here and not only in the callback. The reader's part
 * applies only to a flow that started signed in: a flow that started with no
 * uid is not stopped by an account signing in during it.
 */
function accountMovedDuring(user: number, startedUid: string | null): boolean {
  return (
    userMovedDuring(user) ||
    (startedUid !== null && uidReader !== null && uidReader() !== startedUid)
  );
}

// --- auto-lock ---

function clearAutoLock(): void {
  if (autoLockHandle !== null) {
    cancelFn(autoLockHandle);
    autoLockHandle = null;
  }
}

function armAutoLock(): void {
  clearAutoLock();
  autoLockHandle = scheduleFn(() => {
    autoLockHandle = null;
    lock();
  }, AUTO_LOCK_MS);
}

/** Called by the provider on keydown/pointerdown/touch while the keys are held: re-arms the idle timer. */
export function notifyAccountKeyActivity(): void {
  if (snapshot.status === "unlocked") armAutoLock();
}

/**
 * Called by the provider on pagehide (also into the back-forward cache): lock at
 * once, and raise the page-hidden generation even while locked — a flow that
 * started from locked or none must stop when the page hides mid-flight.
 */
export function notifyAccountKeyPageHidden(): void {
  pageGeneration += 1;
  if (snapshot.status === "unlocked") lock();
}

/**
 * Called when the signed-in user changes, and stops every flow at once:
 *
 * With no user — a sign-out in this or another tab, a revoked session — the
 * page-hidden generation rises *before* lock(), so a flow that started from
 * locked stops mid-flight exactly as on a page hide: unlock, setup and recover
 * answer INVALID_STATE with the status as it was and no keys; a flow whose PUT
 * already landed resolves with the tab locked and the record adopted. The
 * record fields stay, so a later sign-in refreshes into them — true for the
 * same user only.
 *
 * A user is remembered by uid, and the last non-null uid is remembered across
 * sign-outs. A uid that differs from that remembered one — a second user signs
 * in with no page load, or after a sign-out — drops everything of the first:
 * the generation rises, the key locks, the record fields are cleared, the
 * status goes to "unknown", and one refresh re-reads the record for the new
 * user. The first user's keys and record must never serve the second. The same
 * uid again changes nothing and sends nothing; a sign-out alone behaves as it
 * always did, so the same user signing back in still finds the record. The
 * first call of a tab only remembers the uid.
 */
export function notifyAccountKeyUserChanged(user: { uid?: string } | null | undefined): void {
  const uid = typeof user?.uid === "string" ? user.uid : null;
  if (user && uid === null) return; // a user without a usable uid changes nothing, as before
  if (uid !== null) {
    if (lastKnownAccountUid !== null && lastKnownAccountUid !== uid) {
      // A second, different user — with or without a sign-out in between: drop
      // everything of the first, then re-read the record for this one.
      pageGeneration += 1;
      userGeneration += 1;
      lock();
      clearRecord();
      setStatus("unknown");
      void refresh().catch(() => {
        // The status stays "unknown"; the next user change refreshes again.
      });
      lastKnownAccountUid = uid;
      return;
    }
    lastKnownAccountUid = uid;
    return;
  }
  // No user. The generation rises before lock() so a flow started from locked
  // notices even though lock() below does nothing while the tab is locked. The
  // record fields stay, so the same user signing back in refreshes into them.
  pageGeneration += 1;
  lock();
}

/** Installed once by the provider; arms the idle timer if the session is already unlocked. */
export function installAutoLock(): void {
  if (snapshot.status === "unlocked") armAutoLock();
}

// --- flows ---

/**
 * One GET. 404 sets "none"; a record sets "locked" — unless this tab is unlocked
 * (it wrote, or unlocked, that record and still holds the keys), in which case the
 * tab stays unlocked and adopts the fresh public fields. An unlocked tab holds keys
 * for exactly one record: a refresh that finds a different record's wraps, or no
 * record at all, locks the tab — the keys in memory would otherwise open a record
 * that no longer exists, and a later write would graft them onto another device's
 * record. A refresh that meets the same record again keeps the tab unlocked.
 * The answer is applied only while the tab still holds the record it had when the
 * GET was sent: a slow answer that arrives after a newer record landed (a write
 * finished, another refresh adopted) is dropped, so it never overwrites it.
 */
export async function refresh(): Promise<void> {
  const updatedAtBeforeGet = recordUpdatedAt;
  // The account, read once at the GET's send: an answer whose account moved by
  // the time it would be applied is dropped, as a stale record's is — the tab
  // changed hands while this GET was in flight, and what it answers is not
  // this tab's to hold. A refresh that started signed out is not tripped by an
  // account signing in during it: `accountMovedDuring` already says so, and a
  // first sign-in raises no generation, so a page load's first refresh still
  // applies.
  const user = captureUserGeneration();
  const startedUid = uidReader !== null ? uidReader() : null;
  const res = await doFetch("/api/account/key", { method: "GET" });
  if (recordUpdatedAt !== updatedAtBeforeGet || accountMovedDuring(user, startedUid)) return;
  if (res.status === 404) {
    if (snapshot.status === "unlocked") {
      // No record exists: the keys in memory open nothing, so the tab locks
      // and the session forgets the record entirely.
      lock();
      clearRecord();
      setStatus("none");
    } else {
      clearRecord();
      setStatus("none");
    }
    return;
  }
  if (!res.ok) throw await errorFromResponse(res);
  const record = await recordFromResponse(res);
  if (recordUpdatedAt !== updatedAtBeforeGet || accountMovedDuring(user, startedUid)) return;
  if (snapshot.status === "unlocked" && !holdsSameRecord(record)) {
    // Another device's record: adopting it while staying unlocked would let the
    // next write graft this tab's keys onto a key the tab cannot open. Adopt the
    // fresh public fields, then lock.
    adoptRecord(record);
    lock();
    return;
  }
  adoptRecord(record);
  if (snapshot.status !== "unlocked") setStatus("locked");
}

/** True when the record fields the tab holds are exactly this wire record. */
function holdsSameRecord(record: AccountKeyRecordDto): boolean {
  return (
    recordSalt !== null &&
    recordUpdatedAt !== null &&
    b64urlEncode(recordSalt) === record.salt &&
    b64urlEncode(recordMkWrappedPass as Uint8Array) === record.mk_wrapped_pass &&
    b64urlEncode(recordMkWrappedRecovery as Uint8Array) === record.mk_wrapped_recovery &&
    recordIterations === record.kdf.iterations
  );
}

function clearRecord(): void {
  recordSalt = null;
  recordMkWrappedPass = null;
  recordMkWrappedRecovery = null;
  recordIterations = null;
  recordUpdatedAt = null;
  recordUid = null;
}

/**
 * What notifyAccountKeyUserChanged does for a different uid, without its
 * refresh: the generations rise, the keys lock, the record fields are cleared
 * and the status goes to "unknown". A flow that finds its account moved after
 * its PUT — or after its last await, before it hands anything back — calls
 * this, so the tab ends exactly where the callback's reset would leave it; the
 * callback, a moment later, finds the tab clean and re-reads the record, and
 * if it never comes, the next mount or write does.
 */
function resetForAccountChange(): void {
  pageGeneration += 1;
  userGeneration += 1;
  lock();
  clearRecord();
  setStatus("unknown");
}

/**
 * True while the tab holds a record that belongs to another signed-in account
 * than the one signed in now. True only when a record is held with its owner
 * known (`recordUid` non-null — a record adopted while the reader answered
 * nothing has no known owner), a reader is configured, and it answers a
 * non-null uid different from the owner. A sign-out is not another account:
 * the same user signing back in answers the held record's own uid again, and
 * must find the tab as before.
 */
function holdsAnotherAccount(): boolean {
  if (recordUid === null || uidReader === null) return false;
  const currentUid = uidReader();
  return currentUid !== null && currentUid !== recordUid;
}

/**
 * A flow that starts while the tab holds another signed-in account's record or
 * keys refuses at once, and the tab is left holding nothing. It is the first
 * statement of every flow but `refresh()`: refresh is the flow that corrects
 * the tab. The reset is the one an account-change callback runs, so the tab
 * ends exactly where that callback would leave it — and after it the tab holds
 * no record, so the predicate is already false; the callback, when it comes,
 * finds the tab clean and re-reads the record.
 */
function refuseIfHoldingAnotherAccount(): void {
  if (!holdsAnotherAccount()) return;
  resetForAccountChange();
  throw new AccountKeyError("INVALID_STATE", { userChanged: true });
}

/**
 * What a caller that runs its own sequence of awaits (Copy link) needs to hold
 * the same line the flows hold: the account it started under, read once, and
 * a check it can put before the step that must not serve another account.
 */
export interface AccountKeyGuard {
  /** The user-change callback's generation at the capture. */
  user: number;
  /** The uid the reader answered at the capture, or null when signed out. */
  startedUid: string | null;
}

/** Reads the account once, at the start of a caller's own sequence of awaits. */
export function captureAccountKeyGuard(): AccountKeyGuard {
  // While the tab holds another signed-in account's record, the guard binds to
  // the account whose record is held: the reader's own answer belongs to the
  // account that just took the tab, and a guard bound to it would pass every
  // check while the tab still holds the other account's record and keys. The
  // capture never throws — the caller's first assert turns the bound state
  // into the refusal.
  const startedUid =
    holdsAnotherAccount() && recordUid !== null ? recordUid : uidReader !== null ? uidReader() : null;
  return { user: captureUserGeneration(), startedUid };
}

/**
 * Throws INVALID_STATE with userChanged when the signed-in account moved after
 * the guard was captured — by the callback's generation, or by the uid reader
 * alone (the SDK can switch `auth.currentUser` before it calls the listener).
 * A capture that started signed out is not tripped by a sign-in. On a hit the
 * tab is left holding nothing: the shared reset runs when the callback has not
 * risen yet — if it has, its own reset and its refresh have already spoken.
 * No await may sit between this check and the step it guards.
 */
export function assertAccountKeyGuard(guard: AccountKeyGuard): void {
  if (accountMovedDuring(guard.user, guard.startedUid)) {
    if (!userMovedDuring(guard.user)) resetForAccountChange();
    throw new AccountKeyError("INVALID_STATE", { userChanged: true });
  }
}

/**
 * The CONFLICT branch's own refresh, held to the account that started the
 * flow. That refresh is a wait of its own, so the account is read again after
 * it, whether it answered or failed: a move during it ends the flow with the
 * account's sentence and nothing held, like every other late exit of a flow.
 * Without a move nothing changes: the refresh's own failure is rethrown, and
 * its sentence is true (the PUT was refused, nothing changed).
 */
async function refreshAfterConflict(user: number, startedUid: string | null): Promise<void> {
  let failure: { reason: unknown } | null = null;
  try {
    await refresh();
  } catch (reason) {
    failure = { reason };
  }
  if (accountMovedDuring(user, startedUid)) {
    // The shared reset runs only when the callback has not risen yet — if it
    // has, its own reset and its refresh have already spoken.
    if (!userMovedDuring(user)) resetForAccountChange();
    throw new AccountKeyError("INVALID_STATE", { userChanged: true });
  }
  if (failure !== null) throw failure.reason;
}

async function policyCheck(passphrase: string): Promise<PassphraseAssessment> {
  const verdict = await assessPassphrase(passphrase);
  if (!verdict.ok) {
    throw new AccountKeyError("POLICY", { policy: verdict, message: `${verdict.reason}: ${verdict.hint}` });
  }
  return verdict;
}

async function sendPut(body: Record<string, unknown>): Promise<AccountKeyRecordDto> {
  const res = await doFetch("/api/account/key", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw await errorFromResponse(res);
  return recordFromResponse(res);
}

/**
 * A PUT whose response may have been lost in transport, a 5xx answer that may
 * have followed a landed write (the API swaps the record and then reads it back,
 * so a failed read or a proxy can answer 5xx after the swap), and a 2xx whose
 * body is not a record (a truncated answer on a dropped connection). One GET
 * decides for all three: a stored record equal to what was sent means the write
 * landed and the flow finishes as a success. Otherwise the tab is brought up to
 * date before the error surfaces: a refresh() runs whenever the read-back did
 * not confirm the tab's own record — it failed, was not ok, or it shows a
 * record the tab does not hold — in the lost-answer branch and the 5xx branch
 * alike, so a landed write locks the tab on its new fields now, not at its next
 * write. A refresh that fails changes nothing: the original error is what
 * surfaces; a read-back that shows the record the tab already holds runs no
 * refresh. The surfaced error then carries mayHaveLanded, so the words say the
 * change may or may not have gone through — never that nothing was changed.
 * A 4xx is not confirmed and keeps its own words.
 */
async function sendPutWithLostResponseCheck(body: Record<string, unknown>): Promise<AccountKeyRecordDto> {
  const sent = {
    salt: body.salt as string,
    mk_wrapped_pass: body.mk_wrapped_pass as string,
    mk_wrapped_recovery: body.mk_wrapped_recovery as string,
  };
  const readBackShowsSentRecord = (record: AccountKeyRecordDto): boolean =>
    record.salt === sent.salt &&
    record.mk_wrapped_pass === sent.mk_wrapped_pass &&
    record.mk_wrapped_recovery === sent.mk_wrapped_recovery;
  try {
    return await sendPut(body);
  } catch (error) {
    const lost = error instanceof AccountKeyError && error.code === "NETWORK";
    const refusedAfter5xx =
      error instanceof AccountKeyError && error.code === "SERVER_REJECTED" && (error.status ?? 0) >= 500;
    const refusedAfter2xx =
      error instanceof AccountKeyError &&
      error.code === "SERVER_REJECTED" &&
      (error.status ?? 0) >= 200 &&
      (error.status ?? 0) < 300;
    if (!lost && !refusedAfter5xx && !refusedAfter2xx) throw error;
    let stored: AccountKeyRecordDto | null = null;
    try {
      const res = await doFetch("/api/account/key", { method: "GET" });
      if (res.ok) stored = await recordFromResponse(res);
    } catch {
      // the confirm GET failed too: the original error is what surfaces
    }
    if (stored !== null && readBackShowsSentRecord(stored)) {
      return stored; // the write landed
    }
    if (lost || refusedAfter5xx) {
      if (stored === null || !holdsSameRecord(stored)) {
        // The read-back did not confirm the tab's own record — it failed, or it
        // shows a record the tab does not hold: the tab adopts the server's
        // record now (and locks on it), not at its next write.
        try {
          await refresh();
        } catch {
          // a refresh that fails changes nothing: the original error surfaces
        }
      }
      if (lost) throw new AccountKeyError("NETWORK", { mayHaveLanded: true });
      throw new AccountKeyError("SERVER_REJECTED", {
        status: error.status,
        serverCode: error.serverCode,
        mayHaveLanded: true,
      });
    }
    // A 2xx whose body was not a record: the confirm GET did not show what was
    // sent, so the words are the may-or-may-not sentence. The read-back that did
    // not confirm the tab's own record refreshes the tab too, exactly as the
    // lost and 5xx branches do: a write that landed under another device's
    // record must not leave an unlocked tab on its stale fields.
    if (stored === null || !holdsSameRecord(stored)) {
      try {
        await refresh();
      } catch {
        // a refresh that fails changes nothing: the original error surfaces
      }
    }
    throw new AccountKeyError("SERVER_REJECTED", {
      status: error.status,
      mayHaveLanded: true,
    });
  }
}

/**
 * Replaces the record the flow captured with the wraps it derived. The body is
 * built from the captured record only, and the captured record is compared with
 * the live one right before sending: a mid-flow adopt never reaches this PUT.
 */
async function replaceWith(
  captured: CapturedRecord,
  mkWrappedPass: Uint8Array | null,
  mkWrappedRecovery: Uint8Array,
  iterations: number,
): Promise<AccountKeyRecordDto> {
  if (!recordStillCaptured(captured)) throw new AccountKeyError("INVALID_STATE");
  return sendPutWithLostResponseCheck({
    v: 1,
    kdf: { id: KDF_ID, iterations },
    salt: b64urlEncode(captured.salt),
    mk_wrapped_pass: b64urlEncode(mkWrappedPass ?? captured.mkWrappedPass),
    mk_wrapped_recovery: b64urlEncode(mkWrappedRecovery),
    prev_updated_at: captured.updatedAt,
  });
}

/** True only on a fresh account (404 after the refetch). Throws `exists` on any record. */
export async function setup(passphrase: string, rng?: Rng): Promise<string> {
  refuseIfHoldingAnotherAccount();
  if (snapshot.status === "unlocked") throw new AccountKeyError("INVALID_STATE");
  const page = capturePageGeneration();
  // The account that starts the flow, seen twice: once through the callback's
  // generation, once straight from the auth SDK — a fast account switch can
  // outrun the callback, so the reader is what the pre-PUT checks trust.
  const user = captureUserGeneration();
  const startedUid = uidReader !== null ? uidReader() : null;
  await refresh();
  if (snapshot.status !== "none") {
    // The account, read before the status speaks: a refetch that left as the
    // account that started the flow while the reader answers another names the
    // account, not an existing key — what exists is not this page's. The
    // shared reset leaves the tab holding nothing, as the catches do; it runs
    // only when the callback has not risen yet — if it has, its own reset and
    // its refresh have already spoken.
    if (accountMovedDuring(user, startedUid)) {
      if (!userMovedDuring(user)) resetForAccountChange();
      throw new AccountKeyError("INVALID_STATE", { userChanged: true });
    }
    throw new AccountKeyError("EXISTS");
  }
  // Between the refetch and the PUT the session checks its own state, not the
  // server's compare-and-swap alone: a refresh() that adopts a record (the
  // refetch's 404 is no longer true) stops the flow, and a page hidden mid-flow
  // stops it too. A changed account stops it first.
  const assertStillNone = () => {
    if (userMovedDuring(user) || (uidReader !== null && uidReader() !== startedUid)) {
      throw new AccountKeyError("INVALID_STATE", { userChanged: true });
    }
    if (pageMovedDuring(page)) throw new AccountKeyError("INVALID_STATE");
    if (recordSalt !== null) throw new AccountKeyError("EXISTS");
  };
  const drawn: Uint8Array[] = [];
  let material: Awaited<ReturnType<typeof createAccount>> | null = null;
  let nextItemWrapKey: Uint8Array | null = null;
  let nextDigest: Uint8Array | null = null;
  let record: AccountKeyRecordDto;
  try {
    await policyCheck(passphrase);
    assertStillNone();
    material = await createAccount(passphrase, rng);
    drawn.push(material.masterKey);
    assertStillNone();
    // Derived before the PUT, so no await remains after a landed write.
    nextItemWrapKey = await deriveItemWrapKey(material.masterKey, material.salt);
    drawn.push(nextItemWrapKey);
    assertStillNone();
    nextDigest = await passphraseDigestOf(passphrase);
    drawn.push(nextDigest);
    assertStillNone();
    record = await sendPutWithLostResponseCheck({
      v: 1,
      kdf: { id: KDF_ID, iterations: PBKDF2_ITERATIONS },
      salt: b64urlEncode(material.salt),
      mk_wrapped_pass: b64urlEncode(material.mkWrappedPass),
      mk_wrapped_recovery: b64urlEncode(material.mkWrappedRecovery),
    });
  } catch (error) {
    for (const bytes of drawn) wipe(bytes);
    if (accountMovedDuring(user, startedUid)) {
      // The flow left as the account that started it and this page is another
      // account's now: the PUT's own answer (a 409, a 401, a 429, a lost
      // answer) is not this page's sentence. The shared reset runs only when
      // the callback has not risen yet — if it has, its own reset and its
      // refresh have already spoken.
      if (!userMovedDuring(user)) resetForAccountChange();
      throw new AccountKeyError("INVALID_STATE", { userChanged: true });
    }
    if (error instanceof AccountKeyError && error.code === "CONFLICT") {
      // Lost a create race: another device created the record first.
      await refreshAfterConflict(user, startedUid);
      throw new AccountKeyError("CONFLICT");
    }
    throw error;
  }
  if (accountMovedDuring(user, startedUid)) {
    // The account changed while the write was in flight — seen by the callback's
    // generation or by the uid reader alone, which the SDK can switch before it
    // calls the listener: the record that just landed belongs to the account
    // that started the flow, and this page is another account's now. Nothing
    // this flow draws enters memory, nothing is adopted, and the recovery code
    // is not returned: it is not this page's to show. The shared reset runs
    // only when the callback has not risen yet — if it has, its own reset and
    // its refresh have already spoken, and a second reset would only clobber
    // the record that refresh adopted.
    for (const bytes of drawn) wipe(bytes);
    if (!userMovedDuring(user)) resetForAccountChange();
    throw new AccountKeyError("INVALID_STATE", { userChanged: true });
  }
  if (recordSalt !== null && !holdsSameRecord(record)) {
    // A refresh adopted another device's record while the PUT was in flight:
    // the tab keeps that record — the server's — and ends locked, as after a
    // lock. Nothing this flow drew enters memory, and the code is still
    // returned exactly once.
    for (const bytes of drawn) wipe(bytes);
    setStatus("locked");
    return (material as Awaited<ReturnType<typeof createAccount>>).recoveryCode;
  }
  adoptRecord(record);
  if (pageMovedDuring(page)) {
    // The page hid while the write was in flight: the record is adopted as public
    // fields, the tab stays locked, and the code is still returned exactly once.
    for (const bytes of drawn) wipe(bytes);
    setStatus("locked");
    return (material as Awaited<ReturnType<typeof createAccount>>).recoveryCode;
  }
  masterKey = (material as Awaited<ReturnType<typeof createAccount>>).masterKey;
  itemWrapKey = nextItemWrapKey;
  passphraseDigest = nextDigest;
  setStatus("unlocked");
  armAutoLock();
  return (material as Awaited<ReturnType<typeof createAccount>>).recoveryCode;
}

/** Unlocks with the passphrase; a wrong passphrase keeps `locked`. */
export async function unlock(passphrase: string): Promise<void> {
  refuseIfHoldingAnotherAccount();
  if (snapshot.status !== "locked") throw new AccountKeyError("INVALID_STATE");
  // The derivation runs on the record captured at the start; a refresh() that
  // adopts another record mid-flight, a page hidden mid-flight, or the signed-in
  // account moving under the flow — by the callback or by the uid reader alone,
  // which the SDK can switch before it calls the listener — stops the flow
  // before anything is stored: the unwrapped key is wiped, the tab is left as
  // the account-change reset leaves it, and nothing is handed back.
  const captured = captureRecord();
  const page = capturePageGeneration();
  const user = captureUserGeneration();
  const startedUid = uidReader !== null ? uidReader() : null;
  const stopped = () =>
    pageMovedDuring(page) ||
    !recordStillCaptured(captured) ||
    accountMovedDuring(user, startedUid);
  const unwrapped = await unlockAccount(
    passphrase,
    captured.salt,
    captured.mkWrappedPass,
    captured.iterations ?? undefined,
  );
  if (stopped()) {
    if (accountMovedDuring(user, startedUid)) {
      wipe(unwrapped);
      if (!userMovedDuring(user)) resetForAccountChange();
      throw new AccountKeyError("INVALID_STATE", { userChanged: true });
    }
    wipe(unwrapped);
    throw new AccountKeyError("INVALID_STATE");
  }
  const nextItemWrapKey = await deriveItemWrapKey(unwrapped, captured.salt);
  if (stopped()) {
    if (accountMovedDuring(user, startedUid)) {
      wipe(unwrapped);
      wipe(nextItemWrapKey);
      if (!userMovedDuring(user)) resetForAccountChange();
      throw new AccountKeyError("INVALID_STATE", { userChanged: true });
    }
    wipe(unwrapped);
    wipe(nextItemWrapKey);
    throw new AccountKeyError("INVALID_STATE");
  }
  const nextDigest = await passphraseDigestOf(passphrase);
  if (stopped()) {
    if (accountMovedDuring(user, startedUid)) {
      wipe(unwrapped);
      wipe(nextItemWrapKey);
      wipe(nextDigest);
      if (!userMovedDuring(user)) resetForAccountChange();
      throw new AccountKeyError("INVALID_STATE", { userChanged: true });
    }
    wipe(unwrapped);
    wipe(nextItemWrapKey);
    wipe(nextDigest);
    throw new AccountKeyError("INVALID_STATE");
  }
  masterKey = unwrapped;
  itemWrapKey = nextItemWrapKey;
  passphraseDigest = nextDigest;
  setStatus("unlocked");
  armAutoLock();
}

/**
 * Recovers with the code and sets a new passphrase; the record is replaced with
 * prev_updated_at at the record's own work factor. Started from unlocked it holds
 * session keys, so the lock generation is checked; started from locked there is
 * nothing of the session's to wipe. Both starts run on the record captured at the
 * flow's start, and every exit that does not store what was drawn wipes it.
 */
export async function recover(recoveryCode: string, newPassphrase: string, rng?: Rng): Promise<void> {
  refuseIfHoldingAnotherAccount();
  const startedUnlocked = snapshot.status === "unlocked";
  if (!startedUnlocked && snapshot.status !== "locked") throw new AccountKeyError("INVALID_STATE");
  const generation = startedUnlocked ? captureGeneration() : null;
  const page = capturePageGeneration();
  const user = captureUserGeneration();
  const startedUid = uidReader !== null ? uidReader() : null;
  const captured = captureRecord();
  const factor = captured.iterations ?? PBKDF2_ITERATIONS;
  const stopped = () =>
    (generation !== null && lockedDuring(generation)) ||
    pageMovedDuring(page) ||
    !recordStillCaptured(captured) ||
    accountMovedDuring(user, startedUid);
  // The INVALID_STATE a stopped check throws names the account when the account
  // moved (the flag drives the dialogs' words), and stays plain otherwise.
  const stoppedError = () => {
    const userChanged = accountMovedDuring(user, startedUid);
    return new AccountKeyError("INVALID_STATE", userChanged ? { userChanged: true } : undefined);
  };
  // After a landed PUT the record legitimately moved to the flow's own write;
  // only a lock or a page hidden mid-flight may still stop the flow.
  const stoppedAfterPut = () =>
    (generation !== null && lockedDuring(generation)) || pageMovedDuring(page);
  // Everything the flow draws is tracked here: every exit that does not store the
  // values wipes them — a refused PUT, a lock or a page hidden mid-flight.
  const drawn: Uint8Array[] = [];
  let recovered: Uint8Array | null = null;
  let nextItemWrapKey: Uint8Array | null = null;
  let nextDigest: Uint8Array | null = null;
  let record: AccountKeyRecordDto;
  try {
    recovered = await recoverAccount(recoveryCode, captured.salt, captured.mkWrappedRecovery);
    drawn.push(recovered);
    if (stopped()) throw stoppedError();
    await policyCheck(newPassphrase);
    if (stopped()) throw stoppedError();
    const rewrapped = await rewrapAccountPassphrase(recovered, newPassphrase, captured.salt, rng, factor);
    drawn.push(rewrapped);
    if (stopped()) throw stoppedError();
    // Everything the flow would store is derived before the PUT, so no await
    // remains after a landed write: a lock during the PUT wipes what was drawn
    // and stores nothing.
    nextItemWrapKey = await deriveItemWrapKey(recovered, captured.salt);
    drawn.push(nextItemWrapKey);
    if (stopped()) throw stoppedError();
    nextDigest = await passphraseDigestOf(newPassphrase);
    drawn.push(nextDigest);
    if (stopped()) throw stoppedError();
    record = await replaceWith(captured, rewrapped, captured.mkWrappedRecovery, factor);
  } catch (error) {
    for (const bytes of drawn) wipe(bytes);
    if (accountMovedDuring(user, startedUid)) {
      // The flow left as the account that started it and this page is another
      // account's now: the PUT's own answer (a 409, a 401, a 429, a lost
      // answer) is not this page's sentence. The shared reset runs only when
      // the callback has not risen yet — if it has, its own reset and its
      // refresh have already spoken.
      if (!userMovedDuring(user)) resetForAccountChange();
      throw new AccountKeyError("INVALID_STATE", { userChanged: true });
    }
    if (error instanceof AccountKeyError && error.code === "CONFLICT") {
      await refreshAfterConflict(user, startedUid);
      throw error;
    }
    throw error;
  }
  if (accountMovedDuring(user, startedUid)) {
    // The account changed while the write was in flight — by the callback or by
    // the uid reader alone, which the SDK can switch before it calls the
    // listener: what landed belongs to the account that started the flow, and
    // this page is another account's now. Nothing is adopted and no key goes
    // back into memory. The shared reset runs only when the callback has not
    // risen yet — if it has, its own reset and its refresh have already
    // spoken, and a second reset would only clobber the record that refresh
    // adopted.
    for (const bytes of drawn) wipe(bytes);
    if (!userMovedDuring(user)) resetForAccountChange();
    throw new AccountKeyError("INVALID_STATE", { userChanged: true });
  }
  if (!recordStillCaptured(captured) && !holdsSameRecord(record)) {
    // A refresh adopted another device's record while the PUT was in flight:
    // the tab keeps that record — the server's — and ends locked, as after a
    // lock. Nothing this flow drew enters memory.
    for (const bytes of drawn) wipe(bytes);
    setStatus("locked");
    return;
  }
  adoptRecord(record);
  if (stoppedAfterPut()) {
    // The tab locked, or the page hid, while the write was in flight. The change
    // landed, so the flow succeeds — but the lock stands: no keys go back into
    // memory.
    for (const bytes of drawn) wipe(bytes);
    return;
  }
  masterKey = recovered;
  itemWrapKey = nextItemWrapKey;
  passphraseDigest = nextDigest;
  setStatus("unlocked");
  armAutoLock();
}

/**
 * Proves the current passphrase against the stored wrap, then rewraps under the
 * next one at the record's work factor, so the stored count never goes down.
 */
export async function changePassphrase(current: string, next: string, rng?: Rng): Promise<void> {
  refuseIfHoldingAnotherAccount();
  const session = assertUnlocked();
  const generation = captureGeneration();
  const page = capturePageGeneration();
  const user = captureUserGeneration();
  const startedUid = uidReader !== null ? uidReader() : null;
  const captured = captureRecord();
  const factor = captured.iterations ?? PBKDF2_ITERATIONS;
  const stopped = () =>
    lockedDuring(generation) ||
    pageMovedDuring(page) ||
    !recordStillCaptured(captured) ||
    accountMovedDuring(user, startedUid);
  // The INVALID_STATE a stopped check throws names the account when the account
  // moved (the flag drives the dialogs' words), and stays plain otherwise.
  const stoppedError = () => {
    const userChanged = accountMovedDuring(user, startedUid);
    return new AccountKeyError("INVALID_STATE", userChanged ? { userChanged: true } : undefined);
  };
  // After a landed PUT the record legitimately moved to the flow's own write;
  // only a lock or a page hidden mid-flight may still stop the flow.
  const stoppedAfterPut = () => lockedDuring(generation) || pageMovedDuring(page);
  // The proof's candidate is wiped at once; the wrap and the digest the flow
  // would store are tracked here: every exit that does not store them wipes them.
  const drawn: Uint8Array[] = [];
  let nextDigest: Uint8Array | null = null;
  let record: AccountKeyRecordDto;
  try {
    const candidate = await unlockAccount(
      current,
      captured.salt,
      captured.mkWrappedPass,
      captured.iterations ?? undefined,
    );
    if (stopped()) {
      wipe(candidate);
      throw stoppedError();
    }
    const proven = equalBytes(candidate, session.masterKey);
    wipe(candidate);
    if (!proven) throw new CryptoError("WRONG_PASSPHRASE");
    await policyCheck(next);
    if (stopped()) throw stoppedError();
    const rewrapped = await rewrapAccountPassphrase(session.masterKey, next, captured.salt, rng, factor);
    drawn.push(rewrapped);
    if (stopped()) throw stoppedError();
    // Derived before the PUT, so no await remains after a landed write: a lock
    // during the PUT leaves nothing of this flow in memory.
    nextDigest = await passphraseDigestOf(next);
    drawn.push(nextDigest);
    if (stopped()) throw stoppedError();
    record = await replaceWith(captured, rewrapped, captured.mkWrappedRecovery, factor);
  } catch (error) {
    for (const bytes of drawn) wipe(bytes);
    if (accountMovedDuring(user, startedUid)) {
      // The flow left as the account that started it and this page is another
      // account's now: the PUT's own answer (a 409, a 401, a 429, a lost
      // answer) is not this page's sentence. The shared reset runs only when
      // the callback has not risen yet — if it has, its own reset and its
      // refresh have already spoken.
      if (!userMovedDuring(user)) resetForAccountChange();
      throw new AccountKeyError("INVALID_STATE", { userChanged: true });
    }
    if (error instanceof AccountKeyError && error.code === "CONFLICT") {
      await refreshAfterConflict(user, startedUid);
      throw error;
    }
    throw error;
  }
  if (accountMovedDuring(user, startedUid)) {
    // The account changed while the write was in flight — by the callback or by
    // the uid reader alone, which the SDK can switch before it calls the
    // listener: what landed belongs to the account that started the flow, and
    // this page is another account's now. Nothing is adopted and no key goes
    // back into memory. The shared reset runs only when the callback has not
    // risen yet — if it has, its own reset and its refresh have already
    // spoken, and a second reset would only clobber the record that refresh
    // adopted.
    for (const bytes of drawn) wipe(bytes);
    if (!userMovedDuring(user)) resetForAccountChange();
    throw new AccountKeyError("INVALID_STATE", { userChanged: true });
  }
  if (!recordStillCaptured(captured) && !holdsSameRecord(record)) {
    // A refresh adopted another device's record while the PUT was in flight:
    // the tab keeps that record — the server's — and ends locked, as after a
    // lock. Nothing this flow drew enters memory.
    for (const bytes of drawn) wipe(bytes);
    setStatus("locked");
    return;
  }
  adoptRecord(record);
  if (stoppedAfterPut()) {
    // The lock stands; the landed change is adopted as public fields only.
    for (const bytes of drawn) wipe(bytes);
    return;
  }
  passphraseDigest = nextDigest;
}

/** A fresh recovery code and wrap for the same master key; the code is shown once by the caller. */
export async function newRecoveryCode(rng?: Rng): Promise<string> {
  refuseIfHoldingAnotherAccount();
  const session = assertUnlocked();
  const generation = captureGeneration();
  const page = capturePageGeneration();
  const user = captureUserGeneration();
  const startedUid = uidReader !== null ? uidReader() : null;
  const captured = captureRecord();
  const factor = captured.iterations ?? PBKDF2_ITERATIONS;
  const stopped = () =>
    lockedDuring(generation) ||
    pageMovedDuring(page) ||
    !recordStillCaptured(captured) ||
    accountMovedDuring(user, startedUid);
  // The INVALID_STATE a stopped check throws names the account when the account
  // moved (the flag drives the dialogs' words), and stays plain otherwise.
  const stoppedError = () => {
    const userChanged = accountMovedDuring(user, startedUid);
    return new AccountKeyError("INVALID_STATE", userChanged ? { userChanged: true } : undefined);
  };
  let fresh: Awaited<ReturnType<typeof newRecoveryWrap>> | null = null;
  let record: AccountKeyRecordDto;
  try {
    fresh = await newRecoveryWrap(session.masterKey, captured.salt, rng);
    if (stopped()) throw stoppedError();
    record = await replaceWith(captured, null, fresh.mkWrappedRecovery, factor);
  } catch (error) {
    // The wrap never outlives the flow: whatever the exit, it is wiped here.
    if (fresh !== null) wipe(fresh.mkWrappedRecovery);
    if (accountMovedDuring(user, startedUid)) {
      // The flow left as the account that started it and this page is another
      // account's now: the PUT's own answer (a 409, a 401, a 429, a lost
      // answer) is not this page's sentence. The shared reset runs only when
      // the callback has not risen yet — if it has, its own reset and its
      // refresh have already spoken.
      if (!userMovedDuring(user)) resetForAccountChange();
      throw new AccountKeyError("INVALID_STATE", { userChanged: true });
    }
    if (error instanceof AccountKeyError && error.code === "CONFLICT") {
      await refreshAfterConflict(user, startedUid);
      throw error;
    }
    throw error;
  }
  if (accountMovedDuring(user, startedUid)) {
    // The account changed while the write was in flight — by the callback or by
    // the uid reader alone, which the SDK can switch before it calls the
    // listener: what landed belongs to the account that started the flow, and
    // this page is another account's now. The drawn wrap never outlives the
    // flow and no code comes back: it is not this page's to show. The shared
    // reset runs only when the callback has not risen yet — if it has, its own
    // reset and its refresh have already spoken, and a second reset would only
    // clobber the record that refresh adopted.
    wipe(fresh.mkWrappedRecovery);
    if (!userMovedDuring(user)) resetForAccountChange();
    throw new AccountKeyError("INVALID_STATE", { userChanged: true });
  }
  if (!recordStillCaptured(captured) && !holdsSameRecord(record)) {
    // Another device's record replaced this write's: adopting it would leave the
    // tab locked on its own superseded record and hand back a code for a wrap
    // the account no longer holds. The refresh that ran during the PUT already
    // adopted the server's record and locked the tab — no second refresh; the
    // drawn wrap and the code are thrown away.
    wipe(fresh.mkWrappedRecovery);
    throw new AccountKeyError("CONFLICT");
  }
  adoptRecord(record);
  wipe(fresh.mkWrappedRecovery);
  return fresh.recoveryCode;
}

/**
 * Wipes the key bytes and locks the tab. A no-op unless unlocked. The generation
 * bump is what lets in-flight flows notice the wipe before they send or seal.
 */
export function lock(): void {
  if (snapshot.status !== "unlocked") return;
  clearAutoLock();
  lockGeneration += 1;
  if (masterKey) wipe(masterKey);
  if (itemWrapKey) wipe(itemWrapKey);
  if (passphraseDigest) wipe(passphraseDigest);
  masterKey = null;
  itemWrapKey = null;
  passphraseDigest = null;
  setStatus("locked");
}

// --- item helpers for the next PRs ---

export interface SealedItem {
  container: Uint8Array;
  dekWrapped: Uint8Array;
  dataKey: Uint8Array;
}

/** Encrypts one item under a fresh data key and wraps that key for this session. */
export async function sealItem(plaintext: Uint8Array, meta: ItemMeta): Promise<SealedItem> {
  refuseIfHoldingAnotherAccount();
  const session = assertUnlocked();
  const generation = captureGeneration();
  const user = captureUserGeneration();
  const startedUid = uidReader !== null ? uidReader() : null;
  const encrypted = await encryptItem(plaintext, meta);
  if (accountMovedDuring(user, startedUid)) {
    wipe(encrypted.dataKey);
    if (!userMovedDuring(user)) resetForAccountChange();
    throw new AccountKeyError("INVALID_STATE", { userChanged: true });
  }
  if (lockedDuring(generation)) {
    wipe(encrypted.dataKey);
    throw new AccountKeyError("INVALID_STATE");
  }
  const dekWrapped = await wrapItemKey(encrypted.container, encrypted.dataKey, session.itemWrapKey);
  if (accountMovedDuring(user, startedUid)) {
    wipe(encrypted.dataKey);
    if (!userMovedDuring(user)) resetForAccountChange();
    throw new AccountKeyError("INVALID_STATE", { userChanged: true });
  }
  if (lockedDuring(generation)) {
    wipe(encrypted.dataKey);
    throw new AccountKeyError("INVALID_STATE");
  }
  return { container: encrypted.container, dekWrapped, dataKey: encrypted.dataKey };
}

/**
 * Unwraps the data key with the session's item wrap key and opens the container.
 * A lock between the two awaits stops the flow before any plaintext is returned:
 * a lock during the unwrap surfaces as INVALID_STATE (the wiped wrap key can
 * make the unwrap itself fail, which is not a decrypt failure of the item), and
 * a lock during the decrypt wipes the plaintext before it is thrown away.
 */
export async function openItem(
  container: Uint8Array,
  dekWrapped: Uint8Array,
): Promise<{ meta: ItemMeta; plaintext: Uint8Array }> {
  refuseIfHoldingAnotherAccount();
  const session = assertUnlocked();
  const generation = captureGeneration();
  const user = captureUserGeneration();
  const startedUid = uidReader !== null ? uidReader() : null;
  let dataKey: Uint8Array;
  try {
    dataKey = await unwrapItemKey(container, dekWrapped, session.itemWrapKey);
  } catch (error) {
    if (error instanceof CryptoError && lockedDuring(generation)) {
      // The lock zeroed the item wrap key mid-unwrap: the failure is the lock,
      // not a broken container, and the words must say so.
      throw new AccountKeyError("INVALID_STATE");
    }
    throw error;
  }
  if (accountMovedDuring(user, startedUid)) {
    wipe(dataKey);
    if (!userMovedDuring(user)) resetForAccountChange();
    throw new AccountKeyError("INVALID_STATE", { userChanged: true });
  }
  if (lockedDuring(generation)) {
    wipe(dataKey);
    throw new AccountKeyError("INVALID_STATE");
  }
  try {
    const opened = await decryptItem(container, dataKey);
    if (accountMovedDuring(user, startedUid)) {
      // The account moved while the item was being opened: no plaintext leaves.
      wipe(opened.plaintext);
      if (!userMovedDuring(user)) resetForAccountChange();
      throw new AccountKeyError("INVALID_STATE", { userChanged: true });
    }
    if (lockedDuring(generation)) {
      // The tab locked while the item was being opened: no plaintext leaves.
      wipe(opened.plaintext);
      throw new AccountKeyError("INVALID_STATE");
    }
    return opened;
  } finally {
    wipe(dataKey);
  }
}

/**
 * Unwraps an item's data key with the session's item wrap key and hands the key
 * to the caller: unlike `openItem`, the key must outlive this call, because the
 * dashboard's Copy link puts it in the link it copies (PR 5, B3). The caller
 * wipes the key it gets back, in a `finally`. A lock or a page hide while the
 * unwrap ran wipes the unwrapped key and throws INVALID_STATE. The helper never
 * fetches and never sends.
 */
export async function unwrapItemDataKey(
  container: Uint8Array,
  dekWrapped: Uint8Array,
): Promise<Uint8Array> {
  refuseIfHoldingAnotherAccount();
  const session = assertUnlocked();
  const generation = captureGeneration();
  const page = capturePageGeneration();
  const user = captureUserGeneration();
  const startedUid = uidReader !== null ? uidReader() : null;
  let dataKey: Uint8Array;
  try {
    dataKey = await unwrapItemKey(container, dekWrapped, session.itemWrapKey);
  } catch (error) {
    if (error instanceof CryptoError && lockedDuring(generation)) {
      // The lock zeroed the item wrap key mid-unwrap: the failure is the lock,
      // not a broken container, and the words must say so.
      throw new AccountKeyError("INVALID_STATE");
    }
    throw error;
  }
  if (accountMovedDuring(user, startedUid)) {
    // The account moved while the unwrap ran — by the callback or by the uid
    // reader alone, which the SDK can switch before it calls the listener: the
    // key is wiped and nothing is handed back. A flow that started signed out
    // is not stopped by an account signing in during it. The shared reset runs
    // only when the callback has not risen yet — if it has, its own reset and
    // its refresh have already spoken.
    wipe(dataKey);
    if (!userMovedDuring(user)) resetForAccountChange();
    throw new AccountKeyError("INVALID_STATE", { userChanged: true });
  }
  if (lockedDuring(generation) || pageMovedDuring(page)) {
    wipe(dataKey);
    throw new AccountKeyError("INVALID_STATE");
  }
  return dataKey;
}

/**
 * True only while the tab is unlocked and `candidate` is exactly the account
 * passphrase: the digest of the normalized candidate equals the held digest
 * (`equalBytes`). False while locked — there is no digest to compare against.
 * The computed digest is wiped before this returns; the candidate is never
 * stored. A lock during the digest wipes the held digest in place, so the
 * comparison answers false.
 */
export async function isAccountPassphrase(candidate: string): Promise<boolean> {
  const held = passphraseDigest;
  if (snapshot.status !== "unlocked" || !held) return false;
  const digest = await passphraseDigestOf(candidate);
  try {
    return equalBytes(digest, held);
  } finally {
    wipe(digest);
  }
}

// --- test observation only: the live byte arrays, so tests can assert the wipe ---

/** Returns the session's live key arrays while unlocked, or null. Never logs, never serializes. */
export function __accountKeySessionInternals(): {
  masterKey: Uint8Array | null;
  itemWrapKey: Uint8Array | null;
  passphraseDigest: Uint8Array | null;
  recordSalt: Uint8Array | null;
  recordMkWrappedPass: Uint8Array | null;
  recordMkWrappedRecovery: Uint8Array | null;
  recordIterations: number | null;
  recordUpdatedAt: string | null;
} {
  return {
    masterKey,
    itemWrapKey,
    passphraseDigest,
    // Copies, never the live arrays: a caller writing into these must not
    // reach the session's record fields.
    recordSalt: recordSalt ? recordSalt.slice() : null,
    recordMkWrappedPass: recordMkWrappedPass ? recordMkWrappedPass.slice() : null,
    recordMkWrappedRecovery: recordMkWrappedRecovery ? recordMkWrappedRecovery.slice() : null,
    recordIterations,
    recordUpdatedAt,
  };
}
