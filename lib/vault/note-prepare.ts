/**
 * Has one worker parse one note body. The worker says when it has loaded, gets
 * the body, and answers once. It is stopped after its answer, after the time
 * limit, on any failure, and by the returned cancel; a cancelled parse reports
 * nothing. The body is never parsed on the page's own thread instead.
 */

import type { Root } from "hast";

/** How long the parse may take, from the moment the worker has the body. */
export const NOTE_PARSE_MS = 3000;
/** How long the worker script may take to load (a slow connection). */
export const NOTE_WORKER_LOAD_MS = 15_000;

export interface ParseWorker {
  onmessage: ((event: { data: { ready?: boolean; tree?: Root | null } }) => void) | null;
  onerror: ((event: { preventDefault?: () => void }) => void) | null;
  onmessageerror: ((event: unknown) => void) | null;
  postMessage(body: string): void;
  terminate(): void;
}

/** Calls `done` at most once, with the tree or with null for "show plain text". Returns the cancel. */
export function prepareNote(body: string, createWorker: () => ParseWorker, done: (tree: Root | null) => void): () => void {
  let worker: ParseWorker | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let over = false;

  const stop = (): void => {
    over = true;
    clearTimeout(timer);
    worker?.terminate();
    worker = null;
  };
  const finish = (tree: Root | null): void => {
    if (over) return;
    stop();
    done(tree);
  };
  const limit = (ms: number): void => {
    clearTimeout(timer);
    timer = setTimeout(() => finish(null), ms);
  };

  try {
    const started = createWorker();
    worker = started;
    started.onmessage = ({ data }) => {
      if (over) return;
      if (data.ready !== true) return finish(data.tree ?? null);
      limit(NOTE_PARSE_MS);
      try {
        started.postMessage(body);
      } catch {
        finish(null);
      }
    };
    started.onerror = (event) => {
      // Not reported to the console: the message could quote the note.
      event.preventDefault?.();
      finish(null);
    };
    started.onmessageerror = () => finish(null);
    limit(NOTE_WORKER_LOAD_MS);
  } catch {
    finish(null);
  }
  return stop;
}
