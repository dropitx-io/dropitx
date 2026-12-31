/**
 * Notices that another tab signed this browser out, or into another account.
 * The app moves the Firebase user to localStorage after start-up
 * (lib/firebase/auth.ts), under `firebase:authUser:<apiKey>:[DEFAULT]`, and
 * another tab's write raises a `storage` event here. The SDK's own listener
 * stays on the store it started with, so it can miss that change.
 *
 * A tab that loads removes the key and writes it again only after the SDK has
 * checked the user with the server, so a missing user counts only when it is
 * still missing after SETTLE_MS.
 *
 * Nothing is written, and only the uid is read. Runs in node: the window, the
 * storage and the timer come in as options.
 */

/** How long a missing user may be a tab that is loading. */
export const SETTLE_MS = 3000;

export function storedAccountKey(apiKey: string): string {
  return `firebase:authUser:${apiKey}:[DEFAULT]`;
}

export function storedUid(raw: string | null): string | null {
  if (raw === null) return null;
  try {
    const uid = (JSON.parse(raw) as { uid?: unknown } | null)?.uid;
    return typeof uid === "string" && uid !== "" ? uid : null;
  } catch {
    return null;
  }
}

interface Listened {
  addEventListener(type: string, listener: (event: Event) => void): void;
  removeEventListener(type: string, listener: (event: Event) => void): void;
}

export interface AccountWatchOptions {
  /** The account the screen was rendered for. */
  uid: string;
  apiKey: string;
  /** Default: localStorage. */
  storage?: { getItem(key: string): string | null };
  /** Raises `storage`, `focus` and `pageshow`: the window. */
  target: Listened;
  /** Called once, with the account that is stored now (null: none). */
  onChanged(stored: string | null): void;
  /** Default: setTimeout. Returns the cancel. */
  schedule?: (fn: () => void, ms: number) => () => void;
}

/** Starts the watch and looks once at once. Returns the stop. */
export function watchAccount(options: AccountWatchOptions): () => void {
  const { uid, apiKey, target, onChanged, schedule } = options;
  const storage = options.storage ?? globalThis.localStorage;
  const key = storedAccountKey(apiKey);
  const later =
    schedule ??
    ((fn: () => void, ms: number) => {
      const timer = setTimeout(fn, ms);
      return () => clearTimeout(timer);
    });
  // A user that was never stored here cannot be missed (a browser that keeps it elsewhere).
  let seen = false;
  let stopped = false;
  let cancel: (() => void) | null = null;

  const stop = (): void => {
    stopped = true;
    cancel?.();
    cancel = null;
    target.removeEventListener("storage", onStorage);
    target.removeEventListener("focus", look);
    target.removeEventListener("pageshow", look);
  };
  const changed = (stored: string | null): void => {
    stop();
    onChanged(stored);
  };
  const read = (): string | null => {
    try {
      return storedUid(storage.getItem(key));
    } catch {
      return null;
    }
  };
  function look(): void {
    if (stopped) return;
    const now = read();
    if (now === uid) {
      seen = true;
      cancel?.();
      cancel = null;
      return;
    }
    if (now !== null) return changed(now);
    if (!seen || cancel !== null) return;
    cancel = later(() => {
      cancel = null;
      if (stopped) return;
      const settled = read();
      if (settled !== uid) changed(settled);
    }, SETTLE_MS);
  }
  function onStorage(event: Event): void {
    const { key: changedKey, oldValue } = event as Event & { key?: string | null; oldValue?: string | null };
    // The value another tab replaced shows the user was stored here, even when the first look found none.
    if (changedKey === key && storedUid(oldValue ?? null) === uid) seen = true;
    // A null key is the other tab clearing the whole storage.
    if (changedKey === null || changedKey === key) look();
  }

  target.addEventListener("storage", onStorage);
  target.addEventListener("focus", look);
  target.addEventListener("pageshow", look);
  look();
  return stop;
}
