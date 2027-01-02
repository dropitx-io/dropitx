/**
 * The read side of the vault: pure functions over the store and the crypto.
 * No DOM, no network, no write, no cache — a text lives from its decrypt to
 * the caller's hands, and a view answers only what a page can show.
 *
 * The lock rule: `ctx.check()` runs after every await. When an open throws,
 * `ctx.check()` runs first; when it throws, that is the answer (`locked` or
 * `account-changed`, thrown as `ReadStopped` by the caller's check). Only
 * when it does not throw is the container "unreadable". Opens run from a
 * small pool of at most 8 in flight, so a stop seen inside the pool keeps
 * any later open from starting.
 *
 * A note is shown only when its container passes the checks the engine uses
 * before it takes a version as a note (docs/vault-item-format.md): the meta
 * has v 1, a markdown mime, kind text and the record's own id, and the text
 * is UTF-8 with a readable `dx-save-count`. Any other container is
 * "unreadable": its text is never shown as that note.
 */

import { utf8Decode } from "../crypto/bytes.ts";
import { isMarkdownMime } from "../mime.ts";
import { MAX_CONTAINER_BYTES } from "./container.ts";
import { foldCase } from "./fold.ts";
import { frontMatterTags } from "./tags.ts";
import { modelValue } from "./frontmatter.ts";
import type { FrontMatterModel } from "./frontmatter.ts";
import { readNote } from "./note.ts";
import type { NoteProblem } from "./note.ts";
import type { StoredItem, SyncMark, VaultStore } from "./store.ts";
import type { VaultCrypto } from "./sync.ts";

export type ReadStop = "locked" | "account-changed";
export type ReadResult<T> = { ok: true; value: T } | { ok: false; code: ReadStop };

export interface ReadContext {
  store: VaultStore;
  crypto: VaultCrypto;
  /** Throws `ReadStopped` when the key locked or the account moved. */
  check(): void;
}

/** The one error a read's `check` throws; it carries the read's stop code. */
export class ReadStopped extends Error {
  code: ReadStop;
  constructor(code: ReadStop) {
    super(`read stopped: ${code}`);
    this.code = code;
  }
}

export interface VaultView {
  id: string;
  name: string | null;
  nameUnreadable: boolean;
  goneOnServer: boolean;
  items: number;
  updatedAt: number;
}

export interface NoteView {
  id: string;
  path: string | null;
  title: string;
  tags: string[];
  marks: SyncMark[];
  pending: boolean;
  pendingDelete: boolean;
  /** The front matter holds a string `dx-conflict-copy-of`: another device's edit kept as a copy (rule 11). Never read from the name or the title. */
  conflictCopy: boolean;
  /** This device's pending version is marked neverPush: it stays only on this device. */
  neverPush: boolean;
  updatedAt: number;
  /** The server seq of the note's current version, for the export's same-path order (section 8). Undefined before the first sync. */
  seq?: number;
  unreadable: boolean;
  problems: NoteProblem[];
}

export interface NoteTextView {
  id: string;
  text: string;
  path: string | null;
  title: string;
  tags: string[];
  marks: SyncMark[];
  pending: boolean;
  pendingDelete: boolean;
  /** The front matter holds a string `dx-conflict-copy-of` (rule 11). Never read from the name or the title. */
  conflictCopy: boolean;
  /** The pending version is marked neverPush: it stays only on this device. */
  neverPush: boolean;
  /** The problems the format module found in this note's properties (round 1, F10); empty for an unreadable note. */
  problems: NoteProblem[];
  /** True when the container does not open, or its text is not UTF-8: the text is "" and must not reach an editor as an empty note. */
  unreadable: boolean;
}

const OPEN_POOL = 8;

function toReadResult<T>(run: () => Promise<T>): Promise<ReadResult<T>> {
  return run().then(
    (value): ReadResult<T> => ({ ok: true, value }),
    (error): ReadResult<T> => {
      if (error instanceof ReadStopped) return { ok: false, code: error.code };
      throw error;
    },
  );
}

/** The current container of a record: the pending, else the base while the server state is live. */
function currentContainer(record: StoredItem): { blob: Uint8Array; dekWrapped: string } | null {
  if (record.pending !== null) return record.pending;
  if (record.base !== null && record.server !== null && !record.server.deleted) return record.base;
  return null;
}

