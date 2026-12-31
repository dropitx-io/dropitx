"use client";

import { useEffect, useState } from "react";
import type { Root } from "hast";
import { prepareNote } from "@/lib/vault/note-prepare";
import { createNoteWorker } from "@/components/vault/note-worker";

/**
 * The tree of the open note's body: `undefined` while the worker is at it,
 * null when the note is to be shown as plain text. Leaving the note (another
 * note, a lock, another account, sign-out: the reader unmounts or its body
 * changes) and hiding the page stop the worker and drop what it made.
 */
export function useNoteTree(body: string | null): Root | null | undefined {
  const [made, setMade] = useState<{ body: string; tree: Root | null } | null>(null);

  useEffect(() => {
    if (body === null) return;
    let cancel = () => {};
    const start = () => {
      cancel();
      cancel = prepareNote(body, createNoteWorker, (tree) => setMade({ body, tree }));
    };
    const hide = () => {
      cancel();
      setMade(null);
    };
    // A page the browser keeps for Back: prepare the note again when it returns.
    const show = (event: PageTransitionEvent) => {
      if (event.persisted) start();
    };
    window.addEventListener("pagehide", hide);
    window.addEventListener("pageshow", show);
    start();
    return () => {
      window.removeEventListener("pagehide", hide);
      window.removeEventListener("pageshow", show);
      cancel();
      setMade(null);
    };
  }, [body]);

  return made !== null && made.body === body ? made.tree : undefined;
}
