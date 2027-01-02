"use client";

import { useEffect, useRef, useState } from "react";
import type { RefObject } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Field, INPUT } from "@/components/team/settings-row";
import { splitNoteText } from "@/lib/vault/text";
import { isValidPath } from "@/lib/vault/path";
import { repairForFirstSave } from "@/lib/vault/note-text";
import { isValidTitle } from "@/lib/vault/note";
import { scalarText } from "@/lib/vault/frontmatter";
import type { NoteTextView } from "@/lib/vault/read";
import type { SyncCode } from "@/lib/vault/sync";
import type { VaultClient } from "@/lib/vault/client";
import { armBackSave, clearBackSave } from "@/components/vault/back-save";
import { queuePendingCopySave } from "@/components/vault/pending-copy-save";
import type { EditorDeleteHandle } from "@/components/vault/vault-note-delete";

/** The pause without typing before the editor saves by itself. */
export const AUTOSAVE_PAUSE_MS = 3000;
/** A save that cannot succeed until the text changes: the autosave never repeats it. */
const DOOMED_CODES: Partial<Record<SyncCode, true>> = {
  "invalid-text": true,
  "path-taken": true,
  "path-rule7": true,
  "too-large": true,
  "vault-full": true,
  "not-found": true,
};
const MAX_BACKOFF_MS = 60_000;

// The dirty draft, handed outside React's life (fix 14), and its clear for
// the closed branches (Low-1): the state lives in back-save.ts, so the screen
// parts clear it without importing this editor's heavier tree. The re-export
// keeps the editor tests on the editor module.
export { clearBackSave };

const CODE_TEXT: Partial<Record<SyncCode, string>> = {
  "invalid-text": "This note's front matter cannot be saved as it is.",
  "path-taken": "Another note already uses this path.",
  "path-rule7": "This path clashes with a note or folder of the same name.",
  "too-large": "This note is over the 10 MB save limit.",
  "not-found": "This note is not on this device any more.",
  "locked": "The vault locked. Unlock it to save.",
  "account-changed": "The signed-in account changed.",
};

/**
 * One editing session of one note: the kept head (the front matter block,
 * byte for byte), the editable body, and the `writtenOn` of the next save.
 * `savedBody` is the body of the text the session last holds as saved; the
 * editor is dirty while the draft differs from it.
 */
interface EditorSession {
  id: string;
  head: string;
  body: string;
  writtenOn: string;
  savedBody: string;
}

function sessionOf(id: string, text: string): EditorSession {
  const split = splitNoteText(text);
  const body = split.body;
  const head = split.block === null && body.length === 0 ? text : text.slice(0, text.length - body.length);
  return { id, head, body, writtenOn: text, savedBody: body };
}

/** The delete's save made a conflict copy, or one is still on its way: the note the user meant to delete is not what they see. */
const HOLD_MOVED = "Not deleted. This note changed on another device, so your text was saved as a copy.";
const HOLD_UNSAVED = "Not deleted. Your unsaved changes could not be saved. The note is still here.";
const BROUGHT_BACK =
  "This note was deleted somewhere else. Your unsaved text brought it back. If that delete reached the server, people you shared the note with no longer have access.";
/**
 * The edited-after-delete mark on the note (deleted on another device, and
 * this device's edit met the pulled tombstone): the full notice with Delete
 * again. The mark's only road runs through the pulled tombstone (sync.ts's
 * A2), so the delete reached the server — the shares have ended, with no if.
 */
const MARK_BROUGHT_BACK =
  "This note was deleted somewhere else. Your text is back on the note. People you shared the note with no longer have access.";

/**
 * True when this device holds the note as deleted: a delete waits to be
 * pushed, or the tombstone is here with no edit over it. A read that fails
 * answers false: it never stops a save.
 */
async function deletedOnDevice(client: VaultClient, vaultId: string, id: string): Promise<boolean> {
  try {
    const record = await client.store.getItem(vaultId, id);
    return record !== null && (record.pendingDelete !== null || (record.server?.deleted === true && record.pending === null));
  } catch {
    return false;
  }
}

const newNoteError = "Use a path like notes/plan.md — folders with /, ending in .md.";
const titleError = "A title is one line of at most 255 characters.";

