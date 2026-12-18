/**
 * The sync runner: pure logic that decides when the engine runs. No DOM, no
 * timer, no React — the hook (`use-vault-sync`) owns the clock and the
 * listeners. One run at a time; a run syncs the vault list first, then each
 * vault id in the queue, in the order the requests came.
 *
 * `request(null)` means the vault list and every vault: a null entry in the
 * queue expands, when it is processed, to the vault ids the runner knows —
 * the ids of the last ok `syncVaultList` answer, plus ids of past
 * `request(id)` calls that the list has not dropped yet. A vault is never
 * synced twice in one run, and a vault whose sync is refused goes back to
 * the end of the queue (a `not-found` vault is forgotten), so the next run
 * tries it again after every other vault.
 */

import type { SyncCode, SyncOutcome, SyncReport } from "./sync.ts";

export type SyncState =
  | { kind: "idle" }
  | { kind: "syncing" }
  | { kind: "synced"; at: number }
  | { kind: "offline" }
  | { kind: "paused"; until: number }
  | { kind: "storage-full" }
  | { kind: "stopped"; code: "locked" | "account-changed" }
  | { kind: "error"; code: SyncCode };

export interface SyncRunnerOptions {
  syncVaultList(): Promise<SyncOutcome<readonly string[]>>;
  syncVault(vaultId: string): Promise<SyncOutcome<SyncReport>>;
  /** Default Date.now. */
  now?: () => number;
  /** Called after every state change. */
  onState?(state: SyncState): void;
}

export interface SyncRunner {
  /** null: the vault list and every vault. */
  request(vaultId: string | null): void;
  /** Starts a run now, also while paused. Does nothing while stopped. */
  syncNow(): void;
  /** Lets a stopped runner run again; what was remembered then runs. */
  resume(): void;
  /** Settles when nothing is in flight and nothing more starts by itself. */
  flush(): Promise<void>;
  state(): SyncState;
  dispose(): void;
}

