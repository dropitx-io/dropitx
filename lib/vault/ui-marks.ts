/**
 * The marks a note shows in the vault pages, and the gate of the whole
 * screen. Pure: the pages read these tables, never the store's raw marks.
 * Every mark of the store (`store.ts`) has its own name and banner text; the
 * two tables are typed so a new mark without a text does not compile. The
 * pages only read, so no text asks for an edit or a save.
 */

import type { NoteProblem } from "./note.ts";
import type { SyncMark } from "./store.ts";
import type { SyncState } from "./sync-runner.ts";

/** The store's marks, plus what the pages derive from the note itself. */
export type NoteMark = SyncMark | "conflict-copy" | "needs-fix" | "cannot-open" | "waiting" | "only-here";

export interface MarkInput {
  marks: readonly SyncMark[];
  problems: readonly NoteProblem[];
  unreadable: boolean;
  conflictCopy: boolean;
  pending: boolean;
  neverPush: boolean;
}

const NEEDS_FIX_PROBLEMS: ReadonlySet<NoteProblem> = new Set([
  "no-front-matter",
  "front-matter-unreadable",
  "path-invalid",
  "path-rule7",
  "duplicate-path",
  "meta-path-mismatch",
  "save-count-invalid",
  "title-invalid",
  "tag-invalid",
  "internal-error",
]);

const MARK_TABLE: Record<NoteMark, { name: string; banner: string | null }> = {
  "cannot-open": {
    name: "Could not be opened",
    banner: "This note did not pass its check on this device, so its text is not shown.",
  },
  "conflict-copy": {
    name: "Conflict copy",
    banner: "This is a conflict copy. Another device changed this note at the same time, so DropItX kept both versions.",
  },
  "unreadable": {
    name: "A saved copy does not open",
    banner: "A copy of this note saved on this device does not open.",
  },
  "another-note": {
    name: "Wrong note refused",
    banner: "The server sent another note in this note's place. It was refused, and this note did not change.",
  },
  "refused-version": {
    name: "Server version refused",
    banner: "A version from the server did not pass its check and was refused. This device kept its own version.",
  },
  "refused-aside": {
    name: "No good server version",
    banner: "A version from the server did not pass its check and was refused. This device has no version of its own.",
  },
  "aside-refused-gone": {
    name: "A kept version is gone",
    banner: "A version that was kept aside did not pass its check and is gone. It is not in the trash.",
  },
  "trash-full": {
    name: "Trash is full",
    banner: "The trash could not take a copy, so a change to this note is waiting. Nothing was removed.",
  },
  "edited-after-delete": {
    name: "Edited after a delete",
    banner: "This note was edited on this device after another device deleted it. The edits are kept.",
  },
  "back-after-delete": {
    name: "Back after a delete",
    banner: "This note was deleted, then brought back by another device. The copy from before the delete stays in the trash for 30 days.",
  },
  "not-deleted-changed": {
    name: "Not deleted",
    banner: "This note was not deleted, because it changed on another device.",
  },
  "edit-is-conflict-copy": {
    name: "Edit kept as a copy",
    banner: "A delete of this note was dropped. The unsent edit is now a conflict copy.",
  },
  "earlier-text-in-trash": {
    name: "Earlier text in the trash",
    banner: "A version from the server replaced the text. The earlier text is in the trash for 30 days.",
  },
  "needs-fix": {
    name: "Could not be read",
    banner: "The properties of this note could not be read. The text below is shown as it is.",
  },
  "vault-full": {
    name: "Vault is full",
    banner: "This vault is full, so this note stays on this device.",
  },
  "storage-limit": {
    name: "Storage is full",
    banner: "Your storage is full, so this note is only on this device.",
  },
  "not-synced": {
    name: "Not synced",
    banner: "This note could not be sent to the server, so it is only on this device.",
  },
  "server-refused": {
    name: "Not pushed",
    banner: "Not pushed: the server refused the request.",
  },
  "too-large": {
    name: "Over the size limit",
    banner: "This note is over the server's size limit, so it is only on this device.",
  },
  "conflict-copy-not-pushed": {
    name: "Copy not sent",
    banner: "This conflict copy could not be sent to the server, so it is only on this device.",
  },
  "only-here": {
    name: "Only on this device",
    banner: "This note is only on this device.",
  },
  "push-stopped": {
    name: "Not sent yet",
    banner: "This note kept changing on the server while it was sent. The next sync tries again.",
  },
  "waiting": { name: "Waiting to sync", banner: null },
};

/** The table's key order is the order the marks show in. */
const MARK_ORDER = Object.keys(MARK_TABLE) as NoteMark[];

/** The marks that already say the note is only on this device. */
const LOCAL_ONLY: readonly SyncMark[] = ["vault-full", "storage-limit", "not-synced", "conflict-copy-not-pushed", "server-refused", "too-large"];

/** Every mark that applies, in the order of the table. A note that is only on this device is never waiting. */
export function noteMarks(input: MarkInput): NoteMark[] {
  const found = new Set<NoteMark>(input.marks);
  if (input.conflictCopy) found.add("conflict-copy");
  if (input.unreadable) found.add("cannot-open");
  if (input.problems.some((problem) => NEEDS_FIX_PROBLEMS.has(problem))) found.add("needs-fix");
  const localOnly = input.neverPush || input.marks.some((mark) => LOCAL_ONLY.includes(mark));
  if (input.neverPush && !input.marks.some((mark) => LOCAL_ONLY.includes(mark))) found.add("only-here");
  if (input.pending && !localOnly) found.add("waiting");
  return MARK_ORDER.filter((mark) => found.has(mark));
}

/** The first of `noteMarks`, or null. */
export function noteMark(input: MarkInput): NoteMark | null {
  return noteMarks(input)[0] ?? null;
}

export function markName(mark: NoteMark): string {
  return MARK_TABLE[mark].name;
}

/** The banner text of every mark that applies (waiting has none). */
export function markBanners(input: MarkInput): string[] {
  return noteMarks(input).flatMap((mark) => MARK_TABLE[mark].banner ?? []);
}

export type VaultGate =
  | { state: "loading" }
  | { state: "error" }
  | { state: "no-key" }
  | { state: "locked" }
  | { state: "first-run" }
  | { state: "offline-empty" }
  | { state: "not-loaded"; reason: "error" | "paused" | "storage-full" | "stopped" }
  | { state: "ready" };

export type GateClientState = "signed-out" | "loading" | "no-key" | "locked" | "error" | "ready";

/**
 * The state of the whole screen, from the client state, the sync state and
 * the vault count (null before the vault list was read). The first rule
 * that applies wins.
 */
export function vaultGate(client: GateClientState, sync: SyncState, vaultCount: number | null): VaultGate {
  if (client === "signed-out" || client === "loading") return { state: "loading" };
  if (client === "error") return { state: "error" };
  if (client === "no-key") return { state: "no-key" };
  if (client === "locked") return { state: "locked" };
  if (vaultCount === null) return { state: "loading" };
  if (vaultCount >= 1) return { state: "ready" };
  if (sync.kind === "offline") return { state: "offline-empty" };
  if (sync.kind === "synced") return { state: "first-run" };
  if (sync.kind === "idle" || sync.kind === "syncing") return { state: "loading" };
  const reason = sync.kind === "paused" ? "paused" : sync.kind === "storage-full" ? "storage-full" : sync.kind === "stopped" ? "stopped" : "error";
  return { state: "not-loaded", reason };
}
