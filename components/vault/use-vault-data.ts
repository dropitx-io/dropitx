"use client";

/**
 * The vault data the screen shows: the vault list, the notes of the current
 * vault, its trash count, and the open note's text. Reads through the vault
 * client only; the views live in React state and nowhere else (contract
 * rule 16). A read that answers `locked` or `account-changed` keeps nothing,
 * an answer of a vault that is not the current one any more is dropped, and
 * the views stay on screen while a reload of the same resource runs.
 */

import { useEffect, useRef, useState } from "react";
import type { NoteTextView, NoteView, VaultView } from "@/lib/vault/read";
import type { VaultClient } from "@/lib/vault/client";

const LAST_KEY_PREFIX = "dropitx:vault:last:";
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** The vault this device used last, or null: a value that is not a UUID v4 is ignored. */
export function readLastVaultId(uid: string): string | null {
  try {
    const value = window.localStorage.getItem(LAST_KEY_PREFIX + uid);
    return value !== null && UUID_V4.test(value) ? value : null;
  } catch {
    return null;
  }
}

export function saveLastVaultId(uid: string, vaultId: string): void {
  try {
    window.localStorage.setItem(LAST_KEY_PREFIX + uid, vaultId);
  } catch {
    // A device that refuses storage: the last vault is forgotten, nothing else changes.
  }
}

export interface NoteProgress {
  done: number;
  total: number;
}

interface NotesFor {
  vaultId: string;
  views: NoteView[] | null;
}

interface TrashFor {
  vaultId: string;
  count: number | null;
}

interface WaitingFor {
  vaultId: string;
  count: number;
}

interface NoteFor {
  vaultId: string;
  itemId: string;
  view: NoteTextView | null;
}

export interface VaultDataState {
  vaults: VaultView[] | null;
  notes: NoteView[] | null;
  trashCount: number | null;
  /** Deletes of the current vault that wait to be pushed. */
  waitingDeletes: number;
  note: NoteTextView | null;
  /** The open note's id answered `not-found`. */
  noteMissing: boolean;
  progress: NoteProgress | null;
  /** A read threw (the local database refused it): nothing more will arrive. */
  failed: boolean;
}

export function useVaultData(
  client: VaultClient | null,
  uid: string | null,
  vaultId: string | null,
  itemId: string | null,
  reloadKey: number,
): VaultDataState {
  const [vaults, setVaults] = useState<VaultView[] | null>(null);
  const [notesFor, setNotesFor] = useState<NotesFor | null>(null);
  const [trashFor, setTrashFor] = useState<TrashFor | null>(null);
  const [noteFor, setNoteFor] = useState<NoteFor | null>(null);
  const [waitingFor, setWaitingFor] = useState<WaitingFor | null>(null);
  const [progress, setProgress] = useState<NoteProgress | null>(null);
  const runs = useRef({ vaults: 0, notes: 0, note: 0 });
  // What the read that threw was made for: a reload or a new client clears it.
  const [thrown, setThrown] = useState<{ client: VaultClient; reloadKey: number } | null>(null);

  useEffect(() => {
    if (client === null || uid === null) return;
    let live = true;
    const myRun = ++runs.current.vaults;
    void client.vaults().then((result) => {
      if (!live || myRun !== runs.current.vaults) return;
      if (!result.ok) {
        // `locked` or `account-changed`: the data becomes null at once.
        setVaults(null);
        setNotesFor(null);
        setTrashFor(null);
        setNoteFor(null);
        setProgress(null);
        return;
      }
      setVaults(result.value);
    }, () => {
      if (live) setThrown({ client, reloadKey });
    });
    return () => {
      live = false;
    };
  }, [client, uid, reloadKey]);

  useEffect(() => {
    if (client === null || uid === null || vaultId === null) return;
    let live = true;
    const myRun = ++runs.current.notes;
    let lastPush = 0;
    void client.notes(vaultId, (done, total) => {
      if (!live) return;
      const at = Date.now();
      if (at - lastPush >= 100) {
        lastPush = at;
        setProgress({ done, total });
      }
    }).then((result) => {
      if (!live || myRun !== runs.current.notes) return;
      setProgress(null);
      if (!result.ok) {
        setVaults(null);
        setNotesFor(null);
        setTrashFor(null);
        setNoteFor(null);
        return;
      }
      setNotesFor({ vaultId, views: result.value });
    }, () => {
      if (live) setThrown({ client, reloadKey });
    });
    void client.trashCount(vaultId).then((result) => {
      if (!live || myRun !== runs.current.notes) return;
      if (!result.ok) {
        setVaults(null);
        setNotesFor(null);
        setTrashFor(null);
        setNoteFor(null);
        return;
      }
      setTrashFor({ vaultId, count: result.value });
    }, () => {
      if (live) setThrown({ client, reloadKey });
    });
    void client.waitingDeletes(vaultId).then((result) => {
      if (!live || myRun !== runs.current.notes) return;
      // A refused read is handled by the reads above; nothing waits to be shown.
      setWaitingFor({ vaultId, count: result.ok ? result.value : 0 });
    }, () => {
      if (live) setThrown({ client, reloadKey });
    });
    return () => {
      live = false;
    };
  }, [client, uid, vaultId, reloadKey]);

  useEffect(() => {
    if (client === null || uid === null || vaultId === null || itemId === null) return;
    let live = true;
    const myRun = ++runs.current.note;
    void client.noteText(vaultId, itemId).then((result) => {
      if (!live || myRun !== runs.current.note) return;
      if (!result.ok) {
        setVaults(null);
        setNotesFor(null);
        setTrashFor(null);
        setNoteFor(null);
        setProgress(null);
        return;
      }
      if ("code" in result.value) {
        setNoteFor({ vaultId, itemId, view: null });
        return;
      }
      setNoteFor({ vaultId, itemId, view: result.value });
    }, () => {
      if (live) setThrown({ client, reloadKey });
    });
    return () => {
      live = false;
    };
  }, [client, uid, vaultId, itemId, reloadKey]);

  // The views of a resource that is not the current one any more never show.
  const notes = notesFor !== null && notesFor.vaultId === vaultId && vaultId !== null ? notesFor.views : null;
  const trashCount = trashFor !== null && trashFor.vaultId === vaultId && vaultId !== null ? trashFor.count : null;
  const waitingDeletes = waitingFor !== null && waitingFor.vaultId === vaultId && vaultId !== null ? waitingFor.count : 0;
  const note = noteFor !== null && noteFor.vaultId === vaultId && noteFor.itemId === itemId && itemId !== null ? noteFor.view : null;
  const noteMissing = noteFor !== null && noteFor.vaultId === vaultId && noteFor.itemId === itemId && itemId !== null && noteFor.view === null;

  const failed = thrown !== null && thrown.client === client && thrown.reloadKey === reloadKey;
  return { vaults, notes, trashCount, waitingDeletes, note, noteMissing, progress: vaultId !== null ? progress : null, failed };
}
