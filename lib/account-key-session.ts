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

  constructor(
    code: AccountKeyErrorCode,
    options?: { status?: number; serverCode?: string; policy?: PassphraseAssessment; message?: string },
  ) {
    super(options?.message ?? ACCOUNT_KEY_ERROR_MESSAGES[code]);
    this.name = "AccountKeyError";
    this.code = code;
    this.status = options?.status;
    this.serverCode = options?.serverCode;
    this.policy = options?.policy;
  }
}

const ACCOUNT_KEY_ERROR_MESSAGES: Record<AccountKeyErrorCode, string> = {
  POLICY: "The passphrase does not meet the policy.",
  CONFLICT: "The account key changed on another device.",
  EXISTS: "An account key already exists for this account.",
  INVALID_STATE: "The account key session is not in the state this call needs.",
  SERVER_REJECTED: "The server refused the account key record.",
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
}

const defaultSchedule: ScheduleFn = (fn, ms) => setTimeout(fn, ms);
const defaultCancel: CancelFn = (handle) => clearTimeout(handle as number);

// --- module-level state ---

let fetchFn: FetchFn | null = null;
let scheduleFn: ScheduleFn = defaultSchedule;
let cancelFn: CancelFn = defaultCancel;

// The single source of truth for the status is `snapshot.status`.

// The stored record's public fields, kept while the record exists (locked or unlocked).
let recordSalt: Uint8Array | null = null;
let recordMkWrappedPass: Uint8Array | null = null;
let recordMkWrappedRecovery: Uint8Array | null = null;
let recordIterations: number | null = null;
let recordUpdatedAt: string | null = null;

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

async function errorFromResponse(res: Response): Promise<AccountKeyError> {
  if (res.status === 409) return new AccountKeyError("CONFLICT", { status: res.status });
  if (res.status === 400) return new AccountKeyError("SERVER_REJECTED", { status: res.status });
  if (res.status === 429) return new AccountKeyError("RATE_LIMITED", { status: res.status });
  const body = (await res.json().catch(() => null)) as { detail?: { code?: unknown } } | null;
  const serverCode = typeof body?.detail?.code === "string" ? body.detail.code : undefined;
  return new AccountKeyError("NETWORK", { status: res.status, serverCode });
}

async function recordFromResponse(res: Response): Promise<AccountKeyRecordDto> {
  const body = (await res.json().catch(() => null)) as AccountKeyRecordDto | null;
  if (!body || typeof body.updated_at !== "string" || typeof body.salt !== "string") {
    throw new AccountKeyError("NETWORK", { status: res.status });
  }
  return body;
}

function adoptRecord(record: AccountKeyRecordDto): void {
  recordSalt = b64urlDecode(record.salt);
  recordMkWrappedPass = b64urlDecode(record.mk_wrapped_pass);
  recordMkWrappedRecovery = b64urlDecode(record.mk_wrapped_recovery);
  recordIterations = record.kdf.iterations;
  recordUpdatedAt = record.updated_at;
}

async function passphraseDigestOf(passphrase: string): Promise<Uint8Array> {
  const bytes = new TextEncoder().encode(normalizePassphrase(passphrase));
  const full = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", bytes));
  return full.slice(0, 16);
}

function assertUnlocked(): { masterKey: Uint8Array; itemWrapKey: Uint8Array } {
  if (snapshot.status !== "unlocked" || !masterKey || !itemWrapKey) {
    throw new AccountKeyError("INVALID_STATE");
  }
  return { masterKey, itemWrapKey };
}

