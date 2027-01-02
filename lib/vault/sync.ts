/**
 * The sync engine (contract section 9, line by line): pull, push, the 409
 * paths, refused versions, tombstones, the trash, conflict copies, the
 * offline queue, the write limit and the account guard.
 *
 * The engine holds no plaintext between two public calls: a text lives from
 * its decrypt to its seal or its compare, inside one step. One public call
 * runs at a time for each vault: a call made while another call of the same
 * vault runs waits for it, so a sync step can never overwrite a user's call.
 * Every public call captures the account guard once, checks it after every
 * await, and stops when the key locked. Answers carry codes, numbers and ids
 * only.
 */

import type { ItemDto, ItemMetaDto, Refusal, VaultTransport } from "./transport.ts";
import type { StoredItem, StoredPending, StoredVault, SyncMark, SyncMeta, TrashEntry, TrashInfo, VaultCommit, VaultStore } from "./store.ts";
import { findKeyLine, makeConflictCopyText, normalizeLineEnds, setPathLine, setSaveCountLine } from "./note-text.ts";
import { randomUuid } from "./uuid.ts";
import { utf8Encode } from "../crypto/bytes.ts";
import { isValidPath, nextFreePath, pathMeetsRule7, prepareRule7Index, samePath } from "./path.ts";
import { isNfc, hasWhitespaceEnds } from "./unicode.ts";
import { readNote } from "./note.ts";
import { modelValue } from "./frontmatter.ts";
import { MAX_CONTAINER_BYTES, textFitsContainer } from "./container.ts";
import { isMarkdownMime } from "../mime.ts";

export interface VaultCrypto {
  seal(plaintext: Uint8Array, meta: { v: 1; id?: string; name: string; mime: "text/markdown" | "text/plain"; kind: "text" }): Promise<{ blob: Uint8Array; dekWrapped: string }>;
  /** Throws when the version does not open. */
  open(blob: Uint8Array, dekWrapped: string): Promise<{ meta: { v: number; id?: string; name: string; mime: string; kind: string }; plaintext: Uint8Array }>;
}

export interface SyncSession {
  /** Reads the signed-in account now. The engine holds the value for one public call. */
  capture(): unknown;
  /** Throws when the signed-in account moved since the capture. */
  assert(guard: unknown): void;
  /** False once the account key locked. */
  isUnlocked(): boolean;
}

/** The paths of the live notes of a vault as this device sees them. */
/** The live paths of a vault on this device. With `exceptId`, without that note. */
export type LivePaths = (vaultId: string, exceptId?: string) => Promise<readonly string[]>;

export interface CrossTabLocks {
  /** Runs `fn` while holding `name`: one callback at a time per name. */
  request<T>(name: string, fn: () => Promise<T>): Promise<T>;
}

export interface SyncEngineOptions {
  store: VaultStore;
  transport: VaultTransport;
  crypto: VaultCrypto;
  session: SyncSession;
  now?: () => number;            // default Date.now
  paths?: LivePaths;             // default: opens the current container of every live item and reads meta.name
  randomUuid?: () => string;     // default randomUuid()
  /** The locks of the tabs of one browser. Given together with lockScope, or not at all. */
  locks?: CrossTabLocks;
  /** The account: one lock name per account and vault. Used only with locks. */
  lockScope?: string;
}

export type SyncCode =
  | "ok"
  | "locked"
  | "account-changed"
  | "network"
  | "rate-limited"
  | "unauthorized"
  | "forbidden"
  | "vault-gone"
  | "bad-response"
  | "server-error"
  | "too-large"
  | "invalid-text"
  | "invalid-name"
  | "path-taken"
  | "path-rule7"
  | "not-found"
  | "vault-full"
  | "storage-limit"
  | "trash-full"
  | "unreadable"
  | "internal";

export interface SyncReport {
  code: SyncCode;
  pausedUntil: number | null;
  pulled: number;        // remote items that changed something
  merged: number;
  conflictCopies: number;
  refused: number;
  pushed: number;        // versions and deletes the server accepted
  skipped: number;       // pull items whose decision failed with an engine error; the cycle went on
}

export type SyncOutcome<T> = { ok: true; value: T } | { ok: false; code: SyncCode; pausedUntil?: number };

export interface SyncEngine {
  syncVaultList(): Promise<SyncOutcome<{ added: number; gone: number }>>;
  createVault(name: string | null): Promise<SyncOutcome<StoredVault>>;
  renameVault(vaultId: string, name: string | null): Promise<SyncOutcome<StoredVault>>;
  deleteVault(vaultId: string): Promise<SyncOutcome<null>>;
  syncVault(vaultId: string): Promise<SyncOutcome<SyncReport>>;
  pullVault(vaultId: string): Promise<SyncOutcome<SyncReport>>;
  pushVault(vaultId: string): Promise<SyncOutcome<SyncReport>>;
  createNote(vaultId: string, text: string): Promise<SyncOutcome<{ id: string }>>;
  /**
   * Saves a new version of the note. `writtenOn.text` is the text of the
   * version the save was written on: what the editor read before the user
   * typed (contract section 9, "The version a save was written on"). Without
   * it the save is written on the version the device holds.
   */
  saveNote(vaultId: string, id: string, text: string, writtenOn?: { text: string }): Promise<SyncOutcome<SaveResult>>;
  deleteNote(vaultId: string, id: string): Promise<SyncOutcome<{ trashEntryId: string | null }>>;
  restoreFromTrash(vaultId: string, entryId: string): Promise<SyncOutcome<RestoreResult>>;
  /**
   * Removes one trash copy for good (contract section 9: "The user can remove
   * trash copies for good"), also one that does not open. Nothing else changes:
   * the note, a delete that waits and the other copies stay as they are.
   * "not-found" when the vault has no such copy.
   */
  removeFromTrash(vaultId: string, entryId: string): Promise<SyncOutcome<null>>;
}

/** What a save did (contract section 9, "The version a save was written on"). */
export type SaveResult =
  | { kind: "saved"; count: number }
  | { kind: "already-there" }
  | { kind: "conflict-copy"; copyId: string };

/** What a restore from the trash did (contract section 9). */
export type RestoreResult =
  | { kind: "cancelled" }
  | { kind: "restored"; path: string }
  | { kind: "already-there" }
  | { kind: "conflict-copy"; copyId: string };

const TRASH_KEEP_MS = 30 * 24 * 60 * 60 * 1000;
/** Section 9, "Deletes": at most 1,000 trash copies and at most 1 GiB of trash in one vault. */
const MAX_TRASH_ITEMS = 1000;
const MAX_TRASH_BYTES = 1_073_741_824;
const PULL_PAGE = 200;
const MAX_ANSWERED = 128;
const MAX_PUSH_ATTEMPTS = 3;
/** r7 line 245: at most one conflict copy of the other versions of one id in a run, and at most ten in all. */
const MAX_COPIES_TOTAL = 10;
/** r7 line 245: at most 100 versions aside in one vault. */
const MAX_ASIDES = 100;
/** Contract section 9, "Deletes": the items one run asks for again because the trash could not take a copy. */
const MAX_REASK_PER_RUN = 100;
const utf8 = new TextDecoder("utf-8", { fatal: true });

/**
 * Contract r7, section 9: two versions are the same text when they are equal
 * line for line with the `dx-save-count` line left out.
 */
function linesWithoutSaveCount(text: string): string[] {
  const lines = text.split("\n");
  const found = findKeyLine(text, "dx-save-count");
  if (found !== null) lines.splice(found.line, 1);
  return lines;
}

function sameTextWithoutCount(a: string, b: string): boolean {
  const left = linesWithoutSaveCount(a);
  const right = linesWithoutSaveCount(b);
  return left.length === right.length && left.every((line, i) => line === right[i]);
}

/** A sync stop: the cycle ends, the call answers the code. */
class Stop extends Error {
  code: SyncCode;
  pausedUntil: number | undefined;
  constructor(code: SyncCode, pausedUntil?: number) {
    super(`sync stopped: ${code}`);
    this.code = code;
    this.pausedUntil = pausedUntil;
  }
}

class AccountMoved extends Error {}

type Check = () => void;

/**
 * The check of the public call that is running right now, for the few
 * functions that cannot take one as an argument (the injected `paths` has a
 * fixed signature). `run` saves and restores it, so interleaved calls keep
 * their own.
 */
let activeCheck: Check = () => {};

/**
 * Every open of a container goes through here: in the catch the guard is
 * checked first, so a lock is never read as "does not open".
 */
type OpenedContainer = Awaited<ReturnType<VaultCrypto["open"]>>;

async function openContainer(open: VaultCrypto["open"], blob: Uint8Array, dekWrapped: string): Promise<OpenedContainer> {
  try {
    return await open(blob, dekWrapped);
  } catch (error) {
    activeCheck();
    throw error;
  }
}

/**
 * Every seal of a container goes through here, with the same catch as
 * `openContainer`: the app's `sealItem` throws INVALID_STATE when the key
 * locks or the account moves while it works, and that must surface as
 * `locked` or `account-changed`, never as an "internal" error — and nothing
 * is committed after it.
 */
async function sealContainer(
  seal: VaultCrypto["seal"],
  plaintext: Uint8Array,
  meta: Parameters<VaultCrypto["seal"]>[1],
): Promise<Awaited<ReturnType<VaultCrypto["seal"]>>> {
  try {
    return await seal(plaintext, meta);
  } catch (error) {
    activeCheck();
    throw error;
  }
}

interface Report {
  pulled: number;
  merged: number;
  conflictCopies: number;
  refused: number;
  pushed: number;
  skipped: number;
}

/** What one remote version decided: the records to upsert, the ids to remove, the trash to add. */
interface Decision {
  records: StoredItem[];
  removedIds: string[];
  trash: TrashEntry[];
  /** The entry ids of trash entries to remove: the entries a dropped delete made (contract section 9). */
  removedTrash: string[];
  changed: boolean;
  /** The id of a conflict copy made by this decision, when one was made. */
  copyId: string | null;
  refused: number;
  /** U2 (ruling of 22 Dec 2026): the road stopped — a pending of this device does not open. */
  unreadableStop?: boolean;
  /** Section 9: the road stopped — the trash cannot take the copy the rule needs. */
  trashFullStop?: boolean;
  /** The record of the note the version came for, and that record before the version was decided. */
  note?: { record: StoredItem; before: StoredItem };
}

function emptyDecision(): Decision {
  return { records: [], removedIds: [], trash: [], removedTrash: [], changed: false, copyId: null, refused: 0 };
}

/** Section 9, "Deletes": the change was not carried out, so the client asks for the item again. */
function changeWaits(decision: Decision): boolean {
  return decision.trashFullStop === true || decision.unreadableStop === true;
}

/** Section 9, "Deletes": a change or a delete was not carried out, and the note is marked with the reason. */
const isWaitMark = (mark: SyncMark): boolean => mark === "trash-full" || mark === "unreadable";

function blankReport(): Report {
  return { pulled: 0, merged: 0, conflictCopies: 0, refused: 0, pushed: 0, skipped: 0 };
}

