/**
 * The marks a note shows in the vault pages, and the gate of the whole
 * screen. Pure: the pages read these tables, never the store's raw marks.
 * The banner words are the words of the brief; the list of problems and the
 * marks come from the reader (`note.ts`) and the store (`store.ts`).
 */

import type { NoteProblem } from "./note.ts";
import type { SyncMark } from "./store.ts";
import type { SyncState } from "./sync-runner.ts";

export type NoteMark =
  | "conflict-copy"
  | "edited-after-delete"
  | "back-after-delete"
  | "needs-fix"
  | "cannot-open"
  | "waiting"
  | "only-here";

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

/** Every mark that applies, in the order of the table (brief 1.2). A note that is only-here is never waiting (round 1, F2). */
export function noteMarks(input: MarkInput): NoteMark[] {
  const out: NoteMark[] = [];
  if (input.conflictCopy) out.push("conflict-copy");
  if (input.marks.includes("edited-after-delete")) out.push("edited-after-delete");
  if (input.marks.includes("back-after-delete")) out.push("back-after-delete");
  if (input.unreadable || input.marks.includes("refused-version") || input.marks.includes("refused-aside")) out.push("cannot-open");
  if (input.problems.some((problem) => NEEDS_FIX_PROBLEMS.has(problem))) out.push("needs-fix");
  const onlyHere =
    input.neverPush ||
    input.marks.includes("not-synced") ||
    input.marks.includes("conflict-copy-not-pushed") ||
    input.marks.includes("vault-full") ||
    input.marks.includes("storage-limit");
  if (input.pending && !input.neverPush && !onlyHere) out.push("waiting");
  if (onlyHere) out.push("only-here");
  return out;
}

/** The first of `noteMarks`, or null. */
export function noteMark(input: MarkInput): NoteMark | null {
  const marks = noteMarks(input);
  return marks.length === 0 ? null : marks[0];
}

export const MARK_NAME: Record<NoteMark, string> = {
  "conflict-copy": "Conflict copy",
  "edited-after-delete": "Edited after a delete",
  "back-after-delete": "Back after a delete",
  "needs-fix": "Could not be read",
  "cannot-open": "Could not be opened",
  "waiting": "Waiting to sync",
  "only-here": "Only on this device",
};

/** The words of the banner of the first mark, or null (waiting shows none). */
export function markBanner(input: MarkInput): string | null {
  const mark = noteMark(input);
  switch (mark) {
    case "conflict-copy":
      return "This is a conflict copy. Another device changed this note at the same time, so DropItX kept both versions.";
    case "edited-after-delete":
      return "You edited this note after another device deleted it. Your edits are kept and will sync.";
    case "back-after-delete":
      return "This note was deleted, then brought back by another device. The copy from before the delete stays in the trash for 30 days.";
    case "needs-fix":
      return "The properties of this note could not be read. The text below is safe. When you save, DropItX writes a new properties block and keeps the old lines as text.";
    case "cannot-open":
      return "This note could not be opened on this device. Its newest version does not unlock with your key.";
    case "waiting":
      return null;
    case "only-here":
      if (input.marks.includes("vault-full")) return "This vault is full, so this note stays on this device.";
      if (input.marks.includes("storage-limit")) return "Your storage is full, so this note is only on this device. Make room, then save it again.";
      return "This note could not be sent to the server, so it is only on this device. Save it again to retry.";
    default:
      return null;
  }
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