/** The (path, title, tags, conflict copy) of a decoded note text, as the format module reads them. Null when `readNote` cannot read the text (not UTF-8, or no readable note). */
function noteFacts(bytes: Uint8Array, id: string): { path: string | null; title: string; tags: string[]; conflictCopy: boolean; problems: NoteProblem[] } | null {
  const read = readNote(bytes, id);
  if (!read.ok || read.saveCount === null || !read.saveCount.ok) return null;
  const model: FrontMatterModel | null = read.frontMatter;
  const tags = model === null ? [] : frontMatterTags(modelValue(model, "tags"));
  // Rule 11: the key only — a string value under `dx-conflict-copy-of`. Never the name, never the title.
  const copyValue = model === null ? undefined : modelValue(model, "dx-conflict-copy-of");
  const conflictCopy = copyValue !== undefined && copyValue.kind === "string";
  return { path: read.shownPath, title: read.title, tags, conflictCopy, problems: read.problems };
}

/**
 * Runs one open of a container with the lock rule: in the catch the check
 * runs first, so a stop is never read as "unreadable". Unreadable is
 * answered only when the check passes.
 */
async function openForRead(ctx: ReadContext, blob: Uint8Array, dekWrapped: string): ReturnType<VaultCrypto["open"]> {
  try {
    const opened = await ctx.crypto.open(blob, dekWrapped);
    ctx.check();
    return opened;
  } catch (error) {
    ctx.check();
    throw error;
  }
}

/** The plaintext of the container of the note `id`, or null when the container is not a version of that note. */
async function openNote(ctx: ReadContext, id: string, container: { blob: Uint8Array; dekWrapped: string }): Promise<Uint8Array | null> {
  if (container.blob.byteLength > MAX_CONTAINER_BYTES) return null;
  const { meta, plaintext } = await openForRead(ctx, container.blob, container.dekWrapped);
  if (meta.v !== 1 || meta.id !== id || meta.kind !== "text" || !isMarkdownMime(meta.mime)) return null;
  return plaintext;
}

/**
 * A vault name has no id (the server gives the vault one after the name is
 * sealed). The exact name form keeps a note's container, put in the name's
 * place, from showing its text as a vault name.
 */
async function openVaultName(ctx: ReadContext, container: { blob: Uint8Array; dekWrapped: string }): Promise<string | null> {
  const { meta, plaintext } = await openForRead(ctx, container.blob, container.dekWrapped);
  if (meta.v !== 1 || meta.id !== undefined || meta.name !== "vault" || meta.mime !== "text/plain" || meta.kind !== "text") return null;
  return utf8Decode(plaintext);
}

/** At most 8 tasks in flight; a stop inside one keeps the next batch from starting. */
async function runPooled<T>(items: readonly T[], task: (item: T, index: number) => Promise<void>): Promise<void> {
  for (let start = 0; start < items.length; start += OPEN_POOL) {
    await Promise.all(items.slice(start, start + OPEN_POOL).map((item, offset) => task(item, start + offset)));
  }
}

export async function readVaultViews(ctx: ReadContext): Promise<ReadResult<VaultView[]>> {
  return toReadResult(async () => {
    const vaults = await ctx.store.listVaults();
    ctx.check();
    const counts = new Map<string, number>();
    for (const vault of vaults) {
      const items = await ctx.store.listItems(vault.id);
      ctx.check();
      counts.set(vault.id, items.length);
    }
    const views: VaultView[] = new Array(vaults.length);
    await runPooled(vaults, async (vault, index) => {
      let name: string | null = null;
      let nameUnreadable = false;
      if (vault.name !== null) {
        try {
          name = await openVaultName(ctx, vault.name);
          nameUnreadable = name === null;
        } catch (error) {
          if (error instanceof ReadStopped) throw error;
          nameUnreadable = true;
        }
      }
      views[index] = {
        id: vault.id,
        name,
        nameUnreadable,
        goneOnServer: vault.goneOnServer,
        items: counts.get(vault.id) ?? 0,
        updatedAt: vault.updatedAt,
      };
    });
    return views;
  });
}

function byFoldedPath(a: NoteView, b: NoteView): number {
  const aPath = a.path as string;
  const bPath = b.path as string;
  const aFolded = foldCase(aPath);
  const bFolded = foldCase(bPath);
  if (aFolded !== bFolded) return aFolded < bFolded ? -1 : 1;
  if (aPath !== bPath) return aPath < bPath ? -1 : 1;
  return 0;
}

function byId(a: NoteView, b: NoteView): number {
  if (a.id !== b.id) return a.id < b.id ? -1 : 1;
  return 0;
}

