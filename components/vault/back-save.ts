/**
 * The dirty draft, handed outside React's life (fix 14): browser Back runs
 * Next.js's own popstate handler, which unmounts the editor mid-dispatch, and
 * React's cleanup removes a listener registered in an effect before the
 * dispatch reaches it. A listener at module level is never removed on
 * unmount, so it still fires and the save runs through the engine alone —
 * the text survives on disk.
 *
 * Its own module with no imports: the screen's closed branches
 * (`vault-screen.tsx`, `vault-guard.tsx`) clear it through `clearBackSave`,
 * so Back after a lock, a sign-out or an account change cannot save the
 * stale draft with no editor on screen (Low-1) without dragging the editor's
 * heavier import tree into theirs.
 */

let backSave: (() => void) | null = null;
let backListenerInstalled = false;
function installBackListener(): void {
  if (backListenerInstalled || typeof window === "undefined") return;
  backListenerInstalled = true;
  window.addEventListener("popstate", () => {
    const run = backSave;
    backSave = null;
    run?.();
  });
}

/** Arms the Back save of the dirty editor; a later popstate runs it once. */
export function armBackSave(run: () => void): void {
  installBackListener();
  backSave = run;
}

/**
 * The lock, a sign-out or an account change closes the editor while its Back
 * save is armed: the screen's closed branch calls this. It is not the dirty
 * effect's cleanup — that also runs when Back itself saves, and would break
 * fix 14.
 */
export function clearBackSave(): void {
  backSave = null;
}
