/**
 * Notices that another tab signed this browser out, or into another account.
 * The Firebase web SDK keeps the signed-in user in localStorage under
 * `firebase:authUser:<apiKey>:[DEFAULT]`; another tab's write raises a
 * `storage` event here. A tab that loads removes that key and writes it again,
 * so a missing user counts only when it is still missing a moment later.
 *
 * Nothing is written, and only the uid is read. Runs in node: the window, the
 * storage and the timer come in as options.
 */

/** How long a missing user may be a tab that is loading. */
export const SETTLE_MS = 1000;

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
  /** Called once. */
  onChanged(): void;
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
  const changed = (): void => {
    stop();
    onChanged();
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
      return;
    }
    if (now !== null) return changed();
    if (!seen || cancel !== null) return;
    cancel = later(() => {
      cancel = null;
      if (stopped) return;
      const settled = read();
      if (settled !== uid) changed();
    }, SETTLE_MS);
  }
  function onStorage(event: Event): void {
    const changedKey = (event as Event & { key?: string | null }).key;
    // A null key is the other tab clearing the whole storage.
    if (changedKey === null || changedKey === key) look();
  }

  target.addEventListener("storage", onStorage);
  target.addEventListener("focus", look);
  target.addEventListener("pageshow", look);
  look();
  return stop;
}