function assertRecord(): { salt: Uint8Array; iterations: number | null } {
  if (!recordSalt) throw new AccountKeyError("INVALID_STATE");
  return { salt: recordSalt, iterations: recordIterations };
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

/** Called by the provider on pagehide (also into the back-forward cache): lock at once. */
export function notifyAccountKeyPageHidden(): void {
  if (snapshot.status === "unlocked") lock();
}

/** Installed once by the provider; arms the idle timer if the session is already unlocked. */
export function installAutoLock(): void {
  if (snapshot.status === "unlocked") armAutoLock();
}

// --- flows ---

/**
 * One GET. 404 sets "none"; a record sets "locked" — unless this tab is unlocked
 * (it wrote, or unlocked, that record and still holds the keys), in which case the
 * tab stays unlocked and adopts the fresh public fields. A refresh never wipes
 * key material: only lock(), auto-lock and pagehide do.
 */
export async function refresh(): Promise<void> {
  const res = await doFetch("/api/account/key", { method: "GET" });
  if (res.status === 404) {
    if (snapshot.status !== "unlocked") {
      setStatus("none");
    }
    return;
  }
  if (!res.ok) throw await errorFromResponse(res);
  const record = await recordFromResponse(res);
  adoptRecord(record);
  if (snapshot.status !== "unlocked") setStatus("locked");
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

async function replaceWith(
  mkWrappedPass: Uint8Array | null,
  mkWrappedRecovery: Uint8Array,
  iterations: number,
): Promise<AccountKeyRecordDto> {
  if (!recordSalt || !recordUpdatedAt) throw new AccountKeyError("INVALID_STATE");
  return sendPut({
    v: 1,
    kdf: { id: KDF_ID, iterations },
    salt: b64urlEncode(recordSalt),
    mk_wrapped_pass: b64urlEncode(mkWrappedPass ?? (recordMkWrappedPass as Uint8Array)),
    mk_wrapped_recovery: b64urlEncode(mkWrappedRecovery),
    prev_updated_at: recordUpdatedAt,
  });
}

/** True only on a fresh account (404 after the refetch). Throws `exists` on any record. */
export async function setup(passphrase: string, rng?: Rng): Promise<string> {
  if (snapshot.status === "unlocked") throw new AccountKeyError("INVALID_STATE");
  await refresh();
  if (snapshot.status !== "none") throw new AccountKeyError("EXISTS");
  await policyCheck(passphrase);
  const material = await createAccount(passphrase, rng);
  let record: AccountKeyRecordDto;
  try {
    record = await sendPut({
      v: 1,
      kdf: { id: KDF_ID, iterations: PBKDF2_ITERATIONS },
      salt: b64urlEncode(material.salt),
      mk_wrapped_pass: b64urlEncode(material.mkWrappedPass),
      mk_wrapped_recovery: b64urlEncode(material.mkWrappedRecovery),
    });
  } catch (error) {
    if (error instanceof AccountKeyError && error.code === "CONFLICT") {
      // Lost a create race: another device created the record first.
      await refresh();
      throw new AccountKeyError("CONFLICT");
    }
    throw error;
  }
  adoptRecord(record);
  masterKey = material.masterKey;
  itemWrapKey = await deriveItemWrapKey(masterKey, recordSalt as Uint8Array);
  passphraseDigest = await passphraseDigestOf(passphrase);
  setStatus("unlocked");
  armAutoLock();
  return material.recoveryCode;
}

/** Unlocks with the passphrase; a wrong passphrase keeps `locked`. */
export async function unlock(passphrase: string): Promise<void> {
  if (snapshot.status !== "locked") throw new AccountKeyError("INVALID_STATE");
  const { salt, iterations } = assertRecord();
  const unwrapped = await unlockAccount(passphrase, salt, recordMkWrappedPass as Uint8Array, iterations ?? undefined);
  masterKey = unwrapped;
  itemWrapKey = await deriveItemWrapKey(masterKey, salt);
  passphraseDigest = await passphraseDigestOf(passphrase);
  setStatus("unlocked");
  armAutoLock();
}

/** Recovers with the code and sets a new passphrase; the record is replaced with prev_updated_at. */
export async function recover(recoveryCode: string, newPassphrase: string, rng?: Rng): Promise<void> {
  if (snapshot.status !== "locked" && snapshot.status !== "unlocked") throw new AccountKeyError("INVALID_STATE");
  const { salt } = assertRecord();
  const recovered = await recoverAccount(recoveryCode, salt, recordMkWrappedRecovery as Uint8Array);
  await policyCheck(newPassphrase);
  const rewrapped = await rewrapAccountPassphrase(recovered, newPassphrase, salt, rng);
  let record: AccountKeyRecordDto;
  try {
    record = await replaceWith(rewrapped, recordMkWrappedRecovery as Uint8Array, PBKDF2_ITERATIONS);
  } catch (error) {
    if (error instanceof AccountKeyError && error.code === "CONFLICT") {
      await refresh();
      throw error;
    }
    throw error;
  }
  adoptRecord(record);
  masterKey = recovered;
  itemWrapKey = await deriveItemWrapKey(masterKey, recordSalt as Uint8Array);
  passphraseDigest = await passphraseDigestOf(newPassphrase);
  setStatus("unlocked");
  armAutoLock();
}

/** Proves the current passphrase against the stored wrap, then rewraps under the next one. */
export async function changePassphrase(current: string, next: string, rng?: Rng): Promise<void> {
  const session = assertUnlocked();
  const { salt, iterations } = assertRecord();
  const candidate = await unlockAccount(current, salt, recordMkWrappedPass as Uint8Array, iterations ?? undefined);
  const proven = equalBytes(candidate, session.masterKey);
  wipe(candidate);
  if (!proven) throw new CryptoError("WRONG_PASSPHRASE");
  await policyCheck(next);
  const rewrapped = await rewrapAccountPassphrase(session.masterKey, next, salt, rng);
  let record: AccountKeyRecordDto;
  try {
    record = await replaceWith(rewrapped, recordMkWrappedRecovery as Uint8Array, PBKDF2_ITERATIONS);
  } catch (error) {
    if (error instanceof AccountKeyError && error.code === "CONFLICT") {
      await refresh();
      throw error;
    }
    throw error;
  }
  adoptRecord(record);
  passphraseDigest = await passphraseDigestOf(next);
}

/** A fresh recovery code and wrap for the same master key; the code is shown once by the caller. */
export async function newRecoveryCode(rng?: Rng): Promise<string> {
  const session = assertUnlocked();
  const { salt, iterations } = assertRecord();
  const fresh = await newRecoveryWrap(session.masterKey, salt, rng);
  let record: AccountKeyRecordDto;
  try {
    record = await replaceWith(null, fresh.mkWrappedRecovery, iterations ?? PBKDF2_ITERATIONS);
  } catch (error) {
    if (error instanceof AccountKeyError && error.code === "CONFLICT") {
      await refresh();
      throw error;
    }
    throw error;
  }
  adoptRecord(record);
  return fresh.recoveryCode;
}

/** Wipes the key bytes and locks the tab. A no-op unless unlocked. */
export function lock(): void {
  if (snapshot.status !== "unlocked") return;
  clearAutoLock();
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
  const session = assertUnlocked();
  const encrypted = await encryptItem(plaintext, meta);
  const dekWrapped = await wrapItemKey(encrypted.container, encrypted.dataKey, session.itemWrapKey);
  return { container: encrypted.container, dekWrapped, dataKey: encrypted.dataKey };
}

/** Unwraps the data key with the session's item wrap key and opens the container. */
export async function openItem(
  container: Uint8Array,
  dekWrapped: Uint8Array,
): Promise<{ meta: ItemMeta; plaintext: Uint8Array }> {
  const session = assertUnlocked();
  const dataKey = await unwrapItemKey(container, dekWrapped, session.itemWrapKey);
  return decryptItem(container, dataKey);
}

// --- test observation only: the live byte arrays, so tests can assert the wipe ---

/** Returns the session's live key arrays while unlocked, or null. Never logs, never serializes. */
export function __accountKeySessionInternals(): {
  masterKey: Uint8Array | null;
  itemWrapKey: Uint8Array | null;
  passphraseDigest: Uint8Array | null;
} {
  return { masterKey, itemWrapKey, passphraseDigest };
}
