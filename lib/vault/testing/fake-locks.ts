/**
 * A lock manager for tests: one lock per name, first come, first served. A
 * request waits while another callback holds the same name, and runs when
 * that callback's promise settles, also when it rejects. One manager can be
 * given to several engines over one store — that is its point: it stands in
 * for the one lock the tabs of one browser share, so a test can hold two
 * engines back the way a real `navigator.locks` manager would.
 *
 * Like the fake server, it is exported from nothing in `lib/vault/index.ts`:
 * it is test material.
 */

import type { CrossTabLocks } from "../sync.ts";

export function createFakeLocks(): CrossTabLocks {
  /** The settled tail of the last callback per name, so the next one waits for it. */
  const held = new Map<string, Promise<unknown>>();
  return {
    request<T>(name: string, fn: () => Promise<T>): Promise<T> {
      const ahead = held.get(name);
      const answer = (ahead ?? Promise.resolve()).then(
        () => {},
        () => {},
      ).then(fn);
      const settled = answer.then(
        () => {},
        () => {},
      );
      held.set(name, settled);
      void settled.then(() => {
        if (held.get(name) === settled) held.delete(name);
      });
      return answer;
    },
  };
}