export function createSyncEngine(options: SyncEngineOptions): SyncEngine {
  const store = options.store;
  const transport = options.transport;
  const crypto = options.crypto;
  const session = options.session;
  const now = options.now ?? Date.now;
  const newId = options.randomUuid ?? randomUuid;
  const locks = options.locks;
  const lockScope = options.lockScope;

  // --- small helpers -------------------------------------------------------

  function copyBytes(bytes: Uint8Array): Uint8Array {
    return new Uint8Array(bytes);
  }

  async function sha256hex(check: Check, bytes: Uint8Array): Promise<string> {
    const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes as unknown as ArrayBuffer);
    check();
    return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  }

  function decodeUtf8(bytes: Uint8Array): string {
    return utf8.decode(bytes);
  }

  type ServerState = NonNullable<StoredItem["server"]>;

  function remoteMeta(remote: ItemDto): ServerState {
    return { revision: remote.revision, seq: remote.seq, deleted: remote.deleted, updatedAt: remote.updated_at };
  }

  function metaOf(meta: ItemMetaDto): ServerState {
    return { revision: meta.revision, seq: meta.seq, deleted: meta.deleted, updatedAt: meta.updated_at };
  }

  function freshRecord(vaultId: string, id: string): StoredItem {
    return {
      vaultId,
      id,
      server: null,
      base: null,
      highestCount: null,
      highestCountDigest: null,
      pending: null,
      copiesMade: 0,
      pendingDelete: null,
      aside: null,
      marks: [],
      answered: [],
      updatedAt: now(),
    };
  }

  function addMark(record: StoredItem, mark: SyncMark): void {
    if (!record.marks.includes(mark)) record.marks.push(mark);
  }

  /**
   * The marks a note keeps when the user saves it. A save answers every mark
   * but one: a change from the server that was not carried out still waits
   * after it, so the note still says why.
   */
  function marksAfterSave(vault: StoredVault, record: StoredItem): SyncMark[] {
    return (vault.reAsk ?? []).includes(record.id) ? record.marks.filter(isWaitMark) : [];
  }

  /** The marks that say why a change of the note waited for the server. */
  const WAIT_MARKS: readonly SyncMark[] = ["trash-full", "unreadable"];
  /**
   * The marks that say why what the device holds is not on the server. They
   * are answered when the note is on the server again, like they are answered
   * by a save of the user.
   */
  const NOT_PUSHED_MARKS: readonly SyncMark[] = ["vault-full", "storage-limit", "not-synced", "push-stopped", "server-refused", "too-large"];

  /**
   * Nothing waits for this note any more, and what it holds is on the server:
   * the marks that said why not go. The mark of a last synced version that
   * still does not open stays.
   */
  function dropWaitMarks(record: StoredItem, opens = true): void {
    record.marks = record.marks.filter(
      (mark) => (mark === "unreadable" && !opens) || (!WAIT_MARKS.includes(mark) && !NOT_PUSHED_MARKS.includes(mark)),
    );
  }

  /**
   * The change that waited for this note is carried out, or the server has a
   * refused version in its place: the marks that said why it waited go in the
   * same commit. A delete of the user that still waits keeps its mark, and so
   * does a note that holds a container that does not open.
   */
  async function waitIsOver(check: Check, decision: Decision): Promise<void> {
    const record = decision.note?.record;
    if (record === undefined || changeWaits(decision) || record.pendingDelete !== null) return;
    if (!record.marks.some(isWaitMark)) return;
    let opens = true;
    for (const held of [record.base, record.pending]) if (held !== null && (await saveCountOf(check, record.id, held)) === null) opens = false;
    dropWaitMarks(record, opens);
    if (!decision.records.includes(record)) decision.records.push(record);
  }

  function keyLineValue(raw: string): string {
    const colon = raw.indexOf(":");
    let value = raw.slice(colon + 1).trim();
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    return value;
  }

  /** The meta of the note text's own front matter path, with the item's id (r7 section 3). */
  function noteMeta(text: string, id: string): { v: 1; id: string; name: string; mime: "text/markdown"; kind: "text" } {
    const line = findKeyLine(text, "path");
    return { v: 1, id, name: line === null ? "" : keyLineValue(line.raw), mime: "text/markdown", kind: "text" };
  }

  async function sealNoteText(text: string, id: string): Promise<{ blob: Uint8Array; dekWrapped: string }> {
    return sealContainer(crypto.seal, utf8Encode(text), noteMeta(text, id));
  }

  /** The count written in a container's text, 0 when it cannot be read. */
  async function countOfContainer(check: Check, blob: Uint8Array, dekWrapped: string): Promise<number> {
    const opened = await openContainer(crypto.open, blob, dekWrapped);
    check();
    const text = decodeUtf8(opened.plaintext);
    const line = findKeyLine(text, "dx-save-count");
    if (line === null) return 0;
    const raw = line.raw.slice(line.raw.indexOf(":") + 1).trim();
    const value = Number(raw);
    return Number.isSafeInteger(value) && value >= 0 ? value : 0;
  }

  /** The record as it is now, to give back when a road stops. The bytes are shared: no road changes them in place. */
  function snapshotOf(record: StoredItem): StoredItem {
    return { ...record, marks: [...record.marks], answered: [...record.answered] };
  }

  /** The record is what it was, in the same object: a road goes on with the record it was given. */
  function putBack(record: StoredItem, before: StoredItem): void {
    for (const key of Object.keys(record)) delete (record as unknown as Record<string, unknown>)[key];
    Object.assign(record, snapshotOf(before));
  }

  /** Section 9: "The device keeps what it holds and marks the note": the trash is full, or unreadable. */
  function giveBack(record: StoredItem, before: StoredItem, mark: "trash-full" | "unreadable" = "trash-full"): void {
    putBack(record, before);
    addMark(record, mark);
    record.updatedAt = now();
  }

  /**
   * Section 9, "Deletes": the room a trash copy needs. The bound is at most
   * 1,000 copies and at most 1 GiB in one vault, counted over the store and
   * over the entries this decision made already. False when the copy cannot
   * be added: the rule that needs it is then not carried out. `listed` is
   * the list of the store, when the caller has read it just now.
   */
  async function trashHasRoom(check: Check, vaultId: string, madeHere: TrashEntry[], incomingCount: number, incomingBytes: number, listed?: TrashInfo[]): Promise<boolean> {
    const stored = listed ?? (await store.listTrashInfo(vaultId));
    check();
    // An entry made here can take the place of a stored one (a waiting delete's, when its tombstone comes).
    const kept = stored.filter((one) => !madeHere.some((made) => made.entryId === one.entryId));
    if (kept.length + madeHere.length + incomingCount > MAX_TRASH_ITEMS) return false;
    let bytes = incomingBytes;
    for (const one of kept) bytes += one.size;
    for (const one of madeHere) bytes += one.blob.byteLength;
    return bytes <= MAX_TRASH_BYTES;
  }

  /**
   * Section 9: the stop when the trash cannot take a copy. The rule is not
   * carried out (no copy and no push), the device keeps what it holds, and
   * the note is marked: the trash is full. The decision commits only the
   * mark: a road can stop after it changed the record, so applyRemote gives
   * the record back as it was. The revision is not counted and the item is
   * asked for again in the next run. One mark for three causes: the trash is
   * full, the write failed, or the container is over the size limit of
   * section 3.
   */
  function trashFullStop(record: StoredItem, decision: Decision): Decision {
    addMark(record, "trash-full");
    record.updatedAt = now();
    decision.records = [record];
    decision.removedIds = [];
    decision.trash = [];
    decision.removedTrash = [];
    decision.changed = true;
    decision.copyId = null;
    decision.trashFullStop = true;
    return decision;
  }

  /**
   * The save count of a container of this device, or null when it does not
   * open or has no save count in the form section 9 gives: such a container
   * is never a trash copy.
   */
  async function saveCountOf(check: Check, itemId: string, container: { blob: Uint8Array; dekWrapped: string | null }): Promise<number | null> {
    if (container.dekWrapped === null || container.dekWrapped === "") return null;
    try {
      const opened = await openContainer(crypto.open, container.blob, container.dekWrapped);
      check();
      const read = readNote(opened.plaintext, itemId);
      return read.ok && read.saveCount !== null && read.saveCount.ok ? read.saveCount.value : null;
    } catch (error) {
      if (error instanceof Stop || error instanceof AccountMoved) throw error;
      check(); // a lock is never "unreadable"
      return null;
    }
  }

  /**
   * The record to write, without the damage of a wrong read. A write puts the
   * whole record back, with the containers as they were read, and a disk can
   * give a wrong byte without an error. So a container that is not as on the
   * disk, and that does not open, is not written: the one on the disk stays.
   * It is the same container when it has the same data key (every container
   * is sealed with one of its own) or the same bytes. One that opens is
   * written: a good trash copy heals a damaged version that way. When neither
   * opens, an open can have failed just now. The one on the disk stays then,
   * and the next run can heal it. Only a write that removes the trash copy the
   * good container came from is not carried out.
   */
  async function asOnDisk(check: Check, record: StoredItem, removedTrash: string[]): Promise<StoredItem> {
    if (record.base === null && record.pending === null && record.aside === null) return record;
    let held: StoredItem | null = null;
    try {
      held = await store.getItem(record.vaultId, record.id);
    } catch (error) {
      check();
      // Nothing to compare with, so only containers that open are written. When
      // one does not, the write is not carried out: the disk can hold a good one.
      for (const one of [record.base, record.pending, record.aside]) if (one !== null && (await saveCountOf(check, record.id, one)) === null) throw error;
      return record;
    }
    if (held === null) return record;
    const good = async <T extends { blob: Uint8Array; dekWrapped: string | null }>(read: T | null, there: T | null): Promise<T | null> => {
      if (read === null || there === null) return read;
      const sameKey = read.dekWrapped === there.dekWrapped;
      if (sameKey === sameBytes(read.blob, there.blob)) return read; // as on the disk, or another container
      if ((await saveCountOf(check, record.id, read)) !== null) return read;
      if ((await saveCountOf(check, record.id, there)) === null) {
        for (const entryId of removedTrash) {
          const copy = await store.getTrash(record.vaultId, entryId);
          check();
          if (copy !== null && sameContainer(copy, read)) throw new Stop("internal");
        }
      }
      return { ...read, blob: there.blob, dekWrapped: there.dekWrapped };
    };
    return {
      ...record,
      base: await good(record.base, held.base),
      pending: await good(record.pending, held.pending),
      aside: await good(record.aside, held.aside),
    };
  }

  function sameBytes(one: Uint8Array, other: Uint8Array): boolean {
    if (one.byteLength !== other.byteLength) return false;
    for (let i = 0; i < one.byteLength; i += 1) if (one[i] !== other[i]) return false;
    return true;
  }

  /** Every container is sealed with a data key of its own, so one of the two says that it is the same one. */
  function sameContainer(one: { blob: Uint8Array; dekWrapped: string | null }, other: { blob: Uint8Array; dekWrapped: string | null }): boolean {
    return one.dekWrapped === other.dekWrapped || sameBytes(one.blob, other.blob);
  }

  /**
   * Every write of notes goes through here. The check of the call runs right
   * before the write, so nothing is written after a lock or for another account.
   */
  async function commit(check: Check, change: VaultCommit): Promise<void> {
    const items: StoredItem[] = [];
    for (const item of change.items ?? []) items.push(await asOnDisk(check, item, change.removedTrash ?? []));
    check();
    await store.commit(change.items === undefined ? change : { ...change, items });
  }

  /** True when one of these trash copies of a note does not open. */
  async function holdsUnreadable(check: Check, itemId: string, entries: TrashEntry[]): Promise<boolean> {
    for (const entry of entries) if ((await saveCountOf(check, itemId, entry)) === null) return true;
    return false;
  }

  /**
   * r7a: the trash copy that the roads of section 9 make when a container
   * leaves the note (lines 244, 251, 261 and 270). It opens and its save
   * count is read (line 257: "Every trash copy opens and has a save count in
   * the form section 9 gives"); it carries the SHA-256 of its blob and, for
   * a version kept aside, the label "kept-aside". A rule sends nothing to
   * the trash when a copy of that container is in the trash already
   * (line 257): the check is the digest for the same item, over the store
   * and over the entries this decision made already; `thereId` is the entry
   * that holds it. An entry that does not open is no copy, whatever its digest
   * says: the good container takes its place under the same entryId, so the
   * place is there also when the trash is full. "unreadable" makes no entry:
   * the caller decides what that means for its rule.
   */
  async function trashContainerCopy(
    check: Check,
    vaultId: string,
    itemId: string,
    container: { blob: Uint8Array; dekWrapped: string | null },
    opts: { tombstoneRevision?: number | null; label?: "kept-aside" },
    madeHere: TrashEntry[],
  ): Promise<{ entry: TrashEntry | null; where: "made" | "already-there" | "unreadable" | "trash-full"; thereId?: string }> {
    const dekWrapped = container.dekWrapped;
    const count = await saveCountOf(check, itemId, container);
    if (dekWrapped === null || count === null) return { entry: null, where: "unreadable" };
    const digest = await sha256hex(check, container.blob);
    const sameCopy = (entry: TrashEntry | TrashInfo): boolean => entry.itemId === itemId && entry.digest !== undefined && entry.digest === digest;
    const stored = await store.listTrashInfo(vaultId);
    check();
    const madeAlready = madeHere.find(sameCopy); // made from a container that opens
    if (madeAlready !== undefined) return { entry: null, where: "already-there", thereId: madeAlready.entryId };
    const there = stored.filter(sameCopy);
    for (const one of there) {
      const copy = await store.getTrash(vaultId, one.entryId);
      check();
      if (copy !== null && (await saveCountOf(check, itemId, copy)) !== null) return { entry: null, where: "already-there", thereId: one.entryId };
    }
    const damaged = there[0];
    // Section 9: no container over the size limit of section 3 is kept in the
    // trash, and the bound of 1,000 copies and 1 GiB holds. When the copy
    // cannot be added, the rule that needs it is not carried out.
    if (container.blob.byteLength > MAX_CONTAINER_BYTES) return { entry: null, where: "trash-full" };
    const label = opts.label ?? damaged?.label;
    const entry: TrashEntry = {
      entryId: damaged?.entryId ?? newId(),
      vaultId,
      itemId,
      blob: copyBytes(container.blob),
      dekWrapped,
      count,
      deletedAt: now(),
      tombstoneRevision: opts.tombstoneRevision ?? damaged?.tombstoneRevision ?? null,
      digest,
      ...(label !== undefined ? { label } : {}),
    };
    if (!(await trashHasRoom(check, vaultId, [...madeHere, entry], 0, 0, stored))) return { entry: null, where: "trash-full" };
    return { entry, where: "made" };
  }

  /**
   * The checks a container must pass before its version can be taken as the
   * note: it opens; the meta has v 1, a markdown mime and kind text; the
   * text is UTF-8; the save count is in the form section 9 gives. The `id`
   * is the id the note's own checks use; the meta's id is returned, not
   * compared — the road that compares it decides (applyLive's B1 sends a
   * meta of another id to "a container of another note", not to the refuse
   * road).
   */
  async function containerPassesChecks(check: Check, id: string, blob: Uint8Array, dekWrapped: string | null): Promise<{ ok: true; metaId?: string } | { ok: false }> {
    if (dekWrapped === null || dekWrapped === "") return { ok: false }; // no key: it cannot open
    // Section 3's size limit: a container over it is refused wherever it
    // would be stored — never taken as the note, never kept aside (the low
    // of 22 Dec: an 11 MiB garbage container and a 51 MiB one were kept).
    if (blob.byteLength > MAX_CONTAINER_BYTES) return { ok: false };
    let opened: OpenedContainer;
    try {
      opened = await openContainer(crypto.open, blob, dekWrapped);
      check();
    } catch (error) {
      if (error instanceof Stop || error instanceof AccountMoved) throw error;
      return { ok: false };
    }
    if (opened.meta.v !== 1 || !isMarkdownMime(opened.meta.mime) || opened.meta.kind !== "text") return { ok: false };
    try {
      decodeUtf8(opened.plaintext);
    } catch {
      return { ok: false };
    }
    const read = readNote(opened.plaintext, id);
    if (!read.ok || read.saveCount === null || !read.saveCount.ok) return { ok: false };
    return { ok: true, metaId: opened.meta.id };
  }

  /**
   * r7a-1: the door of a version kept aside — the checks a version from the
   * server must pass before it is taken as the note (applyLive's B1, with
   * the record's id in place of the remote id; line 251: "One that is
   * refused never goes to the trash"): the checks of containerPassesChecks,
   * and the id in the meta is the id given.
   */
  async function versionPassesDoor(check: Check, itemId: string, blob: Uint8Array, dekWrapped: string | null): Promise<boolean> {
    const passed = await containerPassesChecks(check, itemId, blob, dekWrapped);
    return passed.ok && passed.metaId === itemId;
  }

  /**
   * r7a line 251: a version kept aside that makes room — another version of
   * the same id is kept aside in its place, or the vault's cap of 100 evicts
   * the oldest — goes to the trash, marked "kept-aside", when it passes the
   * door of B1 (versionPassesDoor). One that is refused never goes to the
   * trash (line 257), and one that does not open cannot: either way it is
   * not kept any more, and the note is marked: a version kept aside was
   * refused and is gone. A mark that was there stays.
   */
  async function asideMakesRoom(check: Check, vaultId: string, record: StoredItem, trash: TrashEntry[], trashTakes = true): Promise<boolean> {
    if (record.aside === null) return true;
    if (!(await versionPassesDoor(check, record.id, record.aside.blob, record.aside.dekWrapped))) {
      // Only a version that is refused on the disk too is dropped: this read
      // can have a wrong byte. When the disk cannot be read, nothing is cleared.
      let onDisk: StoredItem["aside"];
      try {
        onDisk = (await store.getItem(vaultId, record.id))?.aside ?? null;
      } catch {
        check();
        return false;
      }
      check();
      const good = onDisk !== null && sameContainer(onDisk, record.aside) && (await versionPassesDoor(check, record.id, onDisk.blob, onDisk.dekWrapped));
      if (!good) {
        addMark(record, "aside-refused-gone");
        return true;
      }
      record.aside = onDisk;
    }
    const aside = record.aside;
    if (aside === null) return true;
    const trashed = await trashContainerCopy(check, vaultId, record.id, { blob: aside.blob, dekWrapped: aside.dekWrapped }, { label: "kept-aside" }, trash);
    check();
    // The clearing rule is not carried out (section 9). "unreadable" is a read
    // that failed just now: the version passed the door above.
    if (trashed.where === "trash-full" || trashed.where === "unreadable" || (trashed.entry !== null && !trashTakes)) return false;
    if (trashed.entry !== null) trash.push(trashed.entry);
    return true;
  }

  /** The current container of a record: the pending, else the base when the server state is live. */
  function currentContainer(record: StoredItem): { blob: Uint8Array; dekWrapped: string } | null {
    if (record.pending !== null) return record.pending;
    if (record.base !== null && record.server !== null && !record.server.deleted) return record.base;
    return null;
  }

  /** The paths of the live notes as this device sees them (the engine's default). */
  async function defaultPaths(vaultId: string, exceptId?: string): Promise<string[]> {
    const items = await store.listItems(vaultId);
    activeCheck();
    const out: string[] = [];
    for (const item of items) {
      if (item.pendingDelete !== null) continue;
      if (exceptId !== undefined && item.id === exceptId) continue;
      const current = currentContainer(item);
      if (current === null) continue;
      try {
        const opened = await openContainer(crypto.open, current.blob, current.dekWrapped);
        activeCheck();
        out.push(opened.meta.name);
      } catch (error) {
        activeCheck(); // a lock is never "no path"
        if (error instanceof Stop || error instanceof AccountMoved) throw error;
        // a live note whose container does not open contributes no path
      }
    }
    return out;
  }

  const pathsOf: LivePaths = options.paths ?? defaultPaths;

  /**
   * r6 1.7: the path of a restore, or of an edit made after a delete. Both
   * write a version without a save, so they skip the save's path rules. Rule 6
   * with the live paths of this device, without the note itself: a path another
   * live note has gets the next free one. Null when the text has no valid path.
   */
  async function pathAwayFromOthers(check: Check, vaultId: string, itemId: string, text: string): Promise<string | null> {
    const read = readNote(utf8Encode(text), itemId, {});
    if (!read.ok || read.frontMatter === null) return null;
    const pathValue = modelValue(read.frontMatter, "path");
    if (pathValue === undefined || pathValue.kind !== "string" || !isValidPath(pathValue.value).valid) return null;
    const live = await pathsOf(vaultId, itemId);
    check();
    if (!live.some((one) => samePath(one, pathValue.value))) return text;
    return setPathLine(text, nextFreePath(pathValue.value, live));
  }

  function isValidVaultName(name: string): boolean {
    if (!isNfc(name)) return false;
    const codePoints = [...name].length;
    if (codePoints < 1 || codePoints > 100) return false;
    if (name.includes("\n") || name.includes("\r")) return false;
    if (/[\p{Cc}\p{Cf}]/u.test(name)) return false;
    if (hasWhitespaceEnds(name)) return false;
    return true;
  }

  // --- call frame ----------------------------------------------------------

  /**
   * One public call of the engine: the guard comes in captured. A queued call
   * captured it when it was made, and the check runs first when its wait ends.
   */
  async function run<T>(guard: unknown, fn: (check: Check) => Promise<T>): Promise<SyncOutcome<T>> {
    const check: Check = () => {
      try {
        session.assert(guard);
      } catch {
        throw new AccountMoved();
      }
      if (!session.isUnlocked()) throw new Stop("locked");
    };
    const previousCheck = activeCheck;
    activeCheck = check;
    try {
      check();
      return { ok: true, value: await fn(check) };
    } catch (error) {
      // No activeCheck() here: the error came from a place that checked, and
      // re-checking would throw a fresh Stop over the real answer.
      if (error instanceof Stop) {
        return error.pausedUntil !== undefined
          ? { ok: false, code: error.code, pausedUntil: error.pausedUntil }
          : { ok: false, code: error.code };
      }
      if (error instanceof AccountMoved) return { ok: false, code: "account-changed" };
      return { ok: false, code: "internal" };
    } finally {
      // Only the call that owns the guard restores it: when calls of
      // different vaults overlap in one tab, the first one to end must not
      // take the second one's guard away (the low of 22 Dec: a lock then
      // surfaces as an internal error and a healthy note is marked
      // unreadable).
      if (activeCheck === check) activeCheck = previousCheck;
    }
  }

  async function checkPaused(): Promise<void> {
    const meta = await store.getSyncMeta();
    if (meta !== null && meta.pausedUntil !== null && meta.pausedUntil > now()) {
      throw new Stop("rate-limited", meta.pausedUntil);
    }
  }

  async function stopRateLimited(refusal: Extract<Refusal, { code: "rate_limited" }>): Promise<never> {
    const pausedUntil = now() + refusal.retry_after * 1000;
    await store.putSyncMeta({ pausedUntil } satisfies SyncMeta);
    throw new Stop("rate-limited", pausedUntil);
  }

  async function markVaultGone(check: Check, vaultId: string): Promise<void> {
    const vaults = await store.listVaults();
    check();
    const known = vaults.find((one) => one.id === vaultId);
    if (known !== undefined) await store.putVaults([{ ...known, goneOnServer: true }]);
    check();
  }

  /** The cycle-stopping refusals, mapped to codes. The refusals with their own handling never reach this. */
  async function stopForRefusal(check: Check, refusal: Refusal, vaultId?: string): Promise<never> {
    switch (refusal.code) {
      case "network": throw new Stop("network");
      case "unauthorized": throw new Stop("unauthorized");
      case "forbidden": throw new Stop("forbidden");
      case "bad_response": throw new Stop("bad-response");
      // A 400 refused the request as malformed. On a pull road this ends the
      // run with the cursor where it was; a write road answers its branch
      // before it ever reaches here (section 9, "Other answers of the API").
      case "bad_request": throw new Stop("bad-response");
      case "server_error": throw new Stop("server-error");
      case "vault_not_found":
        if (vaultId !== undefined) await markVaultGone(check, vaultId);
        check();
        throw new Stop("vault-gone");
      case "rate_limited":
        await stopRateLimited(refusal);
        throw new Stop("rate-limited"); // stopRateLimited always throws
      default: throw new Stop("internal");
    }
  }

  async function requireVault(check: Check, vaultId: string): Promise<StoredVault> {
    const vaults = await store.listVaults();
    check();
    const vault = vaults.find((one) => one.id === vaultId);
    if (vault === undefined) throw new Stop("not-found");
    return vault;
  }

  /**
   * The commit of what versions from the server decided. `finish` adds what
   * belongs in the same commit (the cursor, the waiting ids) and gets the ids
   * whose change was not carried out.
   *
   * Section 9, "Deletes": a write that fails is one of the three causes of
   * "the trash is full". So when a commit that carries a trash copy fails,
   * every rule in it that needs a trash copy is carried out in no part: its
   * note is given back as it was and marked, its change waits, and the rest is
   * written without a trash copy. When that write fails too, the call ends as
   * for any store that does not write.
   */
  async function commitDecisions(
    check: Check,
    vaultId: string,
    decisions: Decision[],
    report: Report,
    finish: (change: VaultCommit, waits: string[]) => void,
  ): Promise<void> {
    let stoppedByCap: Decision[] = [];
    const build = async (trashTakes: boolean): Promise<VaultCommit> => {
      const change: VaultCommit = { vaultId };
      const capped = await capAsides(check, vaultId, decisions.flatMap((one) => one.records), decisions.flatMap((one) => one.trash), trashTakes);
      stoppedByCap = decisions.filter((one) => one.note !== undefined && !changeWaits(one) && capped.stoppedIds.includes(one.note.record.id));
      for (const one of stoppedByCap) one.trashFullStop = true;
      const removedIds = decisions.flatMap((one) => one.removedIds);
      // A rule that is not carried out takes nothing out of the trash either.
      const removedTrash = decisions.flatMap((one) => (changeWaits(one) ? [] : one.removedTrash));
      if (capped.records.length > 0) change.items = capped.records;
      if (removedIds.length > 0) change.removedItems = removedIds;
      if (capped.trash.length > 0) change.trash = capped.trash;
      if (removedTrash.length > 0) change.removedTrash = removedTrash;
      finish(change, decisions.filter(changeWaits).flatMap((one) => (one.note === undefined ? [] : [one.note.record.id])));
      return change;
    };
    // The cap changes the records it is given, so a second build starts from these.
    const decided = decisions.flatMap((one) => one.records).map((record) => ({ record, as: snapshotOf(record) }));
    const change = await build(true);
    try {
      await commit(check, change);
    } catch (error) {
      check();
      if (change.trash === undefined) throw error;
      for (const one of decided) putBack(one.record, one.as);
      for (const one of stoppedByCap) one.trashFullStop = false; // the second build decides again
      for (const one of decisions) {
        if (one.trash.length === 0 || one.note === undefined) continue;
        if (one.copyId !== null) report.conflictCopies -= 1; // the copy is not made
        giveBack(one.note.record, one.note.before);
        trashFullStop(one.note.record, one);
      }
      await commit(check, await build(false));
    }
    check();
  }

  /**
   * The commit of one decision of the push half. Section 9: a change that is
   * not carried out is asked for again in every run, wherever the device
   * learned of it, so its id waits from this same commit on.
   */
  async function writeDecision(check: Check, vaultId: string, decision: Decision, report: Report): Promise<void> {
    const waiting = (await requireVault(check, vaultId)).reAsk ?? [];
    check();
    await commitDecisions(check, vaultId, [decision], report, (change, waits) => {
      const added = waits.filter((id) => !waiting.includes(id));
      if (added.length > 0) change.reAsk = [...waiting, ...added];
    });
  }

  /**
   * The server said it has no such item, and the record leaves this device:
   * no change is left to carry out, so the id waits no more. For the commit
   * that removes the record.
   */
  async function waitEnds(check: Check, vaultId: string, id: string): Promise<Pick<VaultCommit, "reAsk">> {
    const waiting = (await requireVault(check, vaultId)).reAsk ?? [];
    check();
    return waiting.includes(id) ? { reAsk: waiting.filter((one) => one !== id) } : {};
  }

  /**
   * r7 line 245: at most 100 versions aside in one vault. Run where a commit
   * writes asides: when the vault would then hold more than 100 records with
   * an aside, the ones kept first (the smallest keptAt; the smaller id breaks a
   * tie) lose their aside, until 100 are left. Their marks stay. The state of this run's records that
   * the commit carries is overlayed on the store's, so asides kept in the same
   * run count too.
   * r7a line 251: the one that makes room goes to the trash, marked
   * "kept-aside", when it passes the door of B1; one that is refused never
   * goes to the trash: it is not kept any more and the note is marked
   * aside-refused-gone.
   * `stoppedIds` are the ids whose change was not carried out, because the
   * trash could not take the one that makes room: those changes wait (section 9).
   * `trashTakes` is false when a write of a trash copy failed just now.
   */
  async function capAsides(check: Check, vaultId: string, records: StoredItem[], trashSoFar: TrashEntry[], trashTakes: boolean): Promise<{ records: StoredItem[]; trash: TrashEntry[]; stoppedIds: string[] }> {
    const holding: { id: string; keptAt: number; record: StoredItem | null }[] = [];
    const byId = new Map<string, StoredItem>();
    for (const item of records) byId.set(item.id, item);
    const stored = await store.listItems(vaultId);
    check();
    for (const item of stored) {
      if (byId.has(item.id)) continue;
      if (item.aside !== null) holding.push({ id: item.id, keptAt: item.aside.keptAt ?? 0, record: null });
    }
    for (const item of byId.values()) {
      if (item.aside !== null) holding.push({ id: item.id, keptAt: item.aside.keptAt ?? 0, record: item });
    }
    const stoppedIds: string[] = [];
    if (holding.length <= MAX_ASIDES) return { records, trash: trashSoFar, stoppedIds };
    holding.sort((a, b) => (a.keptAt !== b.keptAt ? a.keptAt - b.keptAt : a.id < b.id ? -1 : 1));
    const all = [...records];
    // The entries made so far in this commit count for line 257's check too.
    let trash: TrashEntry[] = [...trashSoFar];
    let tooMany = holding.length - MAX_ASIDES;
    for (let at = 0; tooMany > 0 && at < holding.length;) {
      const loser = holding[at].record ?? stored.find((one) => one.id === holding[at].id);
      if (loser === undefined || loser.aside === null) {
        at += 1; // its new version was given back below
        continue;
      }
      if (await asideMakesRoom(check, vaultId, loser, trash, trashTakes)) {
        check();
        loser.aside = null;
        if (holding[at].record === null) {
          loser.updatedAt = now();
          all.push(loser);
        }
        at += 1;
        tooMany -= 1;
        continue;
      }
      // Section 9: when the trash cannot take the copy of the one that makes
      // room, the swap is not carried out at all: the one kept aside stays, the
      // new version is not kept aside, and nothing is saved or pushed for it.
      // The note whose aside is new in this commit is given back as the store
      // holds it, marked: the trash is full, and none of its copies is written.
      const storedOf = (id: string): StoredItem | undefined => stored.find((one) => one.id === id);
      let newest: StoredItem | null = null;
      for (const item of records) {
        if (item.aside === null || (storedOf(item.id)?.aside ?? null) !== null) continue; // it held one before: not the one that is too many
        if (newest === null || (item.aside.keptAt ?? 0) >= (newest.aside?.keptAt ?? 0)) newest = item;
      }
      if (newest === null) break;
      const id = newest.id;
      giveBack(newest, storedOf(id) ?? freshRecord(vaultId, id));
      trash = trash.filter((entry) => entry.itemId !== id);
      stoppedIds.push(id);
      tooMany -= 1;
    }
    return { records: all, trash, stoppedIds };
  }

  /**
   * The trash entries a waiting delete made (contract section 9): the one of
   * the text the user saw, and the one of the last synced version when that
   * text was an edit. An entry the user removed, or that was purged, is not
   * in the answer.
   */
  async function waitingDeleteEntries(check: Check, vaultId: string, pendingDelete: NonNullable<StoredItem["pendingDelete"]>): Promise<TrashEntry[]> {
    const entries: TrashEntry[] = [];
    for (const id of [pendingDelete.trashEntryId, pendingDelete.baseEntryId]) {
      if (id === undefined) continue;
      const entry = await store.getTrash(vaultId, id);
      check();
      if (entry !== null) entries.push(entry);
    }
    return entries;
  }

  /**
   * The last synced version of a note, when the container the note holds does
   * not open any more and a trash copy of that same container does: the note
   * holds the good one again. A copy is of the same container when the waiting
   * delete made it of the last synced version, or when it has the same data
   * key or the same bytes (every container is sealed with a data key of its
   * own). Changes only the record it is given; true when the last synced
   * version opens, or when the note holds none.
   */
  async function baseOpens(check: Check, vaultId: string, record: StoredItem): Promise<boolean> {
    const base = record.base;
    if (base === null || (await saveCountOf(check, record.id, base)) !== null) return true;
    const waiting = record.pendingDelete;
    const ofDelete = waiting?.ofPending === true ? waiting.baseEntryId : waiting?.trashEntryId;
    const digest = await sha256hex(check, base.blob);
    const entries = await store.listTrashInfo(vaultId);
    check();
    for (const one of entries) {
      if (one.itemId !== record.id) continue;
      if (one.entryId !== ofDelete && one.dekWrapped !== base.dekWrapped && one.digest !== digest) continue;
      const copy = await store.getTrash(vaultId, one.entryId);
      check();
      if (copy === null || (await saveCountOf(check, record.id, copy)) === null) continue;
      record.base = { blob: copy.blob, dekWrapped: copy.dekWrapped };
      return true;
    }
    return false;
  }

  /**
   * The trash copy of the last synced version, for a delete. Null when a copy
   * of that container is in the trash already. Section 9: a container that
   * does not open never goes there, so a delete that needs it is not carried
   * out.
   */
  async function baseCopyForDelete(check: Check, vaultId: string, record: StoredItem, base: { blob: Uint8Array; dekWrapped: string }, madeHere: TrashEntry[]): Promise<TrashEntry | null | "trash-full" | "unreadable"> {
    const copy = await trashContainerCopy(check, vaultId, record.id, base, {}, madeHere);
    check();
    if (copy.where === "trash-full" || copy.where === "unreadable") return copy.where;
    return copy.entry;
  }

  /**
   * The trash copy of the text the user sees, for a delete. Section 9: when
   * the trash cannot take it (it is full, or the container is over the size
   * limit) the delete is refused and nothing changes.
   */
  async function shownCopyForDelete(check: Check, vaultId: string, record: StoredItem, container: { blob: Uint8Array; dekWrapped: string }): Promise<{ entryId: string; trash: TrashEntry[] }> {
    const copy = await trashContainerCopy(check, vaultId, record.id, container, {}, []);
    check();
    if (copy.where === "trash-full") throw new Stop("trash-full");
    if (copy.entry !== null) return { entryId: copy.entry.entryId, trash: [copy.entry] };
    if (copy.thereId !== undefined) return { entryId: copy.thereId, trash: [] };
    return refuseUnreadableDelete(check, vaultId, record);
  }

  /**
   * Section 9: a container of this device that does not open "stays on the
   * device as a version that is not pushed, and the note is marked:
   * unreadable"; the delete that would have sent it to the trash is not
   * carried out.
   */
  async function refuseUnreadableDelete(check: Check, vaultId: string, record: StoredItem): Promise<never> {
    addMark(record, "unreadable");
    record.updatedAt = now();
    await commit(check, { vaultId, items: [record] });
    check();
    throw new Stop("unreadable");
  }

  /**
   * True when a waiting delete did not write the trash copy of the version
   * this device synced last. Deletes stored by an older app are so: the first
   * shape made no trash entry at all, and a later one made only the entry of
   * the edit.
   */
  function deleteLacksBaseCopy(record: StoredItem): record is StoredItem & { base: NonNullable<StoredItem["base"]>; pendingDelete: NonNullable<StoredItem["pendingDelete"]> } {
    const waiting = record.pendingDelete;
    if (waiting === null || record.base === null) return false;
    return waiting.trashEntryId === undefined || (waiting.ofPending === true && waiting.baseEntryId === undefined);
  }

  /**
   * Section 9, "Deletes": a delete that meets a changed version is dropped,
   * and the note is marked. The trash copy of the last synced version stays.
   * An edit that was not pushed when the user deleted is a live text again:
   * it is the pending of the note, its trash copy is removed again, and the
   * three rules of "Conflicts" hold for it.
   *
   * "The container a device had before a delete ... stays in the trash for its
   * 30 days, also when the delete is dropped because the item changed": that
   * holds for each of the three rules, so a delete without that copy (one an
   * older app stored, or a copy that does not open) writes it here, before a rule can let the container go.
   * A last synced version that does not open was taken from its trash copy
   * before (applyRemote); without a copy that opens, the change waits. Every
   * answer but "dropped" is a stop.
   */
  async function dropWaitingDelete(check: Check, vaultId: string, record: StoredItem, decision: Decision): Promise<"dropped" | "trash-full" | "unreadable"> {
    const waiting = record.pendingDelete;
    if (waiting === null) return "dropped";
    const entries = await waitingDeleteEntries(check, vaultId, waiting);
    record.pendingDelete = null;
    addMark(record, "not-deleted-changed");
    const edit = waiting.ofPending === true ? entries.find((one) => one.entryId === waiting.trashEntryId) : undefined;
    if (edit !== undefined && record.pending === null) {
      record.pending = editOfDelete(edit, record.server?.revision ?? 0);
      decision.removedTrash.push(edit.entryId);
    }
    if (record.base === null) return "dropped";
    const copy = entries.find((one) => one !== edit);
    if (copy !== undefined && (await saveCountOf(check, record.id, copy)) !== null) return "dropped";
    const made = await baseCopyForDelete(check, vaultId, record, record.base, decision.trash);
    if (made === "trash-full" || made === "unreadable") return made;
    if (made !== null) decision.trash.push(made);
    return "dropped";
  }

  /**
   * Section 9, "Deletes": "When the edit becomes a conflict copy, the note is
   * marked". Every save clears the marks, so a pending next to the mark of the
   * dropped delete is the edit of that delete.
   */
  function markEditOfDelete(record: StoredItem): void {
    if (record.marks.includes("not-deleted-changed")) addMark(record, "edit-is-conflict-copy");
  }

  /** The edit a waiting delete put in the trash, as the pending it was before the delete. */
  function editOfDelete(edit: TrashEntry, pushAtRevision: number): StoredPending {
    return {
      blob: edit.blob,
      dekWrapped: edit.dekWrapped,
      count: edit.count,
      pushAtRevision,
      createdAt: edit.deletedAt,
      copyOf: null,
      neverPush: false,
    };
  }

  /**
   * U2 (ruling of 22 Dec 2026): a pending of this device that does not open
   * stays on the device as a version that is not pushed — no rule sends it
   * to the trash, because every trash copy opens (line 257), and a trash
   * copy the user could bring back but never open is no place for a text.
   * The mark `unreadable` is added and the road for this id stops: the
   * version from the server is not taken, nothing is pushed, and the change
   * from the server waits (it is asked for again in the next run). True when
   * the pending does not open and the road must stop; false when it opens.
   */
  async function unreadablePendingStays(check: Check, record: StoredItem): Promise<boolean> {
    const pending = record.pending;
    if (pending === null) return false;
    try {
      await openContainer(crypto.open, pending.blob, pending.dekWrapped);
      check();
      return false;
    } catch (error) {
      if (error instanceof Stop || error instanceof AccountMoved) throw error;
      addMark(record, "unreadable");
      record.updatedAt = now();
      return true;
    }
  }

  /**
   * r7a-1 (line 251): a version kept aside leaves its record on these roads
   * because a version from the server takes the note, or a tombstone
   * decides. These are not the two roads that send a kept version to the
   * trash (another kept version takes its place, the cap of 100), so it is
   * not kept any more, and the note is marked: a version kept aside was
   * refused and is gone. Nothing goes to the trash on these roads.
   */
  /**
   * r7a-1 (ruling of 22 Dec 2026): every road that clears a version kept
   * aside sends it to the trash first — the same road the two named swap
   * roads take (another kept version takes its place, the cap of 100). It
   * goes as ciphertext, for its 30 days, marked "kept-aside", when it passes
   * the door; one that is refused never goes to the trash (line 257): it is
   * not kept any more, and the note keeps its mark: a version kept aside was
   * refused and is gone.
   */
  async function clearAside(check: Check, vaultId: string, record: StoredItem, trash: TrashEntry[]): Promise<boolean> {
    if (record.aside === null) return true;
    const cleared = await asideMakesRoom(check, vaultId, record, trash);
    if (!cleared) return false; // the trash cannot take the copy: the road stops, the aside stays
    record.aside = null;
    return true;
  }

  /** Take the remote version as the base and the server state, with B3's count and digest. */
  async function takeRemote(check: Check, vaultId: string, record: StoredItem, remote: ItemDto, digest: string, count: number, trash: TrashEntry[]): Promise<boolean> {
    // The kept-aside clearing needs a trash copy first (ruling of 22 Dec);
    // when the trash cannot take it, nothing of the take happens.
    if (!(await clearAside(check, vaultId, record, trash))) return false;
    record.base = { blob: copyBytes(remote.blob ?? new Uint8Array()), dekWrapped: remote.dek_wrapped ?? "" };
    record.server = remoteMeta(remote);
    if (record.highestCount === null || count > record.highestCount) {
      record.highestCount = count;
      record.highestCountDigest = digest;
    }
    return true;
  }

  /**
   * r8 line 245: the text the device holds now — its pending, else its base —
   * or null when it holds neither or what it holds does not open.
   */
  async function heldTextOf(check: Check, record: StoredItem): Promise<string | null> {
    const source = record.pending ?? record.base;
    if (source === null) return null;
    try {
      const opened = await openContainer(crypto.open, source.blob, source.dekWrapped);
      check();
      return decodeUtf8(opened.plaintext);
    } catch (error) {
      if (error instanceof Stop || error instanceof AccountMoved) throw error;
      return null;
    }
  }

  /**
   * The conflict copy of B4 and of a create that got a 409: the server's
   * version keeps the item, the local version becomes a copy with a new id.
   * When no copy can be named, the pending stays with neverPush and the mark
   * not-synced, and `take` still runs.
   */
  async function makeConflictCopy(check: Check, vaultId: string, record: StoredItem, pendingText: string, take: () => boolean | void | Promise<boolean | void>): Promise<{ copyId: string | null; copyRecord: StoredItem | null }> {
    const livePaths = await pathsOf(vaultId);
    check();
    const copy = makeConflictCopyText(pendingText, record.id, now(), livePaths);
    if (copy === null) {
      // The copy cannot be named; the text is not lost either.
      if (record.pending !== null) record.pending = { ...record.pending, neverPush: true };
      addMark(record, "not-synced");
      await take();
      return { copyId: null, copyRecord: null };
    }
    record.pending = null;
    await take();
    const copyRecord = await sealConflictCopyRecord(check, vaultId, record.id, copy);
    return { copyId: copyRecord.id, copyRecord };
  }

  /**
   * The record of a conflict copy (contract section 9): a new id whose
   * pending holds the sealed copy text, count 1, `pushAtRevision` 0,
   * `copyOf` the note's id. Used by the pull's `makeConflictCopy` and by the
   * save that was written on another text.
   */
  async function sealConflictCopyRecord(check: Check, vaultId: string, noteId: string, copy: { text: string; path: string }): Promise<StoredItem> {
    const copyId = newId();
    const sealed = await sealContainer(crypto.seal, utf8Encode(copy.text), { v: 1, id: copyId, name: copy.path, mime: "text/markdown", kind: "text" });
    check();
    const copyRecord = freshRecord(vaultId, copyId);
    copyRecord.pending = {
      blob: sealed.blob,
      dekWrapped: sealed.dekWrapped,
      count: 1,
      pushAtRevision: 0,
      createdAt: now(),
      copyOf: noteId,
      neverPush: false,
    };
    return copyRecord;
  }

  /**
   * A. R is a tombstone. A1 records it; A2 keeps a pending edit (it is never
   * dropped); A3 completes this device's own delete; A4 trashes the held
   * version and keeps the counts.
   */
  async function applyTombstone(vaultId: string, record: StoredItem, remote: ItemDto, check: Check): Promise<Decision> {
    const decision = emptyDecision();
    const meta = remoteMeta(remote);
    decision.records.push(record);
    decision.changed = true;

    // U2 (ruling of 22 Dec): a pending that does not open stays on the
    // device, so A1 to A4 are not carried out for it: the tombstone is not
    // recorded, and the change waits (it is asked for again in the next run).
    check();
    if (await unreadablePendingStays(check, record)) {
      decision.unreadableStop = true;
      return decision;
    }

    if (record.pending !== null) {
      // A2: the edit is never dropped.
      if (remote.revision >= 1) {
        // r7a line 261: the tombstone is a delete, so the container of the
        // last version the device synced goes to the trash first, with the
        // tombstone's revision as its tombstoneRevision, as the entry of a
        // delete has. No mark is added on this road.
        if (record.base !== null) {
          const trashed = await trashContainerCopy(check, vaultId, record.id, record.base, { tombstoneRevision: remote.revision }, decision.trash);
          check();
          if (trashed.where === "trash-full") return trashFullStop(record, decision);
          if (trashed.where === "unreadable") {
            decision.unreadableStop = true;
            return decision;
          }
          if (trashed.entry !== null) decision.trash.push(trashed.entry);
        }
        const opened = await openContainer(crypto.open, record.pending.blob, record.pending.dekWrapped);
        check();
        const text = decodeUtf8(opened.plaintext);
        const count = Math.max(record.highestCount ?? 0, record.pending.count) + 1;
        const withCount = setSaveCountLine(text, count);
        if (withCount === null) throw new Stop("internal");
        const withPath = await pathAwayFromOthers(check, vaultId, record.id, withCount);
        check();
        if (withPath === null) throw new Stop("internal");
        const sealed = await sealNoteText(withPath, record.id);
        check();
        record.pending = {
          blob: sealed.blob,
          dekWrapped: sealed.dekWrapped,
          count,
          pushAtRevision: remote.revision,
          createdAt: now(),
          copyOf: record.pending.copyOf,
          neverPush: record.pending.neverPush,
        };
      } else {
        record.pending = { ...record.pending, neverPush: true };
      }
      addMark(record, "edited-after-delete");
      // Contract section 9: the entry this delete made goes with it.
      if (record.pendingDelete !== null && record.pendingDelete.trashEntryId !== undefined) decision.removedTrash.push(record.pendingDelete.trashEntryId);
      record.pendingDelete = null;
      record.server = meta;
      if (!(await clearAside(check, vaultId, record, decision.trash))) return trashFullStop(record, decision); // A2: r7a-1: the kept-aside goes to the trash first
      return decision;
    }
    if (record.pendingDelete !== null) {
      // A3: the server did what this device asked. Contract section 9: the
      // entries the delete made keep their entryId and gain the tombstone's
      // revision, in this same commit; no second entry is made.
      decision.trash.push(...(await waitingDeleteEntries(check, vaultId, record.pendingDelete)));
      // A copy of the delete that does not open: the version this device
      // synced last stays, and the change waits.
      if (await holdsUnreadable(check, record.id, decision.trash)) {
        decision.unreadableStop = true;
        return decision;
      }
      if (deleteLacksBaseCopy(record)) {
        const copy = await baseCopyForDelete(check, vaultId, record, record.base, decision.trash);
        check();
        if (copy === "trash-full") return trashFullStop(record, decision);
        if (copy === "unreadable") {
          decision.unreadableStop = true;
          return decision;
        }
        if (copy !== null) decision.trash.push(copy);
      }
      for (const entry of decision.trash) entry.tombstoneRevision = remote.revision;
      record.base = null;
      record.pendingDelete = null;
      record.server = meta;
      dropWaitMarks(record); // the delete is done
      if (!(await clearAside(check, vaultId, record, decision.trash))) return trashFullStop(record, decision); // A3: r7a-1: the kept-aside goes to the trash first
      return decision;
    }
    if (record.base === null || record.server === null || record.server.deleted) {
      // A1: record the tombstone, nothing else.
      record.server = meta;
      if (!(await clearAside(check, vaultId, record, decision.trash))) return trashFullStop(record, decision); // A1: r7a-1: the kept-aside goes to the trash first
      return decision;
    }
    // A4: the base goes to the trash; the counts stay.
    const last = await trashContainerCopy(check, vaultId, record.id, record.base, { tombstoneRevision: remote.revision }, decision.trash);
    check();
    if (last.where === "trash-full") return trashFullStop(record, decision);
    if (last.where === "unreadable") {
      decision.unreadableStop = true;
      return decision;
    }
    if (last.entry !== null) decision.trash.push(last.entry);
    record.base = null;
    dropWaitMarks(record); // the delete is done
    if (!(await clearAside(check, vaultId, record, decision.trash))) return trashFullStop(record, decision); // A4: r7a-1: the kept-aside goes to the trash first
    record.server = meta;
    return decision;
  }

  /** The record has a synced live version (a delete the user made here may still wait on it). */
  function holdsBase(record: StoredItem): record is StoredItem & { server: { revision: number; seq: number; deleted: boolean; updatedAt: string } } {
    return record.base !== null && record.server !== null && !record.server.deleted;
  }

  /** r6: a note the user deleted here (the delete is not pushed) is not held. */
  function holdsLive(record: StoredItem): boolean {
    return holdsBase(record) && record.pendingDelete === null;
  }

  /** The server's revision and seq move; `deleted` stays what it was. */
  function moveServerMeta(record: StoredItem, remote: ItemDto): void {
    if (record.server === null) {
      record.server = remoteMeta(remote);
      return;
    }
    record.server = { revision: remote.revision, seq: remote.seq, deleted: record.server.deleted, updatedAt: remote.updated_at };
  }

  /** A pending that stays aims at the revision the server reports. True when it moved. */
  function aimPending(record: StoredItem, revision: number): boolean {
    if (record.pending === null || record.pending.neverPush || revision < 1) return false;
    if (record.pending.pushAtRevision === revision) return false;
    record.pending = { ...record.pending, pushAtRevision: revision };
    return true;
  }

  function rememberAnswered(record: StoredItem, digest: string): void {
    if (record.answered.includes(digest)) return;
    record.answered.push(digest);
    while (record.answered.length > MAX_ANSWERED) record.answered.shift();
  }

  /**
   * C (r6). A version that is not valid, or a container this device already
   * knows (a replay). C0 ignores it on a deleted note; C1 answers it once
   * with this device's version at the next count; C2 keeps it aside.
   */
  async function refuseRemote(check: Check, vaultId: string, record: StoredItem, remote: ItemDto, digest: string): Promise<Decision> {
    const decision = emptyDecision();
    decision.refused = 1;
    if (record.pendingDelete !== null && !(record.server !== null && record.server.deleted)) {
      // r6: the user deleted the note here and the delete is not pushed. A refused or replayed version
      // is not a change: nothing is answered and no copy is made; the delete aims at the revision the
      // server reports, and keeps the trash entries it made.
      addMark(record, "refused-version");
      moveServerMeta(record, remote);
      record.pendingDelete = { ...record.pendingDelete, atRevision: remote.revision };
      decision.records.push(record);
      decision.changed = true;
      return decision;
    }
    // U2 (ruling of 22 Dec): an unreadable pending of this device stays on
    // the device, so its bytes can never reach the server through the answer
    // or a later push. C0, C1 and C2 are not carried out for this id; the
    // change from the server waits (it is asked for again in the next run).
    if (await unreadablePendingStays(check, record)) {
      decision.records.push(record);
      decision.changed = true;
      decision.unreadableStop = true;
      return decision;
    }
    if (record.server !== null && record.server.deleted) {
      // C0: the version is ignored; the trash copy stays in the trash.
      addMark(record, "refused-version");
      moveServerMeta(record, remote);
      aimPending(record, remote.revision);
      decision.records.push(record);
      decision.changed = true;
      return decision;
    }
    if (record.pending !== null || record.base !== null) {
      if (record.answered.includes(digest)) {
        // Nothing new: the mark stays. The bookkeeping follows the server.
        if (record.pending !== null) aimPending(record, remote.revision);
        else moveServerMeta(record, remote);
        decision.records.push(record);
        decision.changed = true;
        return decision;
      }
      rememberAnswered(record, digest);
      addMark(record, "refused-version");
      if (remote.revision >= 1) {
        const source = record.pending ?? record.base!;
        try {
          const opened = await openContainer(crypto.open, source.blob, source.dekWrapped);
          check();
          const text = decodeUtf8(opened.plaintext);
          const count = Math.max(record.highestCount ?? 0, record.pending?.count ?? 0) + 1;
          const withCount = setSaveCountLine(text, count);
          if (withCount === null) throw new Error("no save count line");
          const sealed = await sealNoteText(withCount, record.id);
          check();
          record.pending = {
            blob: sealed.blob,
            dekWrapped: sealed.dekWrapped,
            count,
            pushAtRevision: remote.revision,
            createdAt: now(),
            copyOf: record.pending?.copyOf ?? null,
            neverPush: record.pending?.neverPush ?? false,
          };
        } catch (error) {
          if (error instanceof Stop || error instanceof AccountMoved) throw error;
          // U3: the source does not open: only the mark, no answer is made and nothing is sent.
        }
      }
      decision.records.push(record);
      decision.changed = true;
      return decision;
    }
    // C2: kept aside.
    // Section 9: "No container over the size limit of section 3 is kept
    // aside: when such a one would be kept, it is not kept, and the note is
    // marked." The one kept aside before stays: nothing takes its place.
    if ((remote.blob?.byteLength ?? 0) > MAX_CONTAINER_BYTES) {
      addMark(record, "refused-version");
      moveServerMeta(record, remote);
      decision.records.push(record);
      decision.changed = true;
      return decision;
    }
    // r7a-1 (line 251): when another version of the same id takes its place,
    // the version kept aside before makes room for it, exactly as keepOwn
    // does: to the trash with the label kept-aside when it passes the door,
    // not kept any more and marked aside-refused-gone when it is refused.
    // Section 9: when the trash cannot take that copy, the swap is not
    // carried out: the one kept aside stays, and the new version is not kept.
    if (!(await asideMakesRoom(check, vaultId, record, decision.trash))) return trashFullStop(record, decision);
    check();
    record.aside = {
      blob: copyBytes(remote.blob ?? new Uint8Array()),
      dekWrapped: remote.dek_wrapped ?? "",
      digest,
      revision: remote.revision,
      seq: remote.seq,
      keptAt: now(),
    };
    record.server = remoteMeta(remote);
    addMark(record, "refused-aside");
    decision.records.push(record);
    decision.changed = true;
    return decision;
  }

  /**
   * r7 section 9, "A container of another note": a version from the server
   * whose meta has no `id`, or an `id` that is not the id it came under, is
   * not a version of the item. It gets nothing, as a replay: never shown,
   * kept aside or answered, no copy. A note the device holds is marked; when
   * the device never held the id, no record is written at all.
   */
  function anotherNoteArrived(record: StoredItem, remote: ItemDto): Decision {
    const decision = emptyDecision();
    const held = record.base !== null || record.pending !== null || record.pendingDelete !== null
      || record.server !== null || record.aside !== null
      || record.marks.length > 0 || record.answered.length > 0;
    if (!held) return decision;
    addMark(record, "another-note");
    // The bookkeeping of a replay (contract section 9): the revision the
    // server reports is remembered, so the device's own next push uses it.
    if (record.pending !== null) aimPending(record, remote.revision);
    else if (record.pendingDelete !== null) record.pendingDelete = { ...record.pendingDelete, atRevision: remote.revision };
    else moveServerMeta(record, remote);
    decision.records.push(record);
    decision.changed = true;
    return decision;
  }

  /**
   * r6 "keep own": a valid version that loses by count, in a container this
   * device never saw, on an item this device holds live. It was written by a
   * device that had not seen the same versions, so it is a concurrent edit,
   * not a replay. This device's version stays the note (saved once more, the
   * answer of C1) and the other text becomes a conflict copy.
   */
  async function keepOwn(check: Check, vaultId: string, record: StoredItem, remote: ItemDto, digest: string, remoteText: string, report: Report): Promise<Decision> {
    const decision = await refuseRemote(check, vaultId, record, remote, digest);
    check();
    // U2 (ruling of 22 Dec): refuseRemote stopped for an unreadable pending;
    // the device cannot answer from what it holds, so no copy is made.
    // Section 9: the same for a road stopped by a full trash.
    if (decision.unreadableStop || decision.trashFullStop || decision.records[0] === undefined) return decision;
    // r7 line 245: at most one conflict copy of the other versions of one id
    // in a run, and at most ten in all. Beyond a bound no copy is made or
    // pushed: the other version is kept aside, marked — a version kept aside
    // before is replaced by this one. The device's own answer (the re-save of
    // refuseRemote above) is still made and pushed.
    const total = record.copiesMade ?? 0;
    if (runCopiesOf(vaultId).has(record.id) || total >= MAX_COPIES_TOTAL) {
      // r7a line 251: the version kept aside before makes room for this one.
      // Section 9: when the trash cannot take that copy, the swap is not
      // carried out: the one kept aside stays, and the new version is not kept.
      if (!(await asideMakesRoom(check, vaultId, record, decision.trash))) return trashFullStop(record, decision);
      check();
      record.aside = {
        blob: copyBytes(remote.blob ?? new Uint8Array()),
        dekWrapped: remote.dek_wrapped ?? "",
        digest,
        revision: remote.revision,
        seq: remote.seq,
        keptAt: now(),
      };
      addMark(record, "refused-aside");
      return decision;
    }
    const livePaths = await pathsOf(vaultId);
    check();
    const copy = makeConflictCopyText(remoteText, record.id, now(), livePaths);
    if (copy === null) {
      // No copy can be named: the other text is kept aside, marked.
      // r7a line 251: the version kept aside before makes room for this one.
      // Section 9: when the trash cannot take that copy, the swap is not
      // carried out: the one kept aside stays, and the new version is not kept.
      if (!(await asideMakesRoom(check, vaultId, record, decision.trash))) return trashFullStop(record, decision);
      check();
      record.aside = {
        blob: copyBytes(remote.blob ?? new Uint8Array()),
        dekWrapped: remote.dek_wrapped ?? "",
        digest,
        revision: remote.revision,
        seq: remote.seq,
        keptAt: now(),
      };
      addMark(record, "refused-aside");
      return decision;
    }
    const copyId = newId();
    const sealedCopy = await sealContainer(crypto.seal, utf8Encode(copy.text), { v: 1, id: copyId, name: copy.path, mime: "text/markdown", kind: "text" });
    check();
    const copyRecord = freshRecord(vaultId, copyId);
    copyRecord.pending = {
      blob: sealedCopy.blob,
      dekWrapped: sealedCopy.dekWrapped,
      count: 1,
      pushAtRevision: 0,
      createdAt: now(),
      copyOf: record.id,
      neverPush: false,
    };
    decision.records.push(copyRecord);
    decision.copyId = copyRecord.id;
    record.copiesMade = total + 1;
    runCopiesOf(vaultId).add(record.id);
    report.conflictCopies += 1;
    return decision;
  }

  /**
   * r6 "rebirth": a valid version in an unknown container that loses by
   * count, on an item whose last synced state here is a tombstone (or that
   * this device does not hold). A device that missed versions before the
   * delete answered the delete or restored the note with a count of its own.
   * The note is back: this version is the note, the count starts again from
   * its count, the container the device had before the delete is never taken
   * back, the trash copy stays, and a pending here becomes a conflict copy.
   */
  async function rebirth(check: Check, vaultId: string, record: StoredItem, remote: ItemDto, digest: string, count: number, remoteText: string, report: Report): Promise<Decision> {
    const decision = emptyDecision();
    decision.records.push(record);
    decision.changed = true;
    // r7a (lines 259 and 262): a waiting delete that meets a changed version
    // does not delete. Its trash copy is not removed and no second copy of
    // that container is made below (line 259); the note is marked: not
    // deleted, because it changed on another device. back-after-delete is
    // not added on this road: line 248 gives it for a last synced state that
    // is a tombstone, and here the delete never reached the server.
    const hadWaitingDelete = record.pendingDelete !== null;
    const cameFromTombstone = record.server !== null && record.server.deleted;
    const dropped = await dropWaitingDelete(check, vaultId, record, decision);
    if (dropped === "trash-full") return trashFullStop(record, decision);
    if (dropped === "unreadable") {
      decision.unreadableStop = true;
      return decision;
    }
    if (!hadWaitingDelete) addMark(record, "back-after-delete");
    if (record.highestCountDigest !== null) rememberAnswered(record, record.highestCountDigest);
    // U7 (ruling of 22 Dec): a pending that does not open stays on the
    // device; the rule is not carried out for this id, and the change waits.
    check();
    if (await unreadablePendingStays(check, record)) {
      decision.unreadableStop = true;
      return decision;
    }
    const textOf = async (container: { blob: Uint8Array; dekWrapped: string }): Promise<string> => {
      const opened = await openContainer(crypto.open, container.blob, container.dekWrapped);
      check();
      return decodeUtf8(opened.plaintext);
    };
    const pendingText = record.pending === null ? null : await textOf(record.pending);
    // The second rule of Conflicts, for the edit of a delete that is dropped:
    // the version has the text the edit started from, so the edit stays and
    // is saved once more over that version. No copy is made.
    if (
      hadWaitingDelete && record.pending !== null && pendingText !== null && record.base !== null &&
      !sameTextWithoutCount(pendingText, remoteText) && sameTextWithoutCount(await textOf(record.base), remoteText)
    ) {
      const newCount = Math.max(record.highestCount ?? 0, record.pending.count, count) + 1;
      const withCount = setSaveCountLine(pendingText, newCount);
      if (withCount === null) throw new Stop("internal");
      const sealed = await sealNoteText(withCount, record.id);
      check();
      record.pending = { ...record.pending, blob: sealed.blob, dekWrapped: sealed.dekWrapped, count: newCount, pushAtRevision: remote.revision, createdAt: now() };
      rememberAnswered(record, digest);
      if (!(await takeRemote(check, vaultId, record, remote, digest, count, decision.trash))) return trashFullStop(record, decision);
      return decision;
    }
    const remoteBlob = remote.blob ?? new Uint8Array();
    const remoteDek = remote.dek_wrapped ?? "";
    let baseWasHeld = false;
    if (record.base !== null) {
      baseWasHeld = true;
      // r7a line 257: a rule sends nothing to the trash when a copy of that
      // container is in the trash already — on the road of a waiting delete,
      // the trash copy of the delete is that copy (line 259).
      const trashed = await trashContainerCopy(check, vaultId, record.id, record.base, {}, decision.trash);
      check();
      if (trashed.where === "trash-full") return trashFullStop(record, decision);
      if (trashed.where === "unreadable") {
        // Section 9: a container that does not open never goes to the trash.
        // It stays on the device, and the change waits.
        decision.unreadableStop = true;
        return decision;
      }
      if (trashed.entry !== null) decision.trash.push(trashed.entry);
      record.base = null;
    }
    // Section 9: when the trash cannot take the kept-aside clearing's copy,
    // nothing of the rebirth is carried out.
    if (record.aside !== null && !(await trashHasRoom(check, vaultId, decision.trash, 1, record.aside.blob.byteLength))) return trashFullStop(record, decision);
    let taken = true;
    const take = async () => {
      taken = await clearAside(check, vaultId, record, decision.trash); // r7a-1 (ruling of 22 Dec): the kept-aside goes to the trash first
      if (!taken) return;
      record.base = { blob: copyBytes(remoteBlob), dekWrapped: remoteDek };
      record.server = remoteMeta(remote);
      record.highestCount = count;
      record.highestCountDigest = digest;
    };
    if (record.pending !== null && pendingText !== null) {
      if (sameTextWithoutCount(pendingText, remoteText)) {
        // r7 line 244: the same text is one note again. The version from the
        // server is the note, the pending goes: no copy, nothing to push.
        await take();
        if (!taken) return trashFullStop(record, decision);
        record.pending = null;
        record.updatedAt = now();
        return decision;
      }
      // r7a rule 3 (line 270) in rebirth: the base went to the trash above;
      // the note is marked (line 244) on the same condition as there: the
      // base was held, the last synced state was not a tombstone, and the
      // texts differ.
      if (baseWasHeld && !cameFromTombstone) addMark(record, "earlier-text-in-trash");
      const made = await makeConflictCopy(check, vaultId, record, pendingText, take);
      check();
      if (!taken) return trashFullStop(record, decision);
      if (made.copyRecord !== null) decision.records.push(made.copyRecord);
      decision.copyId = made.copyId;
      if (made.copyId !== null) {
        report.conflictCopies += 1;
        markEditOfDelete(record);
      }
      return decision;
    }
    await take();
    return taken ? decision : trashFullStop(record, decision);
  }

  /**
   * B. R is a live item. B0 skips a revision this device has already synced;
   * B1 checks the version; then r6 separates a replay (a container this
   * device knows) from a concurrent version (unknown container, lower
   * count); B3 adopts it; B4 compares texts and never merges (contract r7,
   * section 9); B5 drops this device's delete.
   */
  async function applyLive(check: Check, vaultId: string, record: StoredItem, remote: ItemDto, report: Report): Promise<Decision> {
    const decision = emptyDecision();
    const remoteBlob = remote.blob ?? new Uint8Array();
    const remoteDek = remote.dek_wrapped ?? "";
    const digest = await sha256hex(check, remoteBlob);
    check();

    // B0: not a change.
    if (holdsBase(record) && remote.revision <= record.server.revision) {
      if (aimPending(record, remote.revision)) {
        decision.records.push(record);
        decision.changed = true;
      }
      return decision;
    }

    // B1: the checks, in order. The size limit of section 3 comes first: a
    // container over it is refused wherever it would be stored — never taken
    // as the note, never kept aside (the low of 22 Dec).
    if (remoteBlob.byteLength > MAX_CONTAINER_BYTES) {
      return refuseRemote(check, vaultId, record, remote, digest);
    }
    let opened: Awaited<ReturnType<VaultCrypto["open"]>>;
    try {
      opened = await openContainer(crypto.open, remoteBlob, remoteDek);
      check();
    } catch (error) {
      if (error instanceof Stop || error instanceof AccountMoved) throw error;
      return refuseRemote(check, vaultId, record, remote, digest);
    }
    if (opened.meta.v !== 1 || !isMarkdownMime(opened.meta.mime) || opened.meta.kind !== "text") {
      return refuseRemote(check, vaultId, record, remote, digest);
    }
    // r7 section 3 and section 9, "A container of another note": a meta
    // without an id, or with another id, is not a version of this item.
    if (opened.meta.id !== remote.id) {
      return anotherNoteArrived(record, remote);
    }
    let text: string;
    try {
      text = decodeUtf8(opened.plaintext);
    } catch {
      return refuseRemote(check, vaultId, record, remote, digest);
    }
    const read = readNote(opened.plaintext, remote.id);
    if (!read.ok || read.saveCount === null || !read.saveCount.ok) {
      return refuseRemote(check, vaultId, record, remote, digest);
    }
    const count = read.saveCount.value;
    const known = digest === record.highestCountDigest || record.answered.includes(digest);
    const same = record.highestCount !== null && count === record.highestCount && digest === record.highestCountDigest;
    const older = record.highestCount !== null && (count < record.highestCount || (count === record.highestCount && !same));
    const live = holdsLive(record);

    if (same && live) {
      // The same version, handed back: only the server state moves, and a
      // pending aims at the revision it already has (a later push then does
      // not spend a PUT on a 409 to learn it).
      aimPending(record, remote.revision);
      decision.records.push(record);
      decision.changed = true;
      record.server = remoteMeta(remote);
      return decision;
    }
    if (older || known) {
      if (!live) {
        if (older && !known) return rebirth(check, vaultId, record, remote, digest, count, text, report);
        return refuseRemote(check, vaultId, record, remote, digest); // the container of before the delete, handed back, or one already answered
      }
      if (!older || known) return refuseRemote(check, vaultId, record, remote, digest); // a replay
      // r8 line 245: a concurrent version with the same text is this device's
      // own text. The device saves nothing, makes no copy and adds no mark,
      // and keeps its note as it is (a pending edit stays, with its count).
      // The bookkeeping is that of a replay: a pending aims at the revision
      // the server reports, else the server meta moves; the record is written
      // and pulled counts it. A held version that does not open is another
      // text: keepOwn as before.
      const heldText = await heldTextOf(check, record);
      if (heldText !== null && sameTextWithoutCount(heldText, text)) {
        if (record.pending !== null) aimPending(record, remote.revision);
        else moveServerMeta(record, remote);
        decision.records.push(record);
        decision.changed = true;
        return decision;
      }
      // r9 line 245: the device holds an edit and the version has the text
      // that edit started from (the base it still holds): the second rule of
      // Conflicts (line 263) holds, as B4's rule 2 holds on the newer road.
      // The edit is saved once more with the next count (line 225: one higher
      // than the highest of the counts seen, the edit's own count and the
      // count of that version) and aims at the revision the server reports;
      // base and server state come from the version, whose container is the
      // one pushed over. No copy, no mark. The container pushed over is
      // remembered as answered (line 263), so it is a replay when it comes
      // back at another revision (line 236). A pending or a base that does
      // not open: the device cannot tell, and keepOwn holds.
      if (record.pending !== null && record.base !== null) {
        let pendingText: string | null = null;
        try {
          const pendingOpen = await openContainer(crypto.open, record.pending.blob, record.pending.dekWrapped);
          check();
          pendingText = decodeUtf8(pendingOpen.plaintext);
        } catch (error) {
          if (error instanceof Stop || error instanceof AccountMoved) throw error;
          pendingText = null; // U1: a pending that does not open: the device cannot tell
        }
        if (pendingText !== null) {
          let baseText: string | null = null;
          try {
            const baseOpen = await openContainer(crypto.open, record.base.blob, record.base.dekWrapped);
            check();
            baseText = decodeUtf8(baseOpen.plaintext);
          } catch (error) {
            if (error instanceof Stop || error instanceof AccountMoved) throw error;
            baseText = null; // U1: a base that does not open: the device cannot tell
          }
          if (baseText !== null && sameTextWithoutCount(text, baseText)) {
            const newCount = Math.max(record.highestCount ?? 0, record.pending.count, count) + 1;
            const withCount = setSaveCountLine(pendingText, newCount);
            if (withCount === null) throw new Stop("internal");
            const sealed = await sealNoteText(withCount, record.id);
            check();
            record.pending = {
              blob: sealed.blob,
              dekWrapped: sealed.dekWrapped,
              count: newCount,
              pushAtRevision: remote.revision,
              createdAt: now(),
              copyOf: record.pending.copyOf,
              neverPush: record.pending.neverPush,
            };
            rememberAnswered(record, digest);
            if (!(await takeRemote(check, vaultId, record, remote, digest, count, decision.trash))) return trashFullStop(record, decision);
            decision.records.push(record);
            decision.changed = true;
            return decision;
          }
        }
      }
      return keepOwn(check, vaultId, record, remote, digest, text, report); // a concurrent version from a device that saw less
    }

    decision.records.push(record);
    decision.changed = true;

    // B5: a delete that meets a changed version does not delete. r7a (lines
    // 259 and 262): the trash copy of the delete is not removed — it stays
    // in the trash for its 30 days — and no second copy of that container is
    // made: the roads below send the base to the trash only when no copy of
    // it is in the trash already (line 257). The note is marked: not
    // deleted, because it changed on another device. An edit the user had not
    // pushed is a live text again, and B4 decides for it.
    const dropped = await dropWaitingDelete(check, vaultId, record, decision);
    if (dropped === "trash-full") return trashFullStop(record, decision);
    if (dropped === "unreadable") {
      decision.unreadableStop = true;
      return decision;
    }

    // U2 (ruling of 22 Dec): a pending of this device that does not open
    // stays on the device; the version is not taken, and the change waits.
    check();
    if (await unreadablePendingStays(check, record)) {
      decision.unreadableStop = true;
      return decision;
    }

    if (record.pending !== null) {
      // B4 (contract r7, section 9: version 1 merges nothing). The device
      // compares texts, line for line with the dx-save-count line left out.
      const pendingOpen = await openContainer(crypto.open, record.pending.blob, record.pending.dekWrapped);
      check();
      const pendingText = decodeUtf8(pendingOpen.plaintext);
      if (sameTextWithoutCount(pendingText, text)) {
        // r7 rule 1: the version from the server is the device's own text (the
        // push went through and the answer was lost, or another device made the
        // same change). The device takes it as the note: base and server state
        // from the server's version, pending null. Not counted as a merge.
        if (!(await takeRemote(check, vaultId, record, remote, digest, count, decision.trash))) return trashFullStop(record, decision);
        record.pending = null;
        return decision;
      }
      let baseText: string | null = null;
      if (record.base !== null && !record.server?.deleted) {
        try {
          const baseOpen = await openContainer(crypto.open, record.base.blob, record.base.dekWrapped);
          check();
          baseText = decodeUtf8(baseOpen.plaintext);
        } catch (error) {
          if (error instanceof Stop || error instanceof AccountMoved) throw error;
          baseText = null; // U1: a base that does not open: the change waits, below
        }
      }
      if (record.base === null || record.server?.deleted || baseText === null) {
        // No base version to compare with: the server's version keeps the item.
        // r7a-1 (line 270): the rule sends nothing to the trash when a copy of
        // that container is in the trash already — after a delete on another
        // device, the copy the delete made is there. When a copy is on disk
        // after the rule (made, or there already), the note is marked
        // earlier-text-in-trash (line 257: the mark of a rule is set when its
        // copy is on disk). A base that does not open never goes to the trash:
        // it stays on the device, and the change waits.
        if (record.base !== null) {
          const trashed = await trashContainerCopy(check, vaultId, record.id, record.base, {}, decision.trash);
          check();
          if (trashed.where === "trash-full") return trashFullStop(record, decision);
          if (trashed.where === "unreadable") {
            decision.unreadableStop = true;
            return decision;
          }
          if (trashed.entry !== null) decision.trash.push(trashed.entry);
          addMark(record, "earlier-text-in-trash");
          record.base = null;
        }
        // Section 9: when the trash cannot take the kept-aside clearing's
        // copy, nothing of the rule is carried out.
        if (record.aside !== null && !(await trashHasRoom(check, vaultId, decision.trash, 1, record.aside.blob.byteLength))) return trashFullStop(record, decision);
        let taken = true;
        const made = await makeConflictCopy(check, vaultId, record, pendingText, async () => { taken = await takeRemote(check, vaultId, record, remote, digest, count, decision.trash); });
        check();
        if (!taken) return trashFullStop(record, decision);
        if (made.copyRecord !== null) decision.records.push(made.copyRecord);
        decision.copyId = made.copyId;
        if (made.copyId !== null) {
          report.conflictCopies += 1;
          markEditOfDelete(record);
        }
        return decision;
      }
      if (sameTextWithoutCount(text, baseText)) {
        // r7 rule 2: the version from the server is the text the device's edit
        // started from (the base; only the save count differs: an answer or a
        // kept version of a text the device already has). Nothing changed for
        // the edit. The device keeps its edit and saves it once more with a
        // count one higher than any count it has seen for the id, and the
        // pending aims at the revision the server reports. Base and server
        // state come from the server's version. No copy is made.
        const newCount = Math.max(record.highestCount ?? 0, record.pending.count, count) + 1;
        const withCount = setSaveCountLine(pendingText, newCount);
        if (withCount === null) throw new Stop("internal");
        const sealed = await sealNoteText(withCount, record.id);
        check();
        record.pending = {
          blob: sealed.blob,
          dekWrapped: sealed.dekWrapped,
          count: newCount,
          pushAtRevision: remote.revision,
          createdAt: now(),
          copyOf: record.pending.copyOf,
          neverPush: record.pending.neverPush,
        };
        // r9 line 263: the container pushed over is remembered as answered,
        // so it is a replay when it comes back at another revision ("A
        // replay", line 236).
        rememberAnswered(record, digest);
        if (!(await takeRemote(check, vaultId, record, remote, digest, count, decision.trash))) return trashFullStop(record, decision);
        return decision;
      }
      // r7 rule 3: different texts. The version already on the server keeps the
      // item, and the device's version becomes a conflict copy — always, whether
      // the two versions changed the same line or different lines.
      // r7a rule 3 (line 270): the container of the last version the device
      // synced goes to the trash for its 30 days, and the note is marked
      // (line 244). The branches above hold the same conditions as B3's road:
      // the base is held, the last synced state is not a tombstone, and the
      // two texts differ.
      const trashed = await trashContainerCopy(check, vaultId, record.id, record.base, {}, decision.trash);
      check();
      if (trashed.where === "trash-full") return trashFullStop(record, decision);
      if (trashed.where === "unreadable") {
        decision.unreadableStop = true;
        return decision;
      }
      if (trashed.entry !== null) decision.trash.push(trashed.entry);
      addMark(record, "earlier-text-in-trash");
      // Section 9: when the trash cannot take the kept-aside clearing's
      // copy, nothing of the rule is carried out.
      if (record.aside !== null && !(await trashHasRoom(check, vaultId, decision.trash, 1, record.aside.blob.byteLength))) return trashFullStop(record, decision);
      let taken = true;
      const made = await makeConflictCopy(check, vaultId, record, pendingText, async () => { taken = await takeRemote(check, vaultId, record, remote, digest, count, decision.trash); });
      check();
      if (!taken) return trashFullStop(record, decision);
      if (made.copyRecord !== null) decision.records.push(made.copyRecord);
      decision.copyId = made.copyId;
      if (made.copyId !== null) {
        report.conflictCopies += 1;
        markEditOfDelete(record);
      }
      return decision;
    }

    // B3
    if (record.highestCount !== null && count === record.highestCount && digest === record.highestCountDigest) {
      // The same version, handed back: only the server state moves.
      record.server = remoteMeta(remote);
      return decision;
    }
    // r7 line 242: a newer version over the last synced state, a tombstone, is
    // how the note comes back after a delete; the note is then marked.
    const cameBackAfterDelete = record.server !== null && record.server.deleted;
    // r7a line 244: when a valid version from the server takes the note and
    // its text is another text than the text of the last version the device
    // synced, that container goes to the trash first, in this same commit,
    // and the note is marked: an earlier text is in the trash. The same text:
    // nothing is replaced, no copy and no mark. A base that does not open: the
    // device cannot tell, so it stays on the device and the change waits. After
    // a tombstone no copy is made (line 248): the note comes back after a delete.
    if (!cameBackAfterDelete && record.base !== null && record.server !== null) {
      let baseText: string | null = null;
      try {
        const baseOpen = await openContainer(crypto.open, record.base.blob, record.base.dekWrapped);
        check();
        baseText = decodeUtf8(baseOpen.plaintext);
      } catch (error) {
        if (error instanceof Stop || error instanceof AccountMoved) throw error;
        baseText = null; // U1: a base that does not open: the change waits
      }
      if (baseText === null) {
        decision.unreadableStop = true;
        return decision;
      }
      if (!sameTextWithoutCount(text, baseText)) {
        const trashed = await trashContainerCopy(check, vaultId, record.id, record.base, {}, decision.trash);
        check();
        if (trashed.where === "trash-full") return trashFullStop(record, decision);
        if (trashed.where === "unreadable") {
          decision.unreadableStop = true;
          return decision;
        }
        if (trashed.entry !== null) decision.trash.push(trashed.entry);
        addMark(record, "earlier-text-in-trash");
      }
    }
    if (!(await takeRemote(check, vaultId, record, remote, digest, count, decision.trash))) return trashFullStop(record, decision);
    if (cameBackAfterDelete) addMark(record, "back-after-delete");
    return decision;
  }

  /** One decision for a version that comes from the server (a pull item, or the current of a 409). */
  async function applyRemote(check: Check, vaultId: string, stored: StoredItem | null, remote: ItemDto, report: Report): Promise<Decision> {
    const record = stored === null ? freshRecord(vaultId, remote.id) : stored;
    const before = snapshotOf(record);
    // A last synced version that does not open is taken back from a trash copy
    // of the same container, when there is one that opens: every road below
    // compares with it. A version the device has already is not a change.
    if (remote.deleted || !holdsBase(record) || remote.revision > record.server.revision) {
      await baseOpens(check, vaultId, record);
      check();
    }
    const decision = remote.deleted ? await applyTombstone(vaultId, record, remote, check) : await applyLive(check, vaultId, record, remote, report);
    check();
    decision.note = { record, before };
    if (decision.trashFullStop === true) giveBack(record, before);
    else if (decision.unreadableStop === true) {
      decision.trash = []; // the rule is not carried out in any part
      giveBack(record, before, "unreadable");
    } else if (record.pendingDelete === null && record.marks.some(isWaitMark)) {
      // The version ended a delete that waited, or took the place of a
      // container that did not open. The mark that said why goes with it,
      // unless the note is on the list of the changes that wait.
      const waiting = (await requireVault(check, vaultId)).reAsk ?? [];
      check();
      if (!waiting.includes(record.id)) await waitIsOver(check, decision);
    }
    return decision;
  }

  /** r6: is this remote version valid (opens, meta of section 3, text and count line)? No count comparison, no id comparison. */
  async function validVersion(check: Check, remote: ItemDto): Promise<{ ok: true } | { ok: false }> {
    const passed = await containerPassesChecks(check, remote.id, remote.blob ?? new Uint8Array(), remote.dek_wrapped ?? "");
    return passed.ok ? { ok: true } : { ok: false };
  }

  // --- 4.1: the pull half ----------------------------------------------------

  /**
   * One event-loop turn, so a session change made between awaits is observed
   * at the next check. A message channel is in every browser and in node;
   * `setImmediate` is in node only, and a browser slows down timers in a tab
   * that is not in front.
   */
  function loopTurn(): Promise<void> {
    return new Promise((resolve) => {
      const { port1, port2 } = new MessageChannel();
      port1.onmessage = () => {
        port1.close();
        resolve();
      };
      port2.postMessage(null);
    });
  }

  /** Answers the waiting ids for which the server says it has no such item (see pushHalf). */
  async function pullHalf(vaultId: string, check: Check, report: Report): Promise<Set<string>> {
    const vault = await requireVault(check, vaultId);
    check();
    let since = vault.cursor;
    // Section 9, "Deletes": the ids whose change waits for the trash, the one
    // that has waited longest first. Those that waited before this run are
    // asked for again after the pages.
    let waiting: string[] = vault.reAsk ?? [];
    const waitedBefore = waiting;
    for (;;) {
      await loopTurn();
      check();
      const page = await transport.pull(vaultId, since, PULL_PAGE);
      check();
      if (!page.ok) {
        await stopForRefusal(check, page.refusal, vaultId);
        throw new Stop("internal"); // stopForRefusal never returns
      }
      check();
      let soFar: Decision[] = [];
      const stoppedIds = new Set<string>();
      const decidedIds = new Set<string>();
      for (const remote of page.value.items) {
        if (soFar.some((one) => one.trash.length > 0)) {
          // Section 9: the bound of the trash counts the copies on disk, so
          // the copies of this page are written before the next item is
          // decided. The cursor does not move yet: a run that ends here
          // pulls the page again.
          let stopped: string[] = []; // a second try of the write decides again, so the last answer counts
          await commitDecisions(check, vaultId, soFar, report, (_change, waits) => { stopped = waits; });
          for (const id of stopped) stoppedIds.add(id);
          soFar = [];
        }
        const stored = await store.getItem(vaultId, remote.id);
        check();
        let decision: Decision;
        try {
          decision = await applyRemote(check, vaultId, stored, remote, report);
          check();
        } catch (error) {
          if (error instanceof Stop) throw error;
          if (error instanceof AccountMoved) throw error;
          // B3: one item that cannot be decided does not stop the vault.
          report.skipped += 1;
          continue;
        }
        if (waiting.includes(remote.id)) await waitIsOver(check, decision);
        decidedIds.add(remote.id);
        if (decision.changed) report.pulled += 1;
        report.refused += decision.refused;
        soFar.push(decision);
      }
      // The cursor moves past the changes that stopped, so the pull never
      // brings them back: the list of the waiting ones goes in the same
      // commit. One carried out by this page waits no more.
      let next = waiting;
      await commitDecisions(check, vaultId, soFar, report, (change, waits) => {
        const stopped = new Set([...stoppedIds, ...waits]); // of this try only
        change.cursor = page.value.cursor;
        next = waiting.filter((id) => stopped.has(id) || !decidedIds.has(id));
        for (const id of stopped) if (!next.includes(id)) next.push(id);
        if (next.length !== waiting.length || next.some((id, at) => id !== waiting[at])) change.reAsk = next;
      });
      waiting = next;
      since = page.value.cursor;
      if (!page.value.has_more) break;
    }
    // Section 9, "Deletes": the client asks for a waiting item again (API
    // `GET`) in every run until its change is carried out, for at most 100
    // items in one run, the one that has waited longest first.
    const notOnServer = new Set<string>();
    for (const id of waitedBefore.filter((one) => waiting.includes(one)).slice(0, MAX_REASK_PER_RUN)) {
      await loopTurn();
      check();
      const fetched = await transport.getItem(vaultId, id);
      check();
      if (!fetched.ok) {
        // "A read that fails changes nothing: the item is asked for again in
        // the next run." An answer about this one item does not stop the
        // others; every other refusal ends the run, as for a page.
        if (fetched.refusal.code === "item_not_found") {
          notOnServer.add(id);
          // Neither the server nor this device has the item: nothing waits.
          const held = await store.getItem(vaultId, id);
          check();
          if (held === null) {
            waiting = waiting.filter((one) => one !== id);
            await commit(check, { vaultId, reAsk: waiting });
            check();
          }
        }
        if (fetched.refusal.code === "item_not_found" || fetched.refusal.code === "bad_response" || fetched.refusal.code === "server_error") continue;
        await stopForRefusal(check, fetched.refusal, vaultId);
        throw new Stop("internal"); // stopForRefusal never returns
      }
      const stored = await store.getItem(vaultId, id);
      check();
      let again: Decision;
      try {
        again = await applyRemote(check, vaultId, stored, fetched.value, report);
        check();
        await waitIsOver(check, again);
      } catch (error) {
        if (error instanceof Stop) throw error;
        if (error instanceof AccountMoved) throw error;
        // B3: one item that cannot be decided does not stop the vault; it waits on.
        report.skipped += 1;
        continue;
      }
      let left = waiting;
      await commitDecisions(check, vaultId, [again], report, (change, waits) => {
        left = waits.includes(id) ? waiting : waiting.filter((one) => one !== id);
        if (left !== waiting) change.reAsk = left;
      });
      waiting = left;
      if (again.changed) report.pulled += 1;
      report.refused += again.refused;
    }
    return notOnServer;
  }

  // --- 4.4 and 4.5: the push half ---------------------------------------------

  interface PushContext {
    noMoreCreates: boolean;
    noMoreVersions: boolean;
    noMoreDeletes: boolean;
  }

  /**
   * 4.4's create-409: a copy of itself stops; an equal item is adopted;
   * otherwise the local text becomes a conflict copy, made once.
   */
  async function createConflict409(
    check: Check,
    vaultId: string,
    record: StoredItem,
    current: { kind: "item"; item: ItemDto } | null,
    report: Report,
  ): Promise<{ copyIds: string[] }> {
    const pending = record.pending;
    if (pending === null) throw new Stop("internal");
    // U4 (ruling of 22 Dec): a pending that does not open stays on the
    // device — nothing goes to the trash, the id does not take the current,
    // and the item is not pushed. The mark `unreadable` is committed so it
    // reaches the note.
    try {
      await openContainer(crypto.open, pending.blob, pending.dekWrapped);
      check();
    } catch (error) {
      if (error instanceof Stop || error instanceof AccountMoved) throw error;
      addMark(record, "unreadable");
      record.updatedAt = now();
      await commit(check, { vaultId, items: [record] });
      check();
      return { copyIds: [] };
    }
    if (pending.copyOf !== null) {
      // The create of a conflict copy got a 409: the client stops.
      record.pending = { ...pending, neverPush: true };
      addMark(record, "conflict-copy-not-pushed");
      await commit(check, { vaultId, items: [record] });
      check();
      return { copyIds: [] };
    }
    let pendingText: string | null = null;
    if (current !== null && !current.item.deleted && current.item.blob !== null && current.item.dek_wrapped !== null) {
      const currentOpen = await openContainer(crypto.open, current.item.blob, current.item.dek_wrapped);
      check();
      const pendingOpen = await openContainer(crypto.open, pending.blob, pending.dekWrapped);
      check();
      pendingText = decodeUtf8(pendingOpen.plaintext);
      // r7 section 3 and "A create that gets a 409": a current whose meta has
      // no id, or another id, is not "the same text as the local one" — the
      // local text becomes a conflict copy below.
      const anotherNote = currentOpen.meta.id !== current.item.id;
      if (!anotherNote && sameTextWithoutCount(decodeUtf8(currentOpen.plaintext), pendingText)) {
        // The push went through and the answer was lost: adopt the item
        // (contract r7: the same text, line for line with the count line left out).
        record.base = { blob: copyBytes(current.item.blob), dekWrapped: current.item.dek_wrapped };
        record.server = remoteMeta(current.item);
        record.highestCount = pending.count;
        record.highestCountDigest = await sha256hex(check, current.item.blob);
        check();
        record.pending = null;
        await commit(check, { vaultId, items: [record] });
        check();
        return { copyIds: [] };
      }
    }
    if (pendingText === null) {
      const pendingOpen = await openContainer(crypto.open, pending.blob, pending.dekWrapped);
      check();
      pendingText = decodeUtf8(pendingOpen.plaintext);
    }
    // The same local state was restored twice, or another device holds that id.
    const currentLive = current !== null && !current.item.deleted && current.item.blob !== null && current.item.dek_wrapped !== null;
    const currentCount = currentLive ? await countOfContainer(check, current.item.blob as Uint8Array, current.item.dek_wrapped as string) : 0;
    check();
    const digest = current !== null && current.item.blob !== null ? await sha256hex(check, current.item.blob) : "";
    check();
    let removed = false;
    let stopped: "trash-full" | "unreadable" | null = null;
    const before = snapshotOf(record);
    const trash: TrashEntry[] = [];
    // The third rule of Conflicts: the container of the last version this
    // device synced goes to the trash first, as B4 does it, unless its text is
    // the text that stays. A device holds one here when the server lost the
    // item and the edit was sent once more as a create.
    const baseToTrash = async (textThatStays: string): Promise<"none" | "in-trash" | "unreadable" | "trash-full"> => {
      if (record.base === null) return "none";
      let baseText: string | null = null;
      try {
        const baseOpen = await openContainer(crypto.open, record.base.blob, record.base.dekWrapped);
        check();
        baseText = decodeUtf8(baseOpen.plaintext);
      } catch (error) {
        if (error instanceof Stop || error instanceof AccountMoved) throw error;
      }
      if (baseText !== null && sameTextWithoutCount(baseText, textThatStays)) return "none";
      const copy = await baseCopyForDelete(check, vaultId, record, record.base, trash);
      check();
      if (copy === "trash-full" || copy === "unreadable") return copy;
      if (copy !== null) trash.push(copy);
      return "in-trash";
    };
    const take = async () => {
      if (current === null) {
        // Low-1 of 22 Dec: the record leaves, and the last synced version and
        // the kept-aside one go to the trash first, as every clearing road does.
        const sent = await baseToTrash(pendingText);
        if (sent === "unreadable") stopped = "unreadable";
        else if (sent === "trash-full" || !(await clearAside(check, vaultId, record, trash))) stopped = "trash-full";
        removed = true; // the record's text lives on in the copy
        return;
      }
      if (current.item.deleted) {
        record.server = remoteMeta(current.item);
        return;
      }
      if (currentLive) {
        const currentOpen = await openContainer(crypto.open, current.item.blob as Uint8Array, current.item.dek_wrapped as string);
        check();
        const sent = await baseToTrash(decodeUtf8(currentOpen.plaintext));
        if (sent === "unreadable") stopped = "unreadable";
        else if (sent === "trash-full" || !(await takeRemote(check, vaultId, record, current.item, digest, currentCount, trash))) stopped = "trash-full";
        else if (sent === "in-trash") addMark(record, "earlier-text-in-trash");
      } else record.server = remoteMeta(current.item);
    };
    const made = await makeConflictCopy(check, vaultId, record, pendingText, take);
    check();
    // Section 9: the rule is not carried out — the device keeps what it holds,
    // nothing goes to the trash, and the note is marked: the trash is full, or
    // the last synced version does not open. The edit aims at the revision this
    // device synced last again (it was sent as a create), and a change the
    // server showed is asked for again.
    const ruleStops = async (mark: "trash-full" | "unreadable"): Promise<{ copyIds: string[] }> => {
      giveBack(record, before, mark);
      if (record.pending !== null) record.pending = { ...record.pending, pushAtRevision: record.server?.revision ?? 0 };
      const stop: VaultCommit = { vaultId, items: [record] };
      if (current !== null) {
        const waiting = (await requireVault(check, vaultId)).reAsk ?? [];
        check();
        if (!waiting.includes(record.id)) stop.reAsk = [...waiting, record.id];
      }
      await commit(check, stop);
      check();
      return { copyIds: [] };
    };
    if (stopped !== null) return ruleStops(stopped);
    const change: VaultCommit = { vaultId };
    if (made.copyRecord !== null) {
      change.items = [made.copyRecord];
      if (removed) Object.assign(change, { removedItems: [record.id] }, await waitEnds(check, vaultId, record.id));
      else change.items.push(record);
    } else {
      // No copy could be named: the pending stays (neverPush), so the record stays.
      change.items = [record];
    }
    if (trash.length > 0) change.trash = trash;
    try {
      await commit(check, change);
    } catch (error) {
      check();
      if (trash.length === 0) throw error;
      return ruleStops("trash-full"); // the write failed
    }
    check();
    if (made.copyRecord !== null) report.conflictCopies += 1;
    return { copyIds: made.copyId !== null ? [made.copyId] : [] };
  }

  /**
   * 4.4: push one item's pending version, with at most three attempts.
   * `firstAttempt` is above 1 when this run sent a DELETE for the item: the
   * three requests of section 9 are for the item, a version or a delete.
   */
  async function pushPendingVersion(
    vaultId: string,
    record: StoredItem,
    report: Report,
    ctx: PushContext,
    check: Check,
    firstAttempt = 1,
  ): Promise<string[]> {
    const copyIds: string[] = [];
    for (let attempt = firstAttempt; attempt <= MAX_PUSH_ATTEMPTS; attempt += 1) {
      check();
      const pending = record.pending;
      if (pending === null || pending.neverPush) return copyIds;
      if (ctx.noMoreCreates && pending.pushAtRevision === 0) return copyIds;
      if (ctx.noMoreVersions) return copyIds;
      // F2: the one place that keeps an unreadable container of this device
      // from reaching the server. A pending that does not open follows U2
      // (ruling of 22 Dec): it stays on the device as a version that is not
      // pushed, the mark `unreadable` is set, nothing goes to the trash, and
      // the item is not pushed.
      try {
        await openContainer(crypto.open, pending.blob, pending.dekWrapped);
        check();
      } catch (error) {
        if (error instanceof Stop || error instanceof AccountMoved) throw error;
        addMark(record, "unreadable");
        record.updatedAt = now();
        await commit(check, { vaultId, items: [record] });
        check();
        return copyIds;
      }
      const result = await transport.putItem(vaultId, record.id, {
        container: pending.blob,
        dek_wrapped: pending.dekWrapped,
        expected_revision: pending.pushAtRevision,
      });
      check();
      if (result.ok) {
        // Success: the pending becomes the base.
        record.base = { blob: copyBytes(pending.blob), dekWrapped: pending.dekWrapped };
        record.highestCount = pending.count;
        record.highestCountDigest = await sha256hex(check, pending.blob);
        check();
        record.server = metaOf(result.value.meta);
        record.pending = null;
        // The note holds the version that was opened for this push, and nothing else.
        if (!((await requireVault(check, vaultId)).reAsk ?? []).includes(record.id)) dropWaitMarks(record);
        record.updatedAt = now();
        await commit(check, { vaultId, items: [record] });
        check();
        report.pushed += 1;
        return copyIds;
      }
      const refusal = result.refusal;
      if (refusal.code === "revision_conflict") {
        if (attempt === MAX_PUSH_ATTEMPTS) {
          // r7 line 234: at most three requests to push one item in one run.
          // The body of the third answer is left for the next run: nothing of
          // it is applied, and the note is marked.
          addMark(record, "push-stopped");
          record.updatedAt = now();
          await commit(check, { vaultId, items: [record] });
          check();
          return copyIds;
        }
        let current: { kind: "item"; item: ItemDto } | null = refusal.current !== null && refusal.current.kind === "item" ? refusal.current : null;
        if (refusal.current !== null && refusal.current.kind === "meta") {
          // The server could add only the metadata: fetch the item first.
          const fetched = await transport.getItem(vaultId, record.id);
          check();
          if (!fetched.ok) {
            if (fetched.refusal.code === "item_not_found") current = null;
            else {
              await stopForRefusal(check, fetched.refusal, vaultId);
              return copyIds; // stopForRefusal never returns
            }
          } else {
            current = { kind: "item", item: fetched.value };
          }
        }
        if (current === null) {
          if (pending.pushAtRevision >= 1) {
            // The server lost the item: the same container is sent once more as a create.
            record.pending = { ...pending, pushAtRevision: 0 };
            await commit(check, { vaultId, items: [record] });
            check();
            continue;
          }
          const made = await createConflict409(check, vaultId, record, null, report);
          check();
          copyIds.push(...made.copyIds);
          return copyIds;
        }
        if (current.item.deleted) {
          // A tombstone: A2, then the push is tried again.
          const decision = await applyRemote(check, vaultId, record, current.item, report);
          check();
          report.refused += decision.refused;
          await writeDecision(check, vaultId, decision, report);
          check();
          if (changeWaits(decision)) return copyIds; // section 9: no push for it, the change waits
          continue;
        }
        if (pending.pushAtRevision === 0) {
          if (pending.copyOf === null) {
            // r6: a current that section 9 refuses is answered once, as a replace (C1); it is never taken as the note.
            const verdict = await validVersion(check, current.item);
            check();
            if (!verdict.ok) {
              const decision = await applyRemote(check, vaultId, record, current.item, report);
              check();
              report.refused += decision.refused;
              await writeDecision(check, vaultId, decision, report);
              check();
              if (changeWaits(decision)) return copyIds; // section 9: no push for it, the change waits
              if (record.pending !== null && !record.pending.neverPush) continue; // the answer is pushed as a replace
              return copyIds;
            }
          }
          const made = await createConflict409(check, vaultId, record, current, report);
          check();
          copyIds.push(...made.copyIds);
          return copyIds;
        }
        // A live item: applyRemote decides.
        const decision = await applyRemote(check, vaultId, record, current.item, report);
        check();
        report.refused += decision.refused;
        await writeDecision(check, vaultId, decision, report);
        check();
        if (changeWaits(decision)) return copyIds; // section 9: no push for it, the change waits
        if (decision.copyId !== null) copyIds.push(decision.copyId);
        if (record.pending !== null && !record.pending.neverPush) {
          // r6: a pending that stays is pushed at the revision the server reports.
          if (record.pending.pushAtRevision !== current.item.revision) {
            record.pending = { ...record.pending, pushAtRevision: current.item.revision };
            await commit(check, { vaultId, items: [record] });
            check();
          }
          continue; // ours, merged, an answer or a kept-own: the push is tried again
        }
        return copyIds; // adopted, copied or stopped: done
      }
      if (refusal.code === "item_limit_reached") {
        addMark(record, "vault-full");
        await commit(check, { vaultId, items: [record] });
        check();
        ctx.noMoreCreates = true;
        return copyIds;
      }
      if (refusal.code === "storage_limit") {
        addMark(record, "storage-limit");
        await commit(check, { vaultId, items: [record] });
        check();
        throw new Stop("storage-limit");
      }
      if (refusal.code === "item_too_large") {
        // Section 9, "Other answers to a write": this one note is over the
        // size limit; the account's storage is not. The version stays,
        // marked, and nothing more goes out for it in this run — the other
        // notes still go.
        addMark(record, "too-large");
        await commit(check, { vaultId, items: [record] });
        check();
        return copyIds;
      }
      if (refusal.code === "item_not_found") {
        if (pending.pushAtRevision >= 1) {
          // Section 9, "Other answers to a write": the server holds no row
          // for the id. What is held stays, and the next run sends the
          // version as a create — the persisted revision 0 is the create.
          record.pending = { ...pending, pushAtRevision: 0 };
          record.updatedAt = now();
          await commit(check, { vaultId, items: [record] });
          check();
          return copyIds;
        }
        await stopForRefusal(check, refusal, vaultId);
        return copyIds;
      }
      if (refusal.code === "bad_request") {
        // Section 9, "Other answers of the API": the server refused the
        // request as malformed. The version stays, marked, and this run
        // sends no more versions.
        addMark(record, "server-refused");
        record.updatedAt = now();
        await commit(check, { vaultId, items: [record] });
        check();
        ctx.noMoreVersions = true;
        return copyIds;
      }
      if (refusal.code === "rate_limited") await stopRateLimited(refusal);
      await stopForRefusal(check, refusal, vaultId);
    }
    return copyIds;
  }

  /** 4.5: push one item's pending delete. */
  async function pushPendingDelete(
    vaultId: string,
    record: StoredItem,
    report: Report,
    ctx: PushContext,
    check: Check,
  ): Promise<string[]> {
    if (ctx.noMoreDeletes) return [];
    // Section 9: when the trash cannot take a copy the delete needs, the
    // delete waits. The note keeps what it holds and is marked, nothing goes
    // to the trash, and the delete is tried again in the next run. The other
    // notes are still pushed.
    const deleteWaits = async (before: StoredItem, mark: "trash-full" | "unreadable" = "trash-full"): Promise<void> => {
      giveBack(record, before, mark);
      await commit(check, { vaultId, items: [record] });
      check();
    };
    // Contract section 9: the delete is done. The entries the delete made keep
    // their entryId and gain the tombstone's revision, in this same commit; no
    // second entry is made. An entry that was purged is not made again.
    const finishDelete = async (meta: ServerState): Promise<void> => {
      const entries: TrashEntry[] = [];
      for (const entry of record.pendingDelete === null ? [] : await waitingDeleteEntries(check, vaultId, record.pendingDelete)) {
        // This writes the copy again with the bytes read here. When they do
        // not open, the copy on the disk stays as it is, without its new
        // revision: the record holds that revision too.
        if ((await saveCountOf(check, record.id, entry)) !== null) entries.push({ ...entry, tombstoneRevision: meta.revision });
      }
      record.base = null;
      record.server = meta;
      record.pendingDelete = null;
      dropWaitMarks(record);
      record.updatedAt = now();
      try {
        await commit(check, { vaultId, items: [record], ...(entries.length > 0 ? { trash: entries } : {}) });
      } catch (error) {
        check();
        if (entries.length === 0) throw error;
        // The copies are on disk already; only their new revision was not
        // written, and the record holds that revision too.
        await commit(check, { vaultId, items: [record] });
      }
      check();
      report.pushed += 1;
    };
    // The server has no row for the item (or the delete was never pushed): the
    // item is removed, and the entries the delete made stay as they are
    // (contract section 9). The kept-aside version goes to the trash first, as
    // on every clearing road (Low-1 of 22 Dec).
    const removeItemNoRow = async (ended: Pick<VaultCommit, "reAsk"> = {}): Promise<void> => {
      const trash: TrashEntry[] = [];
      const before = snapshotOf(record);
      if (!(await clearAside(check, vaultId, record, trash))) return deleteWaits(before);
      try {
        await commit(check, { vaultId, removedItems: [record.id], ...(trash.length > 0 ? { trash } : {}), ...ended });
      } catch (error) {
        check();
        if (trash.length === 0) throw error;
        return deleteWaits(before); // the write failed
      }
      check();
      report.pushed += 1;
    };
    // When the last synced version does not open, the note takes the good
    // container of its trash copy back, so the delete goes on with that one.
    const opens = await baseOpens(check, vaultId, record);
    check();
    // Section 9: "every trash copy a delete needs is written ... before
    // anything is sent, and the delete is sent only when they are on disk". A
    // delete an older app stored can lack the copy of the last synced version.
    if (deleteLacksBaseCopy(record)) {
      const before = snapshotOf(record);
      const copy = await baseCopyForDelete(check, vaultId, record, record.base, []);
      check();
      if (copy === "trash-full" || copy === "unreadable") {
        await deleteWaits(before, copy);
        return [];
      }
      if (copy !== null) {
        record.pendingDelete = record.pendingDelete.ofPending === true
          ? { ...record.pendingDelete, baseEntryId: copy.entryId }
          : { ...record.pendingDelete, trashEntryId: copy.entryId };
        record.updatedAt = now();
        try {
          await commit(check, { vaultId, items: [record], trash: [copy] });
        } catch {
          check();
          await deleteWaits(before); // the write failed
          return [];
        }
        check();
      }
    }
    // Section 9: "Every trash copy opens". No delete is sent on a copy that
    // does not: it would be the only one left. Nor when the user removed the
    // copy and the last synced version does not open: that container stays on
    // the device, and the delete waits.
    if (!opens || (record.pendingDelete !== null && (await holdsUnreadable(check, record.id, await waitingDeleteEntries(check, vaultId, record.pendingDelete))))) {
      await deleteWaits(snapshotOf(record), "unreadable");
      return [];
    }
    // At most three attempts per item per cycle. A refused or replayed current
    // takes C0': the delete stays and aims at the revision the server reports,
    // and the DELETE is sent again at that revision in this same call.
    for (let attempt = 1; attempt <= MAX_PUSH_ATTEMPTS; attempt += 1) {
      check();
      if (record.pendingDelete === null) return []; // a decision in this loop dropped the delete
      const atRevision = record.pendingDelete.atRevision;
      if (atRevision === 0) {
        // Never pushed: the item is removed.
        await removeItemNoRow();
        return [];
      }
      const result = await transport.deleteItem(vaultId, record.id, atRevision);
      check();
      if (result.ok) {
        await finishDelete(metaOf(result.value));
        return [];
      }
      const refusal = result.refusal;
      if (refusal.code === "revision_conflict") {
        if (attempt === MAX_PUSH_ATTEMPTS) {
          // r7 line 234: at most three requests in one run. The third answer's
          // body is left for the next run; the waiting delete stays.
          addMark(record, "push-stopped");
          record.updatedAt = now();
          await commit(check, { vaultId, items: [record] });
          check();
          return [];
        }
        let current: { kind: "item"; item: ItemDto } | null = refusal.current !== null && refusal.current.kind === "item" ? refusal.current : null;
        if (refusal.current !== null && refusal.current.kind === "meta") {
          const fetched = await transport.getItem(vaultId, record.id);
          check();
          if (!fetched.ok) {
            if (fetched.refusal.code === "item_not_found") {
              current = null; // the server has no row: as for r = 0
            } else {
              await stopForRefusal(check, fetched.refusal, vaultId);
              return []; // stopForRefusal never returns
            }
          } else {
            current = { kind: "item", item: fetched.value };
          }
        }
        if (current !== null && current.item.deleted) {
          // As success: the server already holds the tombstone this device asked for.
          await finishDelete(remoteMeta(current.item));
          return [];
        }
        if (current === null) {
          // The server has no row: as for r = 0.
          await removeItemNoRow(await waitEnds(check, vaultId, record.id));
          return [];
        }
        // A live item: the current is judged first, with the delete untouched.
        // A refused or replayed current takes C0': the delete stays, aims at the
        // revision the server reports, and the DELETE is sent again here. A
        // changed, valid current takes B5 or rebirth, which drop the delete.
        const decision = await applyRemote(check, vaultId, record, current.item, report);
        check();
        report.refused += decision.refused;
        await writeDecision(check, vaultId, decision, report);
        check();
        if (changeWaits(decision)) return []; // section 9: the change waits, and the delete with it
        if (record.pendingDelete !== null) continue;
        // The delete is dropped. An edit that is a live text again is sent as
        // any other: over the version it started from, or as its copy.
        if (decision.copyId !== null) return [decision.copyId];
        return pushPendingVersion(vaultId, record, report, ctx, check, attempt + 1);
      }
      if (refusal.code === "item_not_found") {
        // The server has no row: as for r = 0.
        await removeItemNoRow(await waitEnds(check, vaultId, record.id));
        return [];
      }
      if (refusal.code === "bad_request") {
        // Section 9, "Other answers of the API": the server refused the
        // request as malformed. The delete stays, marked, and this run sends
        // no more deletes.
        addMark(record, "server-refused");
        record.updatedAt = now();
        await commit(check, { vaultId, items: [record] });
        check();
        ctx.noMoreDeletes = true;
        return [];
      }
      if (refusal.code === "rate_limited") await stopRateLimited(refusal);
      await stopForRefusal(check, refusal, vaultId);
      return []; // stopForRefusal never returns
    }
    return [];
  }

  /**
   * Section 9: while the change of an item waits for the trash, the device
   * "sends nothing for it". `notOnServer` holds the waiting ids the server
   * said it does not have, in this run: no change from the server can come
   * for those, so an edit of one is pushed and never held back for good.
   */
  async function pushHalf(vaultId: string, check: Check, report: Report, notOnServer: Set<string> = new Set()): Promise<void> {
    const vault = await requireVault(check, vaultId);
    check();
    const held = new Set((vault.reAsk ?? []).filter((id) => !notOnServer.has(id)));
    const items = await store.listItems(vaultId);
    check();
    const ctx: PushContext = { noMoreCreates: false, noMoreVersions: false, noMoreDeletes: false };
    const queue: string[] = [];
    const seen = new Set<string>();
    for (const item of items) {
      const work = (item.pending !== null && !item.pending.neverPush) || item.pendingDelete !== null;
      if (work && !held.has(item.id) && !seen.has(item.id)) {
        seen.add(item.id);
        queue.push(item.id);
      }
    }
    const alsoPush = (copyIds: string[]): void => {
      for (const copyId of copyIds) {
        if (seen.has(copyId)) continue;
        seen.add(copyId);
        queue.push(copyId);
      }
    };
    while (queue.length > 0) {
      await loopTurn();
      check();
      const id = queue.shift() as string;
      const record = await store.getItem(vaultId, id);
      check();
      if (record === null) continue;
      if (record.pending !== null && !record.pending.neverPush) {
        alsoPush(await pushPendingVersion(vaultId, record, report, ctx, check));
        check();
      } else if (record.pendingDelete !== null) {
        alsoPush(await pushPendingDelete(vaultId, record, report, ctx, check));
        check();
      }
    }
  }

  async function purgeTrash(check: Check, vaultId: string): Promise<void> {
    const entries = await store.listTrashInfo(vaultId);
    check();
    const expired = entries.filter((entry) => entry.deletedAt + TRASH_KEEP_MS <= now()).map((entry) => entry.entryId);
    if (expired.length > 0) await store.removeTrash(expired);
    check();
  }

  /** The commit of a delete the user makes. Section 9: refused when the write of its trash copies fails, and nothing changes. */
  async function commitDelete(check: Check, change: VaultCommit): Promise<void> {
    try {
      await commit(check, change);
    } catch (error) {
      check();
      if ((change.trash ?? []).length === 0) throw error;
      throw new Stop("trash-full");
    }
    check();
  }

  // --- 4.2: saving on this device ---------------------------------------------

  type PreparedSave = { ok: true; text: string; path: string } | { ok: false; code: SyncCode };

  /** The shared steps of createNote and saveNote: validate, check the paths, size before encrypting. */
  async function prepareSave(vaultId: string, text: string, existing: StoredItem | null, id: string, check: Check): Promise<PreparedSave> {
    const normalized = normalizeLineEnds(text);
    const bytes = utf8Encode(normalized);
    const read = readNote(bytes, id, {});
    if (!read.ok || read.frontMatter === null || read.unreadable !== null) return { ok: false, code: "invalid-text" };
    const pathValue = modelValue(read.frontMatter, "path");
    if (pathValue === undefined || pathValue.kind !== "string" || !isValidPath(pathValue.value).valid) return { ok: false, code: "invalid-text" };
    if (read.saveCount === null || !read.saveCount.ok) return { ok: false, code: "invalid-text" };
    const candidate = pathValue.value;

    // Path rules: another live note's path, and rule 7. They run when the save
    // creates the note or changes its path; with an unchanged path no other
    // container is opened.
    let ownPath: string | null = null;
    if (existing !== null) {
      const current = currentContainer(existing);
      if (current !== null) {
        try {
          const opened = await openContainer(crypto.open, current.blob, current.dekWrapped);
          check();
          ownPath = opened.meta.name;
        } catch (error) {
          if (error instanceof Stop || error instanceof AccountMoved) throw error;
          ownPath = null;
        }
      }
    }
    const pathChanged = ownPath === null || !samePath(ownPath, candidate);
    if (pathChanged) {
      const live = await pathsOf(vaultId);
      check();
      const taken = live.filter((one) => ownPath === null || !samePath(one, ownPath));
      if (taken.some((one) => samePath(one, candidate))) return { ok: false, code: "path-taken" };
      if (!pathMeetsRule7(candidate, prepareRule7Index(live))) return { ok: false, code: "path-rule7" };
    }

    // The size before encrypting (contract rule 5). The meta carries the id,
    // as every sealed note container does (r7 section 3).
    const metaJson = JSON.stringify({ v: 1, id, name: candidate, mime: "text/markdown", kind: "text" });
    if (!textFitsContainer(utf8Encode(metaJson).byteLength, bytes.byteLength)) return { ok: false, code: "too-large" };

    return { ok: true, text: normalized, path: candidate };
  }

  // --- 4.6: vaults -----------------------------------------------------------

  async function sealVaultName(name: string, check: Check): Promise<{ body: { name: string | null; name_dek_wrapped: string | null }; stored: { blob: Uint8Array; dekWrapped: string } | null }> {
    if (!isValidVaultName(name)) throw new Stop("invalid-name");
    const sealed = await sealContainer(crypto.seal, utf8Encode(name), { v: 1, name: "vault", mime: "text/plain", kind: "text" });
    check();
    if (sealed.blob.byteLength > 4096) throw new Stop("too-large");
    return {
      body: { name: b64EncodeStandard(sealed.blob), name_dek_wrapped: sealed.dekWrapped },
      stored: { blob: sealed.blob, dekWrapped: sealed.dekWrapped },
    };
  }

  function nullNameBody(): { name: string | null; name_dek_wrapped: string | null } {
    return { name: null, name_dek_wrapped: null };
  }

  // --- one public call at a time for each vault ------------------------------

  /**
   * One public call at a time for each vault: a call made while another call
   * of the same vault runs waits for it (ok or not ok) and starts after it,
   * in the order the calls were made. A call for another vault does not wait,
   * and `syncVaultList` and `createVault` take no vault, so they never wait.
   * No public call ever calls another public call (a search for `engine`
   * calls in this file finds none), so a call that holds a vault never waits
   * for one. The
   * map holds one settled tail per vault and its entry is dropped as soon as
   * nothing waits for it any more, so it never grows for ever.
   * The tabs of one browser share one store, and each tab has its own engine
   * with its own chain: when `locks` and `lockScope` are both given, the
   * call's turn also runs inside `locks.request("dropitx-vault:" +
   * lockScope + ":" + vaultId, ...)` — one call at a time per account and
   * vault across the tabs. The lock is asked for when the call reaches the
   * front of its tab's chain, and the chain of the tab stays as it is. When
   * one of the two is missing, nothing changes.
   */
  const vaultChains = new Map<string, Promise<unknown>>();

  /**
   * r7 line 245: the ids that got a keepOwn conflict copy in the run that is
   * running now (one copy per id per run), per vault. A run drops its set
   * when the run's public call starts; the calls of one vault never overlap.
   */
  const runCopiesByVault = new Map<string, Set<string>>();

  function runCopiesOf(vaultId: string): Set<string> {
    let set = runCopiesByVault.get(vaultId);
    if (set === undefined) {
      set = new Set();
      runCopiesByVault.set(vaultId, set);
    }
    return set;
  }

  function queued<T>(vaultId: string, fn: (check: Check) => Promise<T>): Promise<SyncOutcome<T>> {
    // The account guard is captured when the call is made, not when it starts:
    // when the wait ends, run checks it first and answers account-changed or
    // locked without writing anything.
    const guard = session.capture();
    const ahead = vaultChains.get(vaultId);
    const turn = (ahead ?? Promise.resolve()).then(
      () => {},
      () => {},
    );
    const answer = locks !== undefined && lockScope !== undefined
      ? turn.then(() => locks.request(`dropitx-vault:${lockScope}:${vaultId}`, () => run(guard, fn)))
      : turn.then(() => run(guard, fn));
    const guarded = answer.catch((error): SyncOutcome<T> => {
      // r7: a lock manager that rejects answers internal. Nothing of the call
      // ran, so nothing is written, and the caller never sees a throw.
      // `run` never rejects, so every rejection here is the lock manager's.
      void error;
      return { ok: false, code: "internal" };
    });
    const settled = guarded.then(
      () => {},
      () => {},
    );
    vaultChains.set(vaultId, settled);
    void settled.then(() => {
      if (vaultChains.get(vaultId) === settled) vaultChains.delete(vaultId);
    });
    return guarded;
  }

  // --- the public calls -------------------------------------------------------

  return {
    syncVaultList: () => run(session.capture(), async (check) => {
      const answer = await transport.listVaults();
      check();
      if (!answer.ok) {
        await stopForRefusal(check, answer.refusal);
        throw new Stop("internal"); // stopForRefusal never returns
      }
      check();
      const local = await store.listVaults();
      check();
      const byId = new Map(local.map((one) => [one.id, one]));
      const seen = new Set<string>();
      const upserts: StoredVault[] = [];
      let added = 0;
      for (const remote of answer.value.vaults) {
        seen.add(remote.id);
        const known = byId.get(remote.id);
        const name = remote.name === null
          ? null
          : { blob: atobBytes(remote.name), dekWrapped: remote.name_dek_wrapped as string };
        if (known === undefined) {
          upserts.push({ id: remote.id, name, cursor: 0, goneOnServer: false, createdAt: now(), updatedAt: now() });
          added += 1;
        } else {
          upserts.push({ ...known, name, goneOnServer: false, updatedAt: now() });
        }
      }
      let gone = 0;
      for (const one of local) {
        if (!seen.has(one.id)) {
          upserts.push({ ...one, goneOnServer: true });
          gone += 1;
        }
      }
      await store.putVaults(upserts);
      check();
      return { added, gone };
    }),

    createVault: (name) => run(session.capture(), async (check) => {
      let body = nullNameBody();
      let storedName: { blob: Uint8Array; dekWrapped: string } | null = null;
      if (name !== null) {
        const sealedName = await sealVaultName(name, check);
        check();
        body = sealedName.body;
        storedName = sealedName.stored;
      }
      const answer = await transport.createVault(body);
      check();
      if (!answer.ok) {
        if (answer.refusal.code === "vault_limit_reached") throw new Stop("vault-full");
        if (answer.refusal.code === "name_too_large") throw new Stop("too-large");
        if (answer.refusal.code === "rate_limited") await stopRateLimited(answer.refusal);
        await stopForRefusal(check, answer.refusal);
        throw new Stop("internal"); // stopForRefusal never returns
      }
      check();
      const remote = answer.value;
      const record: StoredVault = {
        id: remote.id,
        name: storedName,
        cursor: remote.cursor,
        goneOnServer: false,
        createdAt: now(),
        updatedAt: now(),
      };
      await store.putVaults([record]);
      check();
      return record;
    }),

    renameVault: (vaultId, name) => queued(vaultId, async (check) => {
      let body = nullNameBody();
      let storedName: { blob: Uint8Array; dekWrapped: string } | null = null;
      if (name !== null) {
        const sealedName = await sealVaultName(name, check);
        check();
        body = sealedName.body;
        storedName = sealedName.stored;
      }
      const answer = await transport.renameVault(vaultId, body);
      check();
      if (!answer.ok) {
        if (answer.refusal.code === "vault_not_found") {
          await markVaultGone(check, vaultId);
          check();
          throw new Stop("vault-gone");
        }
        if (answer.refusal.code === "name_too_large") throw new Stop("too-large");
        if (answer.refusal.code === "rate_limited") await stopRateLimited(answer.refusal);
        await stopForRefusal(check, answer.refusal);
        throw new Stop("internal"); // stopForRefusal never returns
      }
      check();
      const remote = answer.value;
      const local = await store.listVaults();
      check();
      const known = local.find((one) => one.id === vaultId);
      const record: StoredVault = known !== undefined
        ? { ...known, name: storedName, goneOnServer: false, updatedAt: now() }
        : { id: remote.id, name: storedName, cursor: remote.cursor, goneOnServer: false, createdAt: now(), updatedAt: now() };
      await store.putVaults([record]);
      check();
      return record;
    }),

    deleteVault: (vaultId) => queued(vaultId, async (check) => {
      const answer = await transport.deleteVault(vaultId);
      check();
      if (answer.ok) {
        await store.removeVault(vaultId);
        check();
        return null;
      }
      check();
      if (answer.refusal.code === "vault_not_found") {
        await markVaultGone(check, vaultId);
        check();
        await store.removeVault(vaultId);
        check();
        return null;
      }
      if (answer.refusal.code === "rate_limited") await stopRateLimited(answer.refusal);
      await stopForRefusal(check, answer.refusal);
      return null; // stopForRefusal never returns
    }),

    syncVault: (vaultId) => queued(vaultId, async (check) => {
      runCopiesByVault.delete(vaultId); // r7: one keepOwn copy per id per run
      await checkPaused();
      check();
      const report = blankReport();
      await requireVault(check, vaultId);
      check();
      await purgeTrash(check, vaultId);
      check();
      const notOnServer = await pullHalf(vaultId, check, report);
      check();
      await pushHalf(vaultId, check, report, notOnServer);
      check();
      return { ...report, code: "ok" as SyncCode, pausedUntil: null };
    }),

    pullVault: (vaultId) => queued(vaultId, async (check) => {
      runCopiesByVault.delete(vaultId); // r7: one keepOwn copy per id per run
      await checkPaused();
      check();
      const report = blankReport();
      await pullHalf(vaultId, check, report);
      check();
      return { ...report, code: "ok" as SyncCode, pushed: 0, pausedUntil: null };
    }),

    pushVault: (vaultId) => queued(vaultId, async (check) => {
      runCopiesByVault.delete(vaultId); // r7: one keepOwn copy per id per run
      await checkPaused();
      check();
      const report = blankReport();
      await pushHalf(vaultId, check, report);
      check();
      return { ...report, code: "ok" as SyncCode, pulled: 0, pausedUntil: null };
    }),

    createNote: (vaultId, text) => queued(vaultId, async (check) => {
      await requireVault(check, vaultId);
      check();
      const id = newId();
      const prepared = await prepareSave(vaultId, text, null, id, check);
      check();
      if (!prepared.ok) throw new Stop(prepared.code);
      const withCount = setSaveCountLine(prepared.text, 1);
      if (withCount === null) throw new Stop("invalid-text");
      const sealed = await sealNoteText(withCount, id);
      check();
      const record = freshRecord(vaultId, id);
      record.pending = {
        blob: sealed.blob,
        dekWrapped: sealed.dekWrapped,
        count: 1,
        pushAtRevision: 0,
        createdAt: now(),
        copyOf: null,
        neverPush: false,
      };
      await commit(check, { vaultId, items: [record] });
      check();
      return { id };
    }),

    saveNote: (vaultId, id, text, writtenOn) => queued(vaultId, async (check) => {
      const vault = await requireVault(check, vaultId);
      check();
      const existing = await store.getItem(vaultId, id);
      check();
      if (existing === null) throw new Stop("not-found");
      // The save drops a waiting delete and removes the trash copy it made. When
      // that copy is the only one that opens, the note takes it back first. When
      // it cannot be read now, it is not removed: the next read can work.
      const opens = existing.pendingDelete === null || (await baseOpens(check, vaultId, existing));
      const prepared = await prepareSave(vaultId, text, existing, id, check);
      check();
      if (!prepared.ok) throw new Stop(prepared.code);

      // The write of today: the save goes on the record as the device holds
      // it, at the count one higher than any seen, and it drops a waiting
      // delete with the entry it made (contract section 9).
      const saveAsToday = async (): Promise<StoredPending> => {
        const count = Math.max(existing.highestCount ?? 0, existing.pending?.count ?? 0) + 1;
        const withCount = setSaveCountLine(prepared.text, count);
        if (withCount === null) throw new Stop("invalid-text");
        const sealed = await sealNoteText(withCount, existing.id);
        check();
        return {
          blob: sealed.blob,
          dekWrapped: sealed.dekWrapped,
          count,
          pushAtRevision: existing.pending?.pushAtRevision ?? existing.server?.revision ?? 0,
          createdAt: now(),
          copyOf: existing.pending?.copyOf ?? null,
          neverPush: false, // a save by the user clears neverPush; a new 409 on the create marks it again
        };
      };
      const commitAsToday = async (pending: StoredPending): Promise<{ kind: "saved"; count: number }> => {
        const change: VaultCommit = {
          vaultId,
          items: [{ ...existing, pending, pendingDelete: null, marks: marksAfterSave(vault, existing), updatedAt: now() }],
        };
        // The last synced version is held again, so its trash copy goes, but
        // only when the version the note holds opens. An edit that the delete put in the trash is not live again: its copy stays.
        const ofBase = existing.pendingDelete?.ofPending === true ? existing.pendingDelete.baseEntryId : existing.pendingDelete?.trashEntryId;
        if (ofBase !== undefined && opens) change.removedTrash = [ofBase];
        await commit(check, change);
        check();
        return { kind: "saved", count: pending.count };
      };

      // Section 9, "The version a save was written on": a save without the
      // text it was written on is a save written on the version the device
      // holds; a device that holds no version has nothing to compare with
      // (the save is an edit made after a delete).
      const current = currentContainer(existing);
      if (writtenOn === undefined || current === null) {
        return commitAsToday(await saveAsToday());
      }

      // The text the device holds right now, for the compare. Both sides go
      // through normalizeLineEnds before the compare. A container that does
      // not open, or whose bytes are not UTF-8, is another text too.
      let currentText: string | null;
      try {
        const opened = await openContainer(crypto.open, current.blob, current.dekWrapped);
        check();
        currentText = normalizeLineEnds(decodeUtf8(opened.plaintext));
      } catch (error) {
        if (error instanceof Stop || error instanceof AccountMoved) throw error;
        currentText = null;
      }
      if (currentText !== null) {
        if (sameTextWithoutCount(prepared.text, currentText)) {
          // The save's text is the text the device holds (section 9, line 218,
          // read before line 219): nothing to save. No commit at all.
          return { kind: "already-there" };
        }
        if (sameTextWithoutCount(normalizeLineEnds(writtenOn.text), currentText)) {
          // The device still holds the text the save was written on: nothing changed for the save.
          return commitAsToday(await saveAsToday());
        }
      }
      // The version the device holds keeps the note, and the text of the save
      // becomes a conflict copy. The record of the note is not written: its
      // pending, its waiting delete, its marks and its trash entry stay as
      // they are.
      const livePaths = await pathsOf(vaultId);
      check();
      const copy = makeConflictCopyText(prepared.text, existing.id, now(), livePaths);
      if (copy === null) throw new Stop("internal"); // nothing is written
      const copyRecord = await sealConflictCopyRecord(check, vaultId, existing.id, copy);
      await commit(check, { vaultId, items: [copyRecord] });
      check();
      return { kind: "conflict-copy", copyId: copyRecord.id };
    }),

    deleteNote: (vaultId, id) => queued(vaultId, async (check) => {
      const vault = await requireVault(check, vaultId);
      check();
      const existing = await store.getItem(vaultId, id);
      check();
      if (existing === null) throw new Stop("not-found");
      if (existing.pending !== null && existing.server === null) {
        // A note that was never pushed: the container goes to the trash.
        // Section 9: the delete is refused until the trash can take the copy.
        const shown = await shownCopyForDelete(check, vaultId, existing, existing.pending);
        await commitDelete(check, { vaultId, removedItems: [id], trash: shown.trash });
        return { trashEntryId: shown.entryId };
      }
      check();
      if (existing.server !== null && existing.server.deleted) {
        // The user deletes a note that holds an edit made after the delete: the edit goes to the trash.
        if (existing.pending !== null) {
          const shown = await shownCopyForDelete(check, vaultId, existing, existing.pending);
          await commitDelete(check, {
            vaultId,
            items: [{ ...existing, pending: null, marks: marksAfterSave(vault, existing), updatedAt: now() }],
            trash: shown.trash,
          });
          return { trashEntryId: shown.entryId };
        }
        return { trashEntryId: null }; // already a tombstone here
      }
      const waiting = existing.pendingDelete;
      if (waiting !== null && waiting.trashEntryId !== undefined && existing.pending === null) {
        // The note is deleted here already. The delete that waits keeps its
        // copies as they are: it still knows which one is the user's edit, so
        // taking it back gives the note as it was before the first delete.
        const shown = await store.getTrash(vaultId, waiting.trashEntryId);
        check();
        return { trashEntryId: shown?.entryId ?? null };
      }
      // Contract section 9: the last container on this device goes to the trash
      // at once, in the same commit that records the delete — the pending when
      // there is one (the user's edit that was not pushed: the last version
      // they saw), else the base. `trashEntryId` is null only when the device
      // holds no container at all. With an edit, the base goes there too, as a
      // trash copy of its own. Section 9: the delete is refused until the
      // trash can take every copy it needs.
      const container = existing.pending ?? existing.base;
      const shown = container === null ? null : await shownCopyForDelete(check, vaultId, existing, container);
      const trash = shown === null ? [] : [...shown.trash];
      const baseCopy = existing.pending === null || existing.base === null ? null : await baseCopyForDelete(check, vaultId, existing, existing.base, trash);
      check();
      if (baseCopy === "trash-full") throw new Stop("trash-full");
      if (baseCopy === "unreadable") return refuseUnreadableDelete(check, vaultId, existing);
      if (baseCopy !== null) trash.push(baseCopy);
      const pendingDelete: StoredItem["pendingDelete"] = {
        atRevision: existing.server?.revision ?? 0,
        // The entry came from the pending (the user's edit that was not
        // pushed): taking the delete back gives that edit back.
        ...(existing.pending !== null ? { ofPending: true } : {}),
        ...(shown !== null ? { trashEntryId: shown.entryId } : {}),
        ...(baseCopy !== null ? { baseEntryId: baseCopy.entryId } : {}),
      };
      await commitDelete(check, {
        vaultId,
        items: [{ ...existing, pending: null, pendingDelete, updatedAt: now() }],
        ...(trash.length > 0 ? { trash } : {}),
      });
      return { trashEntryId: shown === null ? null : shown.entryId };
    }),

    removeFromTrash: (vaultId, entryId) => queued(vaultId, async (check) => {
      await requireVault(check, vaultId);
      check();
      const entry = await store.getTrash(vaultId, entryId);
      check();
      if (entry === null) throw new Stop("not-found");
      await store.removeTrash([entryId]);
      check();
      return null;
    }),

    restoreFromTrash: (vaultId, entryId) => queued(vaultId, async (check) => {
      await requireVault(check, vaultId);
      check();
      const entry = await store.getTrash(vaultId, entryId);
      check();
      if (entry === null) throw new Stop("not-found");
      const existing = await store.getItem(vaultId, entry.itemId);
      check();
      // Contract section 9: the entry is one that a waiting delete of its item
      // made — the user's own delete, not pushed. The delete is cancelled:
      // `pendingDelete` null and its entries removed, in one commit. No version
      // is made and nothing is sent. This check comes before the live check: a
      // record with a waiting delete still holds its base.
      const waiting = existing?.pendingDelete ?? null;
      if (existing !== null && waiting !== null && (waiting.trashEntryId === entryId || waiting.baseEntryId === entryId)) {
        // When the user had an edit that was not pushed, it is given back from
        // its entry in this same commit, whichever of the two entries the user
        // picked: the note is as it was before the delete, the edit included.
        // That entry is the only copy of the edit, so it goes only when the
        // bytes read here open. When they do not, nothing changes: the delete
        // still waits, both copies stay, and the next read can work.
        let edit: TrashEntry | null = null;
        if (waiting.ofPending === true && waiting.trashEntryId !== undefined) {
          edit = waiting.trashEntryId === entryId ? entry : await store.getTrash(vaultId, waiting.trashEntryId);
          check();
        }
        if (edit !== null && (await saveCountOf(check, existing.id, edit)) === null) throw new Stop("unreadable");
        // Its trash copies go below. When the one of the last synced version is
        // the only one that opens, the note takes it back first. When that one
        // cannot be read now, it stays in the trash and the note is marked: the
        // next read can work.
        const opens = await baseOpens(check, vaultId, existing);
        // A mark that said why the delete waited goes with the delete. One that
        // a change from the server still needs stays, and so does the one of a
        // last synced version that does not open.
        const vault = await requireVault(check, vaultId);
        if (!(vault.reAsk ?? []).includes(existing.id)) {
          dropWaitMarks(existing, opens);
        }
        if (!opens) addMark(existing, "unreadable");
        const ofBase = waiting.ofPending === true ? waiting.baseEntryId : waiting.trashEntryId;
        const record: StoredItem = edit !== null
          ? {
              ...existing,
              pending: editOfDelete(edit, existing.server?.revision ?? 0),
              pendingDelete: null,
              updatedAt: now(),
            }
          : { ...existing, pendingDelete: null, updatedAt: now() };
        await commit(check, {
          vaultId,
          items: [record],
          removedTrash: [waiting.trashEntryId, waiting.baseEntryId].filter((one) => one !== undefined).filter((one) => opens || one !== ofBase),
        });
        check();
        return { kind: "cancelled" };
      }
      let opened: Awaited<ReturnType<VaultCrypto["open"]>>;
      try {
        opened = await openContainer(crypto.open, entry.blob, entry.dekWrapped);
        check();
      } catch {
        check(); // a lock is never "unreadable"
        throw new Stop("unreadable"); // U5: the entry stays
      }
      check();
      const text = decodeUtf8(opened.plaintext);
      // r6 1.6: the note is back on this device when the record has a version of it (a base, or an unpushed edit).
      const live = existing !== null && currentContainer(existing) !== null;
      if (!live) {
        // r6 original path: the note is deleted here; the restore is its next version.
        const count = Math.max(entry.count, existing?.highestCount ?? 0) + 1;
        const withCount = setSaveCountLine(text, count);
        if (withCount === null) throw new Stop("internal");
        const withPath = await pathAwayFromOthers(check, vaultId, entry.itemId, withCount);
        check();
        if (withPath === null) throw new Stop("invalid-text");
        const pathLine = findKeyLine(withPath, "path");
        if (pathLine === null) throw new Stop("internal");
        const path = keyLineValue(pathLine.raw);
        const sealed = await sealNoteText(withPath, entry.itemId);
        check();
        const record: StoredItem = existing ?? freshRecord(vaultId, entry.itemId);
        record.pending = {
          blob: sealed.blob,
          dekWrapped: sealed.dekWrapped,
          count,
          // r6 1.6: the revision the record knows (after a C0 it is newer than the entry's tombstone).
          pushAtRevision: existing?.server?.revision ?? entry.tombstoneRevision ?? 0,
          createdAt: now(),
          copyOf: null,
          neverPush: false,
        };
        record.pendingDelete = null;
        record.updatedAt = now();
        // Section 9: "A trash copy that comes back stays in the trash for the rest of its 30 days."
        await commit(check, { vaultId, items: [record] });
        check();
        return { kind: "restored", path };
      }
      // r6: the note is back on this device (another device brought it back). The old version becomes a conflict copy; the note is not touched.
      // r7 section 9 (Deletes): when the live note has the same text as the
      // trash copy, line for line with the count line left out, there is
      // nothing to bring back: the note stays and the trash copy stays.
      const liveNote = currentContainer(existing);
      if (liveNote !== null) {
        try {
          const liveOpen = await openContainer(crypto.open, liveNote.blob, liveNote.dekWrapped);
          check();
          if (sameTextWithoutCount(decodeUtf8(liveOpen.plaintext), text)) {
            return { kind: "already-there" };
          }
        } catch (error) {
          if (error instanceof Stop || error instanceof AccountMoved) throw error;
          // the live container does not open: not the same text; the copy path decides
        }
      }
      const livePaths = await pathsOf(vaultId);
      check();
      const copy = makeConflictCopyText(setSaveCountLine(text, 1) ?? text, entry.itemId, now(), livePaths);
      if (copy === null) throw new Stop("invalid-text");
      const copyId = newId();
      const sealed = await sealContainer(crypto.seal, utf8Encode(copy.text), { v: 1, id: copyId, name: copy.path, mime: "text/markdown", kind: "text" });
      check();
      const copyRecord = freshRecord(vaultId, copyId);
      copyRecord.pending = {
        blob: sealed.blob,
        dekWrapped: sealed.dekWrapped,
        count: 1,
        pushAtRevision: 0,
        createdAt: now(),
        copyOf: entry.itemId,
        neverPush: false,
      };
      await commit(check, { vaultId, items: [copyRecord] }); // the trash copy stays, as above
      check();
      return { kind: "conflict-copy", copyId: copyRecord.id };
    }),
  };
}

function atobBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

function b64EncodeStandard(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}
