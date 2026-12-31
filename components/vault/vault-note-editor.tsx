"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Field, INPUT } from "@/components/team/settings-row";
import { splitNoteText } from "@/lib/vault/text";
import { isValidPath } from "@/lib/vault/path";
import { newNoteText, repairForFirstSave } from "@/lib/vault/note-text";
import { scalarText } from "@/lib/vault/frontmatter";
import type { NoteTextView } from "@/lib/vault/read";
import type { SyncCode } from "@/lib/vault/sync";
import type { VaultClient } from "@/lib/vault/client";

/** The pause without typing before the editor saves by itself. */
export const AUTOSAVE_PAUSE_MS = 3000;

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

const newNoteError = "Use a path like notes/plan.md — folders with /, ending in .md.";

/**
 * The note editor: a plain textarea over the body only — the path is shown
 * read-only by the pane and the rest of the front matter is kept unchanged
 * ("an edit saves only what the editor shows the user"; the section-8 first
 * save repairs and the engine's save-count line are the only other writes).
 *
 * The editor saves with the engine's own `saveNote`, written on the text it
 * was opened with (section 9): a lost reply, a 409 or a full trash are the
 * sync's to settle, and the text never leaves the browser unencrypted. It
 * saves by itself after a pause without typing and when the tab is hidden,
 * so a lock or a crash loses at most the pause; one save runs at a time;
 * after a conflict copy it moves to the copy; unsaved text asks or saves
 * before an in-app navigation, and the browser's own leave prompt covers
 * close and reload.
 */
export function VaultNoteEditor({
  vaultId,
  note,
  client,
  autosavePauseMs = AUTOSAVE_PAUSE_MS,
  onMoved,
  onDone,
}: {
  vaultId: string;
  note: NoteTextView | null;
  client: VaultClient | null;
  autosavePauseMs?: number;
  /** The save became a conflict copy: the pane keeps editing while the copy loads. */
  onMoved?(copyId: string): void;
  /** The user leaves the editor; the pane swaps back to the reader. */
  onDone?(): void;
}) {
  const router = useRouter();
  const [session, setSession] = useState<EditorSession | null>(() =>
    note === null || note.unreadable ? null : sessionOf(note.id, note.text),
  );
  const [draft, setDraft] = useState<string>(() => session?.body ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<SyncCode | null>(null);
  const typedDuringSave = useRef(false);
  const [seenText, setSeenText] = useState<string>(note?.text ?? "");
  const saveRef = useRef<() => void>(() => {});
  const saveIfDirtyRef = useRef<() => void>(() => {});
  const [sessionId, setSessionId] = useState<string | null>(session?.id ?? null);

  // A different note id is another session: the copy of a conflict move (R3)
  // or another note. A sync reload brings another version of the same note:
  // a clean editor takes it, a dirty one keeps its draft and stays open (R1).
  // Only a lock, a sign-out or an account change closes it, and that is the
  // screen's gate.
  if (note !== null && !note.unreadable) {
    if (note.id !== sessionId) {
      const fresh = sessionOf(note.id, note.text);
      setSessionId(note.id);
      setSession(fresh);
      setDraft(fresh.body);
      setError(null);
      setSeenText(note.text);
    } else if (note.text !== seenText) {
      setSeenText(note.text);
      if (!saving && session !== null && draft === session.savedBody) {
        const fresh = sessionOf(note.id, note.text);
        setSession(fresh);
        setDraft(fresh.body);
      }
    }
  }

  const dirty = session !== null && draft !== session.savedBody;

  const save = (): void => {
    if (saving || session === null || client === null) return; // one save at a time (R4)
    setError(null);
    setSaving(true);
    typedDuringSave.current = false;
    const at = { session, draft };
    const text = repairForFirstSave(at.session.head + at.draft, at.session.id);
    void client.engine.saveNote(vaultId, at.session.id, text, { text: at.session.writtenOn }).then((result) => {
      setSaving(false);
      if (!result.ok) {
        setError(result.code);
        return;
      }
      if (result.value.kind === "conflict-copy") {
        toast("Saved as a conflict copy of this note.");
        onMoved?.(result.value.copyId);
        router.replace(`/vault/${vaultId}/${result.value.copyId}`);
        return;
      }
      // The saved text is what the next save is written on (R2); the dirty
      // flag survives it only when the user typed while the save ran.
      setSession({ ...at.session, writtenOn: text, ...(typedDuringSave.current ? {} : { savedBody: at.draft }) });
      if (result.value.kind === "saved") toast("Saved.");
    });
  };

  useEffect(() => {
    saveRef.current = save;
    saveIfDirtyRef.current = () => {
      if (session !== null && draft !== session.savedBody) save();
    };
  });

  // Saves by itself after the pause (change 1). It never asks the sync
  // runner for a run: the push rides the runner's own cadence, so one
  // writing session makes at most about one server version per two minutes.
  useEffect(() => {
    if (!dirty || saving) return;
    const timer = setTimeout(() => saveRef.current(), autosavePauseMs);
    return () => clearTimeout(timer);
  }, [draft, saving, dirty, autosavePauseMs]);

  // Saves when the tab is hidden; pagehide attempts a last one.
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

  // beforeunload does not cover moves inside the app (change 4): while
  // dirty, an in-app link asks first — Save lets it through and saves, and
  // Leave stays. The browser's Back cannot be held, so it saves at once.
  useEffect(() => {
    if (!dirty) return;
    const onClick = (event: MouseEvent): void => {
      const target = event.target as Element | null;
      const anchor = typeof target?.closest === "function" ? target.closest("a[href]") : null;
      if (anchor === null) return;
      if (!window.confirm("Save changes before leaving?")) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      saveRef.current();
    };
    const onPopstate = (): void => saveRef.current();
    const onBeforeUnload = (event: BeforeUnloadEvent): void => {
      event.preventDefault();
      event.returnValue = "";
    };
    document.addEventListener("click", onClick, true);
    window.addEventListener("popstate", onPopstate);
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => {
      document.removeEventListener("click", onClick, true);
      window.removeEventListener("popstate", onPopstate);
      window.removeEventListener("beforeunload", onBeforeUnload);
    };
  }, [dirty]);

  if (note === null || note.unreadable || session === null) {
    return (
      <div className="grid flex-1 place-items-center p-6">
        <p className="text-sm text-muted-foreground">This note cannot be edited on this device.</p>
      </div>
    );
  }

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
              if (!window.confirm("Save changes before leaving?")) return;
              saveRef.current();
              onDone?.();
            }}
          >
            Done
          </Button>
          <Button onClick={() => saveRef.current()} disabled={saving}>
            Save
          </Button>
        </div>
      </div>
      <textarea
        aria-label="Note body"
        value={draft}
        onChange={(event) => {
          if (saving) typedDuringSave.current = true;
          setDraft(event.target.value);
          setError(null);
        }}
        autoComplete="off"
        spellCheck={false}
        className="min-h-0 w-full flex-1 resize-none bg-background p-4 font-mono text-sm leading-relaxed text-foreground outline-none"
      />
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
    const base = newNoteText(cleanPath);
    if (base === null) {
      setError(newNoteError);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const cleanTitle = title.trim();
      const text =
        cleanTitle === ""
          ? base
          : base.replace(
              `path: ${scalarText(cleanPath)}\n`,
              `path: ${scalarText(cleanPath)}\ntitle: ${scalarText(cleanTitle)}\n`,
            );
      const result = await client.engine.createNote(vaultId, text);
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