export function createSyncRunner(options: SyncRunnerOptions): SyncRunner {
  const now = options.now ?? Date.now;
  let state: SyncState = { kind: "idle" };
  let queue: (string | null)[] = [];
  const known: string[] = [];
  const knownSet = new Set<string>();
  // The ids of the last ok list answer: a not-found for an id outside it is
  // an old address, not a fault (round 2, G3).
  const listedSet = new Set<string>();
  let running = false;
  let stopped = false;
  let pausedUntil: number | null = null;
  let disposed = false;
  // True while a run may start BY ITSELF: before the first run and after a
  // run that ended synced. After stopped, offline, paused, storage-full and
  // error only an explicit request, syncNow or resume starts a run.
  let endedSynced = true;
  let runDoneWaiters: (() => void)[] = [];

  function setState(next: SyncState): void {
    if (disposed) return;
    state = next;
    options.onState?.(next);
  }

  function afterRun(waiter: () => void): void {
    runDoneWaiters.push(waiter);
  }

  function runEnded(): void {
    const waiters = runDoneWaiters;
    runDoneWaiters = [];
    for (const waiter of waiters) waiter();
  }

  /** A run may start now (explicitly or by itself) only when none is in flight, not stopped, and no pause is in force. */
  function canStartNow(): boolean {
    return !disposed && !stopped && !running && (pausedUntil === null || now() >= pausedUntil);
  }

  /** A run starts by itself only when the last run ended synced and nothing blocks a start. */
  function selfStartPending(): boolean {
    return endedSynced && canStartNow() && queue.length > 0;
  }

  function pump(byItself: boolean): void {
    if (queue.length === 0) return;
    if (byItself ? selfStartPending() : canStartNow()) void startRun();
  }

  function endNotOk(code: SyncCode, pausedFromServer: number | undefined): void {
    endedSynced = false;
    if (code === "locked" || code === "account-changed") {
      stopped = true;
      setState({ kind: "stopped", code });
      return;
    }
    if (code === "network") {
      setState({ kind: "offline" });
      return;
    }
    if (code === "rate-limited") {
      const until = pausedFromServer ?? now();
      pausedUntil = until;
      setState({ kind: "paused", until });
      return;
    }
    if (code === "storage-limit") {
      setState({ kind: "storage-full" });
      return;
    }
    setState({ kind: "error", code });
  }

  function learnIds(value: readonly string[]): void {
    // After an ok list answer the runner knows exactly the ids of that
    // answer, in its order: a vault that left the list is forgotten.
    known.length = 0;
    knownSet.clear();
    listedSet.clear();
    for (const id of value) {
      knownSet.add(id);
      listedSet.add(id);
      known.push(id);
    }
  }

  /** The runner forgets a vault: out of `known` and out of the list answer. */
  function forget(id: string): void {
    const knownIndex = known.indexOf(id);
    if (knownIndex !== -1) {
      known.splice(knownIndex, 1);
      knownSet.delete(id);
    }
    listedSet.delete(id);
  }

  async function startRun(): Promise<void> {
    running = true;
    pausedUntil = null;
    setState({ kind: "syncing" });
    try {
      await run();
    } catch {
      // An engine call threw instead of answering an outcome: the run ends
      // like any refusal, as an internal error. It never escapes the runner.
      if (!disposed) endNotOk("internal", undefined);
    } finally {
      running = false;
      runEnded();
      pump(true);
    }
  }

  async function run(): Promise<void> {
    const listed = await options.syncVaultList();
    if (disposed) return;
    if (!listed.ok) {
      endNotOk(listed.code, listed.pausedUntil);
      return;
    }
    learnIds(listed.value);
    const taken = queue;
    queue = [];
    const syncedInRun = new Set<string>();
    for (let index = 0; index < taken.length; index += 1) {
      const entry = taken[index];
      const ids = entry === null ? [...known] : [entry];
      for (let position = 0; position < ids.length; position += 1) {
        const id = ids[position];
        if (syncedInRun.has(id)) continue;
        const answer = await options.syncVault(id);
        if (disposed) return;
        syncedInRun.add(id);
        if (!answer.ok) {
          if (answer.code === "vault-gone" || (answer.code === "not-found" && !listedSet.has(id))) {
            // Not a fault (round 2, G3): the vault was deleted on another
            // device, or the address is old and the last ok list answer
            // does not name it. The vault is forgotten and the run goes on
            // with the next id — no state change from this vault.
            forget(id);
            continue;
          }
          // The refused vault goes back to the END of the queue: after the
          // ids of its batch that were not synced and the later entries
          // (today's order), and after the requests that arrived during
          // the run. Every other vault is synced before it is tried again.
          const rest: (string | null)[] = [];
          for (const remaining of ids.slice(position + 1)) {
            if (!syncedInRun.has(remaining)) rest.push(remaining);
          }
          for (const later of taken.slice(index + 1)) rest.push(later);
          queue = [...rest, ...queue.filter((entry) => entry !== id)];
          if (answer.code === "not-found") {
            // The list names this vault, so not-found is a real fault; the
            // vault itself is forgotten and left out of the queue (round
            // 2, G1 keeps the others).
            forget(id);
          } else {
            queue.push(id);
          }
          endNotOk(answer.code, answer.pausedUntil);
          return;
        }
      }
    }
    endedSynced = true;
    setState({ kind: "synced", at: now() });
  }

  return {
    request(vaultId) {
      if (disposed) return;
      if (vaultId !== null && !knownSet.has(vaultId)) {
        knownSet.add(vaultId);
        known.push(vaultId);
      }
      // A vault already queued is not queued again: a refused vault keeps
      // its requeued place at the end, ahead of a newer request for it.
      if (!queue.some((entry) => entry === vaultId)) queue.push(vaultId);
      pump(false);
    },

    syncNow() {
      if (disposed || stopped || running) return;
      if (queue.length === 0) queue.push(null);
      void startRun();
    },

    resume() {
      if (disposed) return;
      stopped = false;
      pump(false);
    },

    flush() {
      return new Promise<void>((resolve) => {
        const check = (): void => {
          if (disposed || stopped) {
            resolve();
            return;
          }
          if (running) {
            afterRun(check);
            return;
          }
          // Not running: quiet, unless another run starts by itself.
          if (!selfStartPending()) {
            resolve();
            return;
          }
          afterRun(check);
        };
        check();
      });
    },

    state() {
      return state;
    },

    dispose() {
      disposed = true;
    },
  };
}
