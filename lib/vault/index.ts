/**
 * The vault item format, version 1.
 * Spec: docs/vault-item-format.md. Pure functions only: no DOM, no network,
 * no storage, no crypto — those live in later modules. An error or a result
 * carries a code and a position, never note text.
 */

export * from "./text.ts";
export * from "./fold.ts";
export * from "./path.ts";
export * from "./frontmatter.ts";
export * from "./note.ts";
export * from "./tags.ts";
export * from "./links.ts";
export * from "./savecount.ts";
export * from "./container.ts";
export * from "./merge.ts";
export * from "./uuid.ts";
export * from "./note-text.ts";
export * from "./transport.ts";
export * from "./api-types.ts";
export * from "./transport-http.ts";
export * from "./sync.ts";
export { scanBody } from "./text-scan.ts";
export type { BodyScan, BacktickRun, Range as ScanRange } from "./text-scan.ts";
export { createAppVaultCrypto, createAppSyncSession } from "./app-adapters.ts";
export {
  ReadStopped,
  readVaultViews,
  readNoteViews,
  readNoteText,
  readTrashViews,
} from "./read.ts";
export type {
  ReadStop,
  ReadResult,
  ReadContext,
  VaultView,
  NoteView,
  NoteTextView,
  TrashView,
} from "./read.ts";
export { buildFolderTree, countNotes } from "./tree.ts";
export type { FolderNode } from "./tree.ts";
export { openVaultClient } from "./client.ts";
export type { VaultClient, VaultClientOptions } from "./client.ts";
export { getClient, dropClient, keepOnlyAccount } from "./client-cache.ts";
export type { ClientOpener } from "./client-cache.ts";
export { noteMarks, noteMark, markBanner, MARK_NAME, vaultGate } from "./ui-marks.ts";
export type { NoteMark, MarkInput, VaultGate, GateClientState } from "./ui-marks.ts";
export { MARKDOWN_MAX_BYTES, MARKDOWN_MAX_TRIGGERS, canRenderMarkdown } from "./markdown-guard.ts";
export { createSyncRunner } from "./sync-runner.ts";
export type { SyncState, SyncRunner, SyncRunnerOptions } from "./sync-runner.ts";