/** The view of a note whose container does not open, or whose text `readNote` cannot read as UTF-8. */
function unreadableView(record: StoredItem): NoteView {
  return {
    id: record.id,
    path: null,
    title: "",
    tags: [],
    marks: [...record.marks],
    pending: record.pending !== null,
    pendingDelete: record.pendingDelete !== null,
    conflictCopy: false,
    neverPush: false,
    updatedAt: record.updatedAt,
    unreadable: true,
    problems: [],
  };
}

export async function readNoteViews(ctx: ReadContext, vaultId: string, onProgress?: (done: number, total: number) => void): Promise<ReadResult<NoteView[]>> {
  return toReadResult(async () => {
    const items = await ctx.store.listItems(vaultId);
    ctx.check();
    const records = items.filter((item) => item.pendingDelete === null && currentContainer(item) !== null);
    const views: NoteView[] = new Array(records.length);
    let done = 0;
    const total = records.length;
    await runPooled(records, async (record, index) => {
      const current = currentContainer(record) as { blob: Uint8Array; dekWrapped: string };
      let view: NoteView;
      try {
        const plaintext = await openNote(ctx, record.id, current);
        const facts = plaintext === null ? null : noteFacts(plaintext, record.id);
        view = facts === null
          ? unreadableView(record)
          : {
              id: record.id,
              path: facts.path,
              title: facts.title,
              tags: facts.tags,
              marks: [...record.marks],
              pending: record.pending !== null,
              pendingDelete: record.pendingDelete !== null,
              conflictCopy: facts.conflictCopy,
              neverPush: record.pending !== null && record.pending.neverPush,
              updatedAt: record.updatedAt,
              seq: record.server?.seq,
              unreadable: false,
              problems: facts.problems,
            };
      } catch (error) {
        if (error instanceof ReadStopped) throw error;
        view = unreadableView(record);
      }
      views[index] = view;
      done += 1;
      if (onProgress !== undefined) onProgress(done, total);
    });
    const withPath = views.filter((view) => view.path !== null).sort(byFoldedPath);
    const withoutPath = views.filter((view) => view.path === null).sort(byId);
    return [...withPath, ...withoutPath];
  });
}

/** The text view of a note whose container does not open, or whose text is not UTF-8: "" never reaches an editor as a real note. */
function unreadableTextView(record: StoredItem): NoteTextView {
  return {
    id: record.id,
    text: "",
    path: null,
    title: "",
    tags: [],
    marks: [...record.marks],
    pending: record.pending !== null,
    pendingDelete: record.pendingDelete !== null,
    conflictCopy: false,
    neverPush: false,
    problems: [],
    unreadable: true,
  };
}

export async function readNoteText(ctx: ReadContext, vaultId: string, id: string): Promise<ReadResult<NoteTextView | { code: "not-found" }>> {
  return toReadResult(async () => {
    const record = await ctx.store.getItem(vaultId, id);
    ctx.check();
    const current = record === null ? null : currentContainer(record);
    if (record === null || current === null) return { code: "not-found" as const };
    let view: NoteTextView;
    try {
      const plaintext = await openNote(ctx, record.id, current);
      const facts = plaintext === null ? null : noteFacts(plaintext, record.id);
      view = plaintext === null || facts === null
        ? unreadableTextView(record)
        : {
            id: record.id,
            text: utf8Decode(plaintext),
            path: facts.path,
            title: facts.title,
            tags: facts.tags,
            marks: [...record.marks],
            pending: record.pending !== null,
            pendingDelete: record.pendingDelete !== null,
            conflictCopy: facts.conflictCopy,
            neverPush: record.pending !== null && record.pending.neverPush,
            problems: facts.problems,
            unreadable: false,
          };
    } catch (error) {
      if (error instanceof ReadStopped) throw error;
      view = unreadableTextView(record);
    }
    return view;
  });
}

/** How many notes the trash of a vault holds. Counted without opening any of them. */
export async function readTrashCount(ctx: ReadContext, vaultId: string): Promise<ReadResult<number>> {
  return toReadResult(async () => {
    const entries = await ctx.store.listTrashInfo(vaultId);
    ctx.check();
    return entries.length;
  });
}

/** How many deletes of a vault wait to be pushed. The note views leave those notes out. */
export async function readWaitingDeletes(ctx: ReadContext, vaultId: string): Promise<ReadResult<number>> {
  return toReadResult(async () => {
    const records = await ctx.store.listItems(vaultId);
    ctx.check();
    return records.filter((record) => record.pendingDelete !== null).length;
  });
}
