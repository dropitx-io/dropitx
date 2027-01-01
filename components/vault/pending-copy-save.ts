/**
 * A Save pressed — or typing made — while a conflict copy is still loading
 * (N-1), handed outside React's life (the back-save pattern): the move's
 * completion replaces the route and remounts the pane, so the editor instance
 * that held the draft dies with it. The pending entry lives at module level,
 * keyed by the copy id, and carries the latest draft plus whether Save was
 * actually pressed — a press fires once, as the explicit press the person
 * made; typing alone is handed to the copy dirty, where the editor's own
 * autosave takes it.
 *
 * Its own module with no imports, like back-save.ts: nothing here may drag
 * the editor's import tree along.
 *
 * Render safety: the pane reads with `peek` during render (no mutation —
 * React may throw a concurrent render away) and only `take`s, which clears,
 * after the commit. The lock, a sign-out and an account change clear the
 * entry through `clearPendingCopySave` in the screen's closed branches, the
 * same roads `clearBackSave` uses (Low-1): a stale press must not save after
 * the vault closed.
 */

type PendingCopySave = { vaultId: string; copyId: string; draft: string; press: boolean };

let pending: PendingCopySave | null = null;

/**
 * Upserts the entry. Merges into an existing entry for the same vault and
 * copy: the draft is replaced, and a remembered press stays remembered — a
 * typing update after the press must not un-press it.
 */
export function queuePendingCopySave(entry: {
  vaultId: string;
  copyId: string;
  draft: string;
  press: boolean;
}): void {
  if (
    pending !== null &&
    pending.vaultId === entry.vaultId &&
    pending.copyId === entry.copyId &&
    pending.press
  ) {
    pending = { ...entry, press: true };
    return;
  }
  pending = { ...entry };
}

/** The render-safe read: what is pending for this copy, without clearing it. */
export function peekPendingCopySave(vaultId: string, copyId: string): { draft: string; press: boolean } | null {
  if (pending === null || pending.vaultId !== vaultId || pending.copyId !== copyId) return null;
  return { draft: pending.draft, press: pending.press };
}

/**
 * The one consumer: after the commit, the instance that ended up holding the
 * copy takes the entry — or gets nothing. Taking clears it, so a remounted
 * pane and the old instance can never both hand it over.
 */
export function takePendingCopySave(vaultId: string, copyId: string): { draft: string; press: boolean } | null {
  if (pending === null || pending.vaultId !== vaultId || pending.copyId !== copyId) return null;
  const entry = { draft: pending.draft, press: pending.press };
  pending = null;
  return entry;
}

/**
 * The lock, a sign-out or an account change closed the vault while a press or
 * typing was pending: the screen's closed branches call this, so nothing
 * stale fires when that copy is opened later.
 */
export function clearPendingCopySave(): void {
  pending = null;
}
