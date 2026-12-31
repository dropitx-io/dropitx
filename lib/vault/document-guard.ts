/**
 * The vault's Content-Security-Policy belongs to the document it came with.
 * A client-side navigation keeps the document, so the vault must be left and
 * entered with a full page load.
 */

import { isVaultPath } from "../vault-access.ts";

/** True when this document was not loaded from a vault address. `loadedUrl` is the navigation entry's name. */
export function enteredByClientNavigation(loadedUrl: string | undefined): boolean {
  if (loadedUrl === undefined) return false;
  try {
    return !isVaultPath(new URL(loadedUrl).pathname);
  } catch {
    return false;
  }
}