/**
 * The saved-but-not-confirmed wait outlives the editor instance (NEX-72
 * F-2): Done closes the editor and Edit opens a new one, and the instance
 * state dies between them while the version is still only on this device.
 * Module level, keyed by vault and note, the back-save shape: the view
 * object the save ran with is kept, so the same object-identity rule as the
 * instance state decides what a fresh read is after the remount — the same
 * stale object never ends the wait, only a different one can. Written when
 * the wait starts and when it follows a fresh view; cleared where the state
 * clears — a fresh read that says the server has the version, or another
 * note taking the editor (a different note never loads the entry; its id
 * keys the read). No timer, no poll, no sync call: offline nothing
 * re-reads, and that is the point.
 */
let savedWaitingEntry: { vaultId: string; noteId: string; view: NoteTextView } | null = null;

function peekSavedWaiting(vaultId: string, noteId: string | null): NoteTextView | null {
  if (savedWaitingEntry === null || noteId === null) return null;
  return savedWaitingEntry.vaultId === vaultId && savedWaitingEntry.noteId === noteId ? savedWaitingEntry.view : null;
}

/** The writes live at module scope (react-hooks/globals), like pending-copy-save's do. */
function writeSavedWaitingEntry(vaultId: string, view: NoteTextView | null): void {
  savedWaitingEntry = view === null ? null : { vaultId, noteId: view.id, view };
}

function clearSavedWaitingEntry(): void {
  savedWaitingEntry = null;
}

/**
 * The note editor: a plain textarea over the body only — the path is shown
 * read-only by the pane and the rest of the front matter is kept unchanged
 * ("an edit saves only what the editor shows the user"; the section-8 first
 * save repairs and the engine's save-count line are the only other writes).
 *
 * The editor saves with the engine's own `saveNote`, written on the text it
 * was opened with (section 9). It saves by itself after a pause without
 * typing and when the tab is hidden; a save asked for while another runs is
 * remembered and runs after it; a save that cannot succeed waits for new
 * text or the Save button, and a failed commit is retried with a growing
 * pause. After a conflict copy the editor moves to the copy and carries the
 * typing from the save's window; nothing saves on the old note while that
 * move is in flight. The editor and its draft stay open when a note is gone
 * on this device for the moment — deleted elsewhere, or loading — and a
 * dirty editor asks "Save and leave / Leave without saving / Stay" before an
 * in-app move, holding the move until the save is ok.
 *
 * A note that is deleted on this device is never written again by a clean
 * editor. Unsaved text still saves and brings the note back (section 9: a
 * save never drops the edit); the editor then says so and offers the delete
 * again.
 */
