/**
 * The code stage's one close rule, shared by the Setup dialog and the New
 * recovery code dialog. While a recovery code is on screen or is being made,
 * only the dialog's own "I have saved it" button may close it: Escape, the
 * overlay and the Dialog's close control do nothing, so the exactly-once code
 * cannot leave the screen by an accident of the shell around it.
 *
 * A write in flight is held the same way, because it cannot be cancelled: a
 * dropped code is a recovery code the account holds and the user never saw,
 * while the old one has stopped working.
 */

/** May the dialog close now? While a recovery code is on screen or is being made, only its own button closes it. */
export function mayCloseCodeDialog(codeShown: boolean, makingCode: boolean, source: "button" | "dialog"): boolean {
  if (source === "button") return true;
  // The app's fetch sets no timeout of its own, so a request that never
  // answers holds the dialog until the browser or the platform gives up.
  return !(codeShown || makingCode);
}
