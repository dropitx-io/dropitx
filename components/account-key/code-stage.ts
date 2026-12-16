/**
 * The code stage's one close rule, shared by the Setup dialog and the New
 * recovery code dialog. While a recovery code is on screen, only the dialog's
 * own "I have saved it" button may close it: Escape, the overlay and the
 * Dialog's close control do nothing, so the exactly-once code cannot leave the
 * screen by an accident of the shell around it.
 */

/** May the dialog close now? While a recovery code is on screen, only its own button closes it. */
export function mayCloseCodeDialog(codeShown: boolean, source: "button" | "dialog"): boolean {
  if (!codeShown) return true;
  return source === "button";
}