export function VaultNoteEditor({
  vaultId,
  note,
  client,
  autosavePauseMs = AUTOSAVE_PAUSE_MS,
  pressedDraft,
  onPressedDraftConsumed,
  onMoved,
  onDone,
  onRegisterLeaveGate,
  deletedElsewhere = false,
  onGone,
  onRevived,
  onDeleteAgain,
  deleteRef,
  offline = false,
}: {
  vaultId: string;
  note: NoteTextView | null;
  client: VaultClient | null;
  autosavePauseMs?: number;
  /** The window's carried typing (N-1), with whether Save was pressed; the pane hands it over on the remount road. */
  pressedDraft?: { draft: string; press: boolean } | null;
  /** Tells the pane the pressed draft was taken, so it clears it. */
  onPressedDraftConsumed?(): void;
  /** The save became a conflict copy: the pane keeps editing while the copy loads. */
  onMoved?(copyId: string): void;
  /** The user leaves the editor; the pane swaps back to the reader. */
  onDone?(): void;
  /** Registers the leave ask while the editor is dirty; the vault screen holds its navigations on it. */
  onRegisterLeaveGate?(gate: ((href: string | null) => Promise<boolean>) | null): void;
  /** The screen's own read says the note is deleted. */
  deletedElsewhere?: boolean;
  /** A clean editor on a deleted note: nothing to keep, the pane closes it. */
  onGone?(): void;
  /** A save met a deleted note: the screen reads and syncs again. */
  onRevived?(): void;
  /** The user asks to delete the note the save brought back. */
  onDeleteAgain?(): void;
  /** What a delete of this note asks of the editor. */
  deleteRef?: RefObject<EditorDeleteHandle | null>;
  /** The sync is offline: unsent text lives only in this browser (NEX-72). */
  offline?: boolean;
}) {
  const router = useRouter();
  const [session, setSession] = useState<EditorSession | null>(() =>
    note === null || note.unreadable ? null : sessionOf(note.id, note.text),
  );
  const [draft, setDraft] = useState<string>(() => pressedDraft?.draft ?? session?.body ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<SyncCode | null>(null);
  const [seenText, setSeenText] = useState<string>(note?.text ?? "");
  const [sessionId, setSessionId] = useState<string | null>(session?.id ?? null);
  const [lastFail, setLastFail] = useState<{ code: SyncCode; text: string; hold: boolean; attempts: number } | null>(null);
  /** A conflict move in flight: the copy's id while it loads, so nothing saves on the old note. */
  const [move, setMove] = useState<string | null>(null);
  const [ask, setAsk] = useState<{ href: string | null } | null>(null);
  const askResolve = useRef<((leave: boolean) => void) | null>(null);
  const resaveQueued = useRef(false);
  const savingRef = useRef(false);
  const draftRef = useRef(draft);
  const savedBodyRef = useRef<string | null>(session?.savedBody ?? null);
  const saveRef = useRef<(explicit: boolean, forDelete?: boolean) => Promise<"ok" | "fail" | "moved" | "skip">>(async () => "skip");
  const saveIfDirtyRef = useRef<() => void>(() => {});
  /** The session as the last save left it, before the next render shows it. */
  const sessionRef = useRef<EditorSession | null>(session);
  const inFlightRef = useRef<Promise<"ok" | "fail" | "moved" | "skip"> | null>(null);
  /** A delete holds the editor: only its own save runs. */
  const [held, setHeld] = useState(false);
  const heldRef = useRef(false);
  /** A save brought the note back and the screen's read has not caught up. */
  const aheadRef = useRef(false);
  const onGoneRef = useRef(onGone);
  /** False once the editor left the screen. */
  const onScreenRef = useRef(true);
  const [broughtBack, setBroughtBack] = useState(false);
  /**
   * A local save landed (NEX-72 F-1) and no fresh view has confirmed the
   * server took it. The value is the view object the save ran with: the same
   * stale object may re-render any number of times, and only a different
   * view object — a read that came back after a reload or a sync that ended
   * synced — may end the wait.
   */
  const [savedWaiting, setSavedWaiting] = useState<NoteTextView | null>(() =>
    peekSavedWaiting(vaultId, note?.id ?? null),
  );
  // The wait and its module entry move together (F-2): the entry is what a
  // remounted editor reads, the state is what this one renders. A null view
  // (the note gone for the moment, E7's road) ends the wait, as before.
  const holdSavedWaiting = (view: NoteTextView | null): void => {
    writeSavedWaitingEntry(vaultId, view);
    setSavedWaiting(view);
  };
  const dropSavedWaiting = (): void => {
    clearSavedWaitingEntry();
    setSavedWaiting(null);
  };

  // The window's carried typing (N-1), handed over by the pane (its take is
  // the only one, so effect order cannot double-fire). Same-instance road:
  // fix 2's render carry already moved the typing into the draft — keep it.
  // Remount road: this is the first draft, the initializer already used it.
  // A pressed Save fires once, as the explicit press the person made; typing
  // without a press stays dirty, and the editor's own autosave takes it.
  const tookPressedRef = useRef(false);
  useEffect(() => {
    if (tookPressedRef.current || pressedDraft === undefined || pressedDraft === null) return;
    tookPressedRef.current = true;
    onPressedDraftConsumed?.();
    if (draftRef.current === sessionRef.current?.savedBody) setDraft(pressedDraft.draft);
    if (pressedDraft.press) setTimeout(() => void saveRef.current(true), 0);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- fires once per handover; the press was already taken
  }, [pressedDraft]);
  // The window stays open while the copy loads, and the typing in it keeps
  // changing (N-1): the entry rides the latest draft, pressed or not. The
  // state, not the ref — draftRef still holds the previous draft when this
  // effect runs.
  useEffect(() => {
    if (move === null || session === null) return;
    if (draft !== session.savedBody) {
      queuePendingCopySave({ vaultId, copyId: move, draft, press: false });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- rides the move window; session rides move
  }, [draft, move]);

  const dirty = session !== null && draft !== session.savedBody;
  // The unsent text (NEX-72): the draft, a version this device has saved and
  // not pushed (the view's own word), or a local save whose view has not come
  // back yet (F-1: the view was read before the save, so it still says
  // pending: false; savedWaiting holds that save's view object).
  const holdsUnsent = dirty || savedWaiting !== null || (note?.pending ?? false);
  if (savedWaiting !== null && note !== null && note !== savedWaiting) {
    if (note.id !== sessionId) {
      dropSavedWaiting(); // another note owns the editor now
    } else if (!note.unreadable && !note.pending) {
      dropSavedWaiting(); // the fresh read says the server has the version
    } else {
      holdSavedWaiting(note); // still not on the server: keep waiting, follow the fresh view
    }
  }

  // A different note id is another session; the copy of a conflict move
  // carries the typing that happened while its save ran. A sync reload that
  // brings another version of the same note is taken by a clean editor; a
  // dirty one keeps its draft and stays open (R1) — seenText stays behind,
  // so the newer version arrives as soon as the draft is back at the saved
  // body. Only a lock, a sign-out or an account change closes the editor,
  // and that is the screen's gate.
  if (note !== null && !note.unreadable) {
    if (move !== null && note.id === move && session !== null) {
      const fresh = sessionOf(note.id, note.text);
      setSessionId(note.id);
      setSession(fresh);
      // The typing since the save — during its window or after it — moves to the copy (fix 2).
      setDraft(draft !== session.savedBody ? draft : fresh.body);
      setError(null);
      setSeenText(note.text);
      setMove(null);
      setBroughtBack(false);
    } else if (note.id !== sessionId) {
      const fresh = sessionOf(note.id, note.text);
      setSessionId(note.id);
      setSession(fresh);
      setDraft(fresh.body);
      setError(null);
      setSeenText(note.text);
      setBroughtBack(false);
    } else if (note.text !== seenText && !saving && session !== null && draft === session.savedBody) {
      const fresh = sessionOf(note.id, note.text);
      setSession(fresh);
      setDraft(fresh.body);
      setSeenText(note.text);
    }
  }

  const answer = (leave: boolean): void => {
    const resolve = askResolve.current;
    askResolve.current = null;
    setAsk(null);
    resolve?.(leave);
  };
  const discard = (): void => {
    if (session !== null) setDraft(session.savedBody);
  };
  const runLeave = (href: string | null): Promise<boolean> => {
    if (askResolve.current !== null) askResolve.current(false);
    const { promise, resolve } = Promise.withResolvers<boolean>();
    askResolve.current = resolve;
    setAsk({ href });
    return promise;
  };

  const save = (explicit: boolean, forDelete = false): Promise<"ok" | "fail" | "moved" | "skip"> => {
    // While a delete holds the editor, the armed Back save, the hide save, the
    // autosave and a queued save must not write the note behind it.
    if (heldRef.current && !forDelete) return Promise.resolve("skip");
    // savingRef decides across renders: the queued save of fix 4 must see the
    // real state, not the one a stale closure captured.
    if (savingRef.current || move !== null || session === null || client === null) {
      // A save asked for while another runs is remembered, not dropped (fix 4).
      if (savingRef.current && move === null && session !== null && client !== null) resaveQueued.current = true;
      // A Save pressed while the copy of a conflict move is still loading is
      // remembered outside this instance (N-1): the move's completion remounts
      // the pane, and this instance would die with its draft.
      if (explicit && move !== null && session !== null && client !== null) {
        queuePendingCopySave({ vaultId, copyId: move, draft: draftRef.current, press: true });
      }
      return Promise.resolve("skip");
    }
    setError(null);
    setSaving(true);
    savingRef.current = true;
    // The delete's own save can follow another one before this component has
    // rendered again: it reads what that save left behind, not this closure.
    const at = forDelete
      ? { session: sessionRef.current?.id === session.id ? sessionRef.current : session, draft: draftRef.current }
      : { session, draft };
    const text = repairForFirstSave(at.session.head + at.draft, at.session.id);
    const send = () => client.engine.saveNote(vaultId, at.session.id, text, { text: at.session.writtenOn });
    // Read first: does this device hold the note as deleted? Unsaved text is
    // sent at once all the same (a closing tab must not lose it); a clean
    // draft waits for the answer and never writes a deleted note.
    const before = deletedOnDevice(client, vaultId, at.session.id);
    const sent = at.draft === at.session.savedBody ? before.then((gone) => (gone ? null : send())) : send();
    const settled = (result: Awaited<typeof sent>, gone: boolean): "ok" | "fail" | "moved" | "skip" => {
      setSaving(false);
      savingRef.current = false;
      inFlightRef.current = null;
      if (result === null) {
        onGone?.();
        return "skip";
      }
      if (!result.ok) {
        setError(result.code);
        setLastFail((previous) => ({
          code: result.code,
          text,
          hold: DOOMED_CODES[result.code] === true,
          attempts: previous !== null && previous.code === result.code ? previous.attempts + 1 : 0,
        }));
        // The queued save still runs after a failed one (fixes 4, 5).
        if (resaveQueued.current) {
          resaveQueued.current = false;
          setTimeout(() => void saveRef.current(false), 0);
        }
        return "fail";
      }
      setLastFail(null);
      if (result.value.kind === "conflict-copy") {
        if (gone) toast("This note was deleted somewhere else. Your text was saved as a copy.");
        else if (explicit) toast("Saved as a conflict copy of this note.");
        // The copy holds the sent text; typing from the save's window and
        // after it moves to the copy when it loads. Until then nothing
        // saves (fix 2).
        setMove(result.value.copyId);
        resaveQueued.current = false;
        // A delete's save can end after the user left the note: do not pull them to the copy.
        if (!forDelete || onScreenRef.current) {
          onMoved?.(result.value.copyId);
          router.replace(`/vault/${vaultId}/${result.value.copyId}`);
        }
        if (gone) onRevived?.();
        return "moved";
      }
      // The saved body is what dirty compares against (R2): the editor is
      // clean exactly when the textarea holds it again. The refs follow at
      // once, so the leave ask's loop sees the fresh state without a render.
      savedBodyRef.current = at.draft;
      sessionRef.current = { ...at.session, writtenOn: text, savedBody: at.draft };
      setSession(sessionRef.current);
      if (gone) {
        if (result.value.kind === "saved") {
          // The save revived the note (the engine answers only after its
          // commit). The screen's deletedElsewhere prop can be stale here:
          // a read that started before the save lands after it and says
          // deleted (N-2). aheadRef true holds the editor open until the
          // fresh read arrives; the banner shows from now on.
          aheadRef.current = true;
          setBroughtBack(true);
        }
        onRevived?.();
      }
      if (explicit && result.value.kind === "saved") toast("Saved."); // an autosave says nothing: the status line says it
      if (result.value.kind === "saved") {
        // F-1 (NEX-72): the version is saved on this device and the view prop
        // was read before the save, so it cannot say whether the server took
        // it. The editor holds the unsent notice until a fresh view arrives
        // (the block under holdsUnsent) or a sync confirms the push. The
        // module entry rides along, so the wait survives the Done→Edit
        // remount (F-2).
        holdSavedWaiting(note);
      }
      if (resaveQueued.current) {
        resaveQueued.current = false;
        setTimeout(() => void saveRef.current(false), 0);
      }
      return "ok";
    };
    // A failed save is shown at once; only an ok one asks what this device held.
    const run = sent.then((result) =>
      result !== null && !result.ok ? settled(result, false) : before.then((gone) => settled(result, gone)),
    );
    inFlightRef.current = run;
    return run;
  };

  /** Saves what is typed and waits for a save in flight, with the text locked. */
  const holdForDelete = async (): Promise<string | null> => {
    heldRef.current = true;
    setHeld(true);
    if (move !== null) return HOLD_MOVED;
    if (session === null) return null;
    for (let round = 0; round < 5; round += 1) {
      const running = inFlightRef.current;
      if (running !== null) {
        if ((await running) === "moved") return HOLD_MOVED;
        continue;
      }
      if (draftRef.current === savedBodyRef.current) return null;
      const outcome = await saveRef.current(false, true);
      if (outcome === "moved") return HOLD_MOVED;
      if (outcome !== "ok") return HOLD_UNSAVED;
    }
    return HOLD_UNSAVED;
  };

  useEffect(() => {
    saveRef.current = save;
    draftRef.current = draft;
    savedBodyRef.current = session?.savedBody ?? null;
    sessionRef.current = session;
    onGoneRef.current = onGone;
    saveIfDirtyRef.current = () => {
      if (move === null && session !== null && draft !== session.savedBody) void save(false);
    };
  });

  useEffect(() => {
    if (deleteRef === undefined) return;
    deleteRef.current = {
      unsaved: () => session !== null && draftRef.current !== savedBodyRef.current,
      hold: holdForDelete,
      release: () => {
        heldRef.current = false;
        setHeld(false);
      },
    };
    return () => {
      deleteRef.current = null;
    };
  });

  useEffect(() => {
    onScreenRef.current = true;
    return () => {
      onScreenRef.current = false;
    };
  }, []);

  // Deleted while open: a clean editor closes; unsaved text keeps it open.
  useEffect(() => {
    if (!deletedElsewhere) {
      aheadRef.current = false;
      return;
    }
    if (!dirty && !saving && move === null && !aheadRef.current) onGoneRef.current?.();
  }, [deletedElsewhere, dirty, saving, move]);

  // Saves by itself after the pause; a save that cannot succeed is not
  // repeated until the text changes, and a failed commit backs off (fix 10).
  // It never runs while a conflict move is in flight (fix 2), and it never
  // asks the sync runner for a run: the push rides the runner's own cadence,
  // so one writing session makes at most about one server version per two
  // minutes.
  useEffect(() => {
    if (!dirty || saving || held || move !== null || session === null) return;
    const full = session.head + draft;
    if (lastFail !== null && lastFail.hold && lastFail.text === full) return;
    const delay =
      lastFail !== null && !lastFail.hold
        ? Math.min(autosavePauseMs * 2 ** Math.min(lastFail.attempts, 5), MAX_BACKOFF_MS)
        : autosavePauseMs;
    const timer = setTimeout(() => void saveRef.current(false), delay);
    // Node's Timeout, untyped here: a test process would otherwise wait the
    // pause out; browsers return a number and ignore this.
    const cancellable = timer as unknown as { unref?: () => void };
    cancellable.unref?.();
    return () => clearTimeout(timer);
  }, [draft, saving, held, dirty, move, session, lastFail, autosavePauseMs]);

  // Saves when the tab is hidden; pagehide attempts a last one. A save
  // asked for while another runs is queued and runs after it (fix 4).
  useEffect(() => {
    const onVisibility = (): void => {
      if (document.visibilityState === "hidden") saveIfDirtyRef.current();
    };
    const onPageHide = (): void => saveIfDirtyRef.current();
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", onPageHide);
    };
  }, []);

  // The leave ask: while dirty, the vault screen holds its navigations on
  // it (fix 6).
  useEffect(() => {
    if (!dirty || onRegisterLeaveGate === undefined) return;
    onRegisterLeaveGate((href) => runLeave(href));
    return () => onRegisterLeaveGate(null);
  }, [dirty, onRegisterLeaveGate]);

  // In-app links: hold the move, ask, then save or leave (fixes 5, 12).
  // Browser Back cannot be held: its save rides the module-level listener
  // (fix 14), which Next's own handler cannot remove, so the unmounting
  // editor still saves. Clean hands the registration back.
  useEffect(() => {
    if (!dirty) {
      clearBackSave();
      return;
    }
    armBackSave(() => saveIfDirtyRef.current());
    const onClick = (event: MouseEvent): void => {
      const target = event.target as Element | null;
      const anchor = typeof target?.closest === "function" ? target.closest("a[href]") : null;
      if (anchor === null) return;
      const href = anchor.getAttribute("href");
      if (href === null || !href.startsWith("/")) return;
      event.preventDefault();
      event.stopPropagation();
      void runLeave(href).then((leave) => {
        // The click was held: the leave navigates only now, after the save.
        if (leave && href !== null) router.push(href);
      });
    };
    const onBeforeUnload = (event: BeforeUnloadEvent): void => {
      event.preventDefault();
      event.returnValue = "";
    };
    document.addEventListener("click", onClick, true);
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => {
      document.removeEventListener("click", onClick, true);
      window.removeEventListener("beforeunload", onBeforeUnload);
    };
  }, [dirty]);

  if (session === null) {
    return (
      <div className="grid flex-1 place-items-center p-6">
        <p className="text-sm text-muted-foreground">This note cannot be edited on this device.</p>
      </div>
    );
  }

  const saveAndLeave = async (): Promise<void> => {
    for (let round = 0; round < 5; round += 1) {
      const outcome = await saveRef.current(true);
      if (outcome !== "ok") {
        answer(false); // a failure stays with the message; a move navigates by itself
        return;
      }
      if (draftRef.current === savedBodyRef.current) {
        answer(true); // clean: the leave can go
        return;
      }
      // typing landed while the save ran: the next round saves it
    }
    answer(true); // the queued save carries the rest
  };

  /** The exact text on screen, saved to a file by the browser; nothing goes to the server (NEX-72). */
  const saveCopy = (): void => {
    if (session === null) return;
    const blob = new Blob([session.head + draft], { type: "text/markdown" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = (note?.path ?? "note.md").split("/").pop() || "note.md";
    link.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex h-10 shrink-0 items-center gap-2 border-b border-rule px-4">
        <span className="text-xs text-muted-foreground">{saving ? "Saving…" : dirty ? "Saves automatically" : "Saved"}</span>
        {error !== null && (
          <span role="alert" className="min-w-0 truncate text-xs text-destructive">
            {CODE_TEXT[error] ?? "Saving failed on this device. Your text is kept — try again."}
          </span>
        )}
        <div className="ml-auto flex shrink-0 items-center gap-1.5">
          <Button
            variant="ghost"
            onClick={() => {
              if (!dirty) {
                onDone?.();
                return;
              }
              void runLeave(null).then((leave) => {
                if (leave) onDone?.();
              });
            }}
          >
            Done
          </Button>
          <Button onClick={() => void saveRef.current(true)} disabled={saving || held}>
            Save
          </Button>
        </div>
      </div>
      {broughtBack && (
        <div
          role="status"
          className="flex shrink-0 flex-wrap items-center gap-2 border-b border-rule bg-pill-warning px-4 py-2 text-sm text-pill-warning-foreground"
        >
          <p className="min-w-0 flex-1">{BROUGHT_BACK}</p>
          <Button variant="outline" size="sm" onClick={onDeleteAgain}>
            Delete again
          </Button>
        </div>
      )}
      {note?.marks.includes("edited-after-delete") && (
        <div
          role="status"
          className="flex shrink-0 flex-wrap items-center gap-2 border-b border-rule bg-pill-warning px-4 py-2 text-sm text-pill-warning-foreground"
        >
          <p className="min-w-0 flex-1">{MARK_BROUGHT_BACK}</p>
          {onDeleteAgain && (
            <Button variant="outline" size="sm" onClick={onDeleteAgain}>
              Delete again
            </Button>
          )}
        </div>
      )}
      {offline && holdsUnsent && (
        <div
          role="status"
          className="flex shrink-0 flex-wrap items-center gap-2 border-b border-rule bg-pill-warning px-4 py-2 text-sm text-pill-warning-foreground"
        >
          <p className="min-w-0 flex-1">This text is not sent yet. It lives only in this browser until the vault syncs.</p>
          <Button variant="outline" size="sm" onClick={saveCopy}>
            Save a copy
          </Button>
        </div>
      )}
      <textarea
        aria-label="Note body"
        readOnly={held}
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        autoComplete="off"
        spellCheck={false}
        className="min-h-0 w-full flex-1 resize-none bg-background p-4 font-mono text-sm leading-relaxed text-foreground outline-none"
      />
      {ask !== null && (
        <Dialog open onOpenChange={(value) => (value ? undefined : answer(false))}>
          <DialogContent className="max-w-sm">
            <DialogTitle>Unsaved changes</DialogTitle>
            <DialogDescription>This note has text that is not saved yet.</DialogDescription>
            <div className="grid gap-2">
              <Button onClick={() => void saveAndLeave()}>Save and leave</Button>
              <Button
                variant="outline"
                onClick={() => {
                  discard();
                  answer(true);
                }}
              >
                Leave without saving
              </Button>
              <Button variant="ghost" onClick={() => answer(false)} autoFocus>
                Stay
              </Button>
            </div>
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}

/**
 * The new-note dialog: the path (and an optional title) build the note's
 * front matter with `dx-save-count: 1`; the engine's `createNote` seals and
 * commits it locally. One create runs at a time, and the id comes back once:
 * later saves of that note go through the editor's `saveNote`, never a
 * second create.
 */
export function NewNoteDialog({
  client,
  vaultId,
  open,
  onClose,
  onCreated,
}: {
  client: VaultClient;
  vaultId: string;
  open: boolean;
  onClose(): void;
  onCreated(noteId: string): void;
}) {
  const [path, setPath] = useState("");
  const [title, setTitle] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [openedFor, setOpenedFor] = useState(false);

  // Each time the dialog opens, its fields start empty (state adjusted when the props change).
  if (openedFor !== open) {
    setOpenedFor(open);
    if (open) {
      setPath("");
      setTitle("");
      setError(null);
    }
  }

  async function submit(): Promise<void> {
    if (busy) return; // one create at a time
    const cleanPath = path.trim();
    if (!isValidPath(cleanPath).valid) {
      setError(newNoteError);
      return;
    }
    const cleanTitle = title.trim();
    if (cleanTitle !== "" && !isValidTitle(cleanTitle)) {
      setError(titleError);
      return;
    }
    // Built line by line: a String.replace replacement would read `$&` and
    // `$$` in a title or path as patterns (fix 8).
    const lines = ["---", `path: ${scalarText(cleanPath)}`];
    if (cleanTitle !== "") lines.push(`title: ${scalarText(cleanTitle)}`);
    lines.push("dx-save-count: 1", "---", "");
    setBusy(true);
    setError(null);
    try {
      const result = await client.engine.createNote(vaultId, lines.join("\n"));
      if (result.ok) {
        onClose();
        onCreated(result.value.id);
      } else if (result.code === "path-taken") {
        setError("Another note already uses this path.");
      } else if (result.code === "path-rule7") {
        setError("This path clashes with a note or folder of the same name.");
      } else if (result.code === "vault-full") {
        setError("This vault is full (50,000 notes).");
      } else if (result.code === "locked" || result.code === "account-changed") {
        onClose();
      } else {
        setError("This note could not be created. Try again.");
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={(value) => (value ? undefined : onClose())}>
      <DialogContent className="max-w-sm">
        <DialogTitle>New note</DialogTitle>
        <DialogDescription>The path is the folder and name of the note. It shows on every device.</DialogDescription>
        <form
          className="grid gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <Field label="Path" htmlFor="note-create-path" error={error} hint="Folders with / — ends in .md">
            <input
              id="note-create-path"
              className={INPUT}
              value={path}
              onChange={(event) => setPath(event.target.value)}
              placeholder="notes/plan.md"
              autoFocus
              // The path is decrypted vault content: keep it out of the browser's saved form entries.
              autoComplete="off"
              spellCheck={false}
            />
          </Field>
          <Field label="Title" htmlFor="note-create-title" hint="Optional.">
            <input
              id="note-create-title"
              className={INPUT}
              value={title}
              maxLength={300}
              onChange={(event) => setTitle(event.target.value)}
              autoComplete="off"
              spellCheck={false}
            />
          </Field>
          <Button type="submit" disabled={busy}>
            Create the note
          </Button>
        </form>
      </DialogContent>
    </Dialog>
  );
}
