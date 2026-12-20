"use client";

import { useState, useEffect, useRef, useCallback, useMemo, useSyncExternalStore, type RefObject } from "react";
import { useSearchParams } from "next/navigation";
import type { EditorView } from "@codemirror/view";
import dynamic from "next/dynamic";
import { EditorToolbar } from "@/components/editor-toolbar";
import { EditorPreview } from "@/components/editor-preview";
import { EditorPublishBar } from "@/components/editor-publish-bar";
import { useAutoSave } from "@/lib/use-auto-save";
import { useEditorAutoSave } from "@/lib/use-editor-auto-save";
import type { EditorPaneRef } from "@/components/editor-pane";
import {
  useScrollSync,
  parseHeadings,
} from "@/lib/use-scroll-sync";
import { VersionHistory } from "@/components/version-history";
import { nanoid } from "nanoid";
import { toast } from "sonner";
import { useAuth } from "@/components/auth-provider";
import { useOptionalAccountKey } from "@/components/account-key-provider";
import { apiErrorDetail, authFetch } from "@/lib/api-client";
import type { components } from "@/lib/api-types";
import {
  AccountKeyError,
  assertAccountKeyGuard,
  captureAccountKeyGuard,
  getAccountKeyStatus,
  openItem,
  refresh,
} from "@/lib/account-key-session";
import {
  MAX_EMBEDDED_IMAGE_BYTES,
  UNTITLED_NAME,
  decodeEncryptedBody,
  draftsAllowed,
  initialEncryptSwitch,
  isEmbeddableImage,
  loadedDisplayName,
  shouldHideWhileLocked,
  stillSameAccount,
  userChanged,
} from "@/lib/editor-encrypt";
import { removeDraft } from "@/lib/draft-storage";
import { parseKeyFragment } from "@/lib/crypto";
import { Ban, History, Lock, TriangleAlert, X, type LucideIcon } from "lucide-react";
import { EditorBlocked, EditorSkeleton, Pane } from "@/components/app-shell/editor-panes";
import { Button } from "@/components/ui/button";
import { UnlockDialog } from "@/components/account-key/unlock-dialog";

const EditorPane = dynamic(
  () =>
    import("@/components/editor-pane").then((mod) => mod.EditorPane),
  { ssr: false }
);

type TabMode = "write" | "preview" | "history";

const timeFormat = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
type ShareMeta = components["schemas"]["ShareMeta"];

/** Opening a share that deletes itself on its first read would destroy it, so the editor never reads its content. */
function consumedOnRead(meta: ShareMeta): boolean {
  return meta.burn_after_reading || meta.one_time_download;
}

/** Where loading an existing share stands. Anything but "ready" keeps the editor, and its Update button, out of reach. */
type EditorGate =
  | { status: "loading" }
  | { status: "ready" }
  | { status: "blocked"; icon: LucideIcon; title: string; message: string }
  // A DXE1 row met with the tab locked: unlock and the load runs again.
  | { status: "locked-encrypted" };

const LOAD_FAILED = "Could not load this document.";

function blocked(icon: LucideIcon, title: string, message: string): EditorGate {
  return { status: "blocked", icon, title, message };
}

/** No-op subscription for useSyncExternalStore hydration detection. */
const emptySubscribe = () => () => {};

/** A dropped or pasted image becomes a data URL in place, never an upload. */
function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error("The image could not be read."));
    reader.readAsDataURL(file);
  });
}

export function EditorShell() {
  const searchParams = useSearchParams();
  const editSlug = searchParams.get("slug");

  const [content, setContent] = useState("");
  const [tab, setTab] = useState<TabMode>("write");
  // False during SSR/hydration, true on the client after mount — gates the
  // loading skeleton and client-only initialization below.
  const mounted = useSyncExternalStore(
    emptySubscribe,
    () => true,
    () => false
  );
  const [editTitle, setEditTitle] = useState<string | undefined>();
  const [title, setTitle] = useState("");
  const [initialTitle, setInitialTitle] = useState("");
  const [cursor, setCursor] = useState({ line: 1, column: 1 });
  const handleCursorChange = useCallback((line: number, column: number) => setCursor({ line, column }), []);
  const [showVersionHistory, setShowVersionHistory] = useState(false);
  const editorPaneRef = useRef<EditorPaneRef>(null);
  const previewContainerRef = useRef<HTMLDivElement>(null);
  const [initialContent, setInitialContent] = useState<string | null>(null);
  const { user, loading: authLoading } = useAuth();
  const accountKey = useOptionalAccountKey();
  const keyStatus = accountKey?.status ?? null;
  const [gate, setGate] = useState<EditorGate>(editSlug ? { status: "loading" } : { status: "ready" });
  const [loadedIsPrivate, setLoadedIsPrivate] = useState(false);
  // The loaded page is a DXE1 row; the Encrypt switch starts on for it.
  const [loadedEncrypted, setLoadedEncrypted] = useState(false);
  // The page is an encrypted page — loaded as a DXE1 row, or published or
  // updated with encryption in this editor. The locked pane is for that page
  // only; a plain page keeps its editor when the tab locks.
  const [pageIsEncrypted, setPageIsEncrypted] = useState(false);
  const [encryptOn, setEncryptOn] = useState(() => initialEncryptSwitch(false));
  // Reading content counts a view, so a re-run of the load effect must not read it twice. Set only once the
  // session has been restored: before that the requests carry no credentials and would be refused or misread.
  const loadStartedFor = useRef<string | null>(null);
  // Bumped when a load must run again (unlock, restore, a second user): the effect reads it.
  const [loadRun, setLoadRun] = useState(0);
  // Bumped when a second user arrives: a fresh pane (no undo history) and a fresh bar (no result row).
  const [userEpoch, setUserEpoch] = useState(0);
  const [lockDialogOpen, setLockDialogOpen] = useState(false);
  // The content last saved by a successful publish or update; edits since then are what the unload warning protects.
  const [publishedContent, setPublishedContent] = useState<string | null>(null);
  const isDirty = content.length > 0 && content !== (publishedContent ?? initialContent ?? "");

  const draftsOk = draftsAllowed(encryptOn, loadedEncrypted);
  const { hasDraft, restoreDraft, clearDraft } = useEditorAutoSave(content, { enabled: draftsOk });
  const autoSave = useAutoSave(content, {
    namespace: editSlug ? `edit-${editSlug}` : "editor",
    debounceMs: 2000,
    enabled: mounted && draftsOk,
  });

  /** Every draft this editor could hold, gone at once: the two namespaced keys and the share-page editor's. */
  const deleteEditorDrafts = useCallback(
    (slug?: string | null) => {
      removeDraft("editor");
      if (slug) removeDraft(`edit-${slug}`);
      clearDraft();
    },
    [clearDraft],
  );

  /** The switch's confirmed change; turning it on deletes this editor's stored drafts at once. */
  const handleEncryptChange = useCallback(
    (next: boolean) => {
      setEncryptOn(next);
      if (next) deleteEditorDrafts(editSlug);
    },
    [deleteEditorDrafts, editSlug],
  );

  // The editor route never carries #key=: dropped on mount, ignored.
  useEffect(() => {
    if (typeof window === "undefined") return;
    if (parseKeyFragment(window.location.hash) !== null) {
      history.replaceState(null, "", window.location.pathname + window.location.search);
    }
  }, []);

  /** A second user in this tab never meets the first user's page: everything held is dropped, nothing stored. */
  const resetForUserChange = useCallback(() => {
    setContent("");
    setTitle("");
    setInitialTitle("");
    setEditTitle(undefined);
    setPublishedContent(null);
    setLoadedIsPrivate(false);
    setLoadedEncrypted(false);
    setPageIsEncrypted(false);
    setEncryptOn(false);
    setTab("write");
    setShowVersionHistory(false);
    // A new page becomes an empty editor (no draft restore); a slug page runs
    // today's owner check again for the new user, as a reload would.
    setInitialContent(editSlug ? null : "");
    setGate(editSlug ? { status: "loading" } : { status: "ready" });
    loadStartedFor.current = null;
    // A load still in flight leaves every effect dependency unchanged: bump
    // the run so the slug page loads again, now for the account just signed in.
    if (editSlug) setLoadRun((n) => n + 1);
    setUserEpoch((n) => n + 1);
  }, [editSlug]);

  const lastNonNullUid = useRef<string | null>(null);
  useEffect(() => {
    const uid = user?.uid ?? null;
    const changed = userChanged(lastNonNullUid.current, uid);
    // The last non-null uid is remembered across sign-outs; a sign-out alone changes nothing.
    if (uid !== null) lastNonNullUid.current = uid;
    if (!changed) return;
    resetForUserChange();
  }, [user, resetForUserChange]);

  const loadEncryptedPage = useCallback(
    async (path: string, meta: ShareMeta, slug: string): Promise<EditorGate | null> => {
      // The open is held to the account that started it: captured before any wait.
      const loadGuard = captureAccountKeyGuard();
      // A legacy encrypted row (no enc_version) has no key this editor could try.
      if (meta.enc_version == null) {
        return blocked(Lock, "Encrypted shares can't be edited here.", "Its content is encrypted, and the editor cannot decrypt it. Publish a new document instead.");
      }
      // The account key decides; "unknown" means the record has not been read yet.
      if (getAccountKeyStatus() === "unknown") await refresh();
      if (!stillSameAccount(() => assertAccountKeyGuard(loadGuard))) return null;
      const status = getAccountKeyStatus();
      if (status === "locked") return { status: "locked-encrypted" };
      if (status === "none") {
        return blocked(Lock, "This page cannot be opened here.", "This page was encrypted with an account key this account no longer has. It cannot be opened here.");
      }
      if (status !== "unlocked") {
        // Still unknown after a refresh: the record could not be read.
        throw new Error(LOAD_FAILED);
      }
      const contentRes = await authFetch(`${path}/content`);
      if (!stillSameAccount(() => assertAccountKeyGuard(loadGuard))) return null;
      if (!contentRes.ok) {
        const detail = await apiErrorDetail(contentRes, LOAD_FAILED);
        if (!stillSameAccount(() => assertAccountKeyGuard(loadGuard))) return null;
        return blocked(TriangleAlert, "This document could not be opened.", detail);
      }
      const body = (await contentRes.json()) as Parameters<typeof decodeEncryptedBody>[0];
      if (!stillSameAccount(() => assertAccountKeyGuard(loadGuard))) return null;
      try {
        const decoded = await decodeEncryptedBody(body, openItem);
        if (!stillSameAccount(() => assertAccountKeyGuard(loadGuard))) return null;
        if (!decoded.ok) {
          // A body this editor cannot open is never text on screen.
          return blocked(Lock, "This page cannot be opened.", "Its content is not in the shape of an encrypted page, so it is not shown as text.");
        }
        if (!stillSameAccount(() => assertAccountKeyGuard(loadGuard))) return null;
        setLoadedIsPrivate(meta.is_private);
        setLoadedEncrypted(true);
        setPageIsEncrypted(true);
        setEncryptOn(initialEncryptSwitch(true));
        const pageTitle = decoded.meta.name === UNTITLED_NAME ? "" : decoded.meta.name;
        // The edit title is the opened page's own name, never the row's
        // `<slug>.dxe` filename (undefined for "Untitled document").
        setEditTitle(decoded.meta.name === UNTITLED_NAME ? undefined : decoded.meta.name);
        setTitle(pageTitle);
        setInitialTitle(pageTitle);
        setContent(decoded.plaintext);
        setInitialContent(decoded.plaintext);
        // An encrypted page never leaves this editor's drafts standing.
        deleteEditorDrafts(slug);
        return { status: "ready" };
      } catch (error) {
        if (error instanceof AccountKeyError && error.code === "INVALID_STATE") {
          if (error.userChanged) {
            // The signed-in account changed while the page was opening: the
            // session wiped what it drew, so no plaintext is here or reached
            // the editor. The words speak of the changed account, not of a
            // lock (no Unlock could work for the new account's record).
            return blocked(
              Lock,
              "The signed-in account changed.",
              "The page was opening for the other account, so nothing of it is shown. Reload to continue as the signed-in account.",
            );
          }
          // The tab locked while the page was being opened.
          return { status: "locked-encrypted" };
        }
        return blocked(Lock, "This page could not be decrypted.", "Its key does not match the account key of this account.");
      }
    },
    [deleteEditorDrafts],
  );

  useEffect(() => {
    if (!mounted) return;
    if (initialContent !== null) return;

    if (editSlug) {
      if (authLoading) return;
      if (loadStartedFor.current === editSlug) return;
      loadStartedFor.current = editSlug;
      const path = `/api/shares/${encodeURIComponent(editSlug)}`;
      // The load is held to the account that started it: captured before any
      // wait, here and not inside the flow, so the .then that sets the gate
      // holds the same guard.
      const loadGuard = captureAccountKeyGuard();
      (async (): Promise<EditorGate | null> => {
        const metaRes = await authFetch(path);
        if (!metaRes.ok) {
          const detail = await apiErrorDetail(metaRes, LOAD_FAILED);
          if (!stillSameAccount(() => assertAccountKeyGuard(loadGuard))) return null;
          return blocked(TriangleAlert, "This document could not be opened.", detail);
        }
        const meta = (await metaRes.json()) as ShareMeta;
        const name = loadedDisplayName(meta);
        if (!stillSameAccount(() => assertAccountKeyGuard(loadGuard))) return null;
        setEditTitle(name);
        if (!meta.is_owner) {
          return blocked(Ban, "You can only edit your own shares.", "Sign in with the account that published this document to edit it.");
        }
        if (consumedOnRead(meta)) {
          return blocked(
            TriangleAlert,
            "This document cannot be edited.",
            `${name ? `"${name}" is` : "It is"} set to delete itself the first time its content is read, so opening it in the editor would destroy it.`,
          );
        }
        if (meta.encrypted) {
          // No provider is mounted (the page is framed without the app shell,
          // or the session changed between the page and the API call): there
          // is no account to ask and no key session to read, so the open is
          // not attempted. The locked state is the answer, with its sign-in
          // link.
          if (!accountKey) return { status: "locked-encrypted" };
          return loadEncryptedPage(path, meta, editSlug);
        }
        if (!stillSameAccount(() => assertAccountKeyGuard(loadGuard))) return null;
        setLoadedEncrypted(false);
        setEncryptOn(initialEncryptSwitch(false));
        const contentRes = await authFetch(`${path}/content`);
        if (!stillSameAccount(() => assertAccountKeyGuard(loadGuard))) return null;
        if (!contentRes.ok) {
          const detail = await apiErrorDetail(contentRes, LOAD_FAILED);
          if (!stillSameAccount(() => assertAccountKeyGuard(loadGuard))) return null;
          return blocked(TriangleAlert, "This document could not be opened.", detail);
        }
        const data = (await contentRes.json()) as { content?: string; password_protected?: boolean };
        if (!stillSameAccount(() => assertAccountKeyGuard(loadGuard))) return null;
        if (!data.content) {
          return blocked(
            data.password_protected ? Lock : TriangleAlert,
            "This document could not be opened.",
            data.password_protected ? "Its content is protected by a password and was not returned." : "The document has no content to edit.",
          );
        }
        if (!stillSameAccount(() => assertAccountKeyGuard(loadGuard))) return null;
        setLoadedIsPrivate(meta.is_private);
        setTitle(meta.title ?? "");
        setInitialTitle(meta.title ?? "");
        setContent(data.content);
        setInitialContent(data.content);
        return { status: "ready" };
      })()
        .catch(() => blocked(TriangleAlert, "This document could not be opened.", LOAD_FAILED))
        .then((gate) => {
          if (gate && stillSameAccount(() => assertAccountKeyGuard(loadGuard))) setGate(gate);
        });
      return;
    }

    if (hasDraft) {
      const draft = restoreDraft();
      if (draft && draft.length > 0) {
        // eslint-disable-next-line react-hooks/set-state-in-effect -- one-time initialization from the stored draft; must run post-hydration (gated on mounted/hasDraft), lazy init would SSR/hydration-mismatch
        setInitialContent(draft);
        setContent(draft);
      }
    } else {
      setInitialContent("");
    }
  }, [mounted, authLoading, initialContent, hasDraft, restoreDraft, editSlug, loadRun, loadEncryptedPage, accountKey]);

  // The encrypted gate stands while the tab is locked. Unlocked — through the
  // gate's own dialog — the load runs again in place (handled where the dialog
  // closes, so no state changes inside an effect).
  const handleUnlockDialogClose = useCallback(
    (next: boolean) => {
      setLockDialogOpen(next);
      if (!next && gate.status === "locked-encrypted" && getAccountKeyStatus() === "unlocked") {
        loadStartedFor.current = null;
        setInitialContent(null);
        setGate({ status: "loading" });
        setLoadRun((n) => n + 1);
      }
    },
    [gate.status],
  );

  /** A restored DXE1 page carries a fresh key: load it again in place. */
  const handleRestored = useCallback(() => {
    loadStartedFor.current = null;
    setInitialContent(null);
    setGate({ status: "loading" });
    setLoadRun((n) => n + 1);
  }, []);

  useEffect(() => {
    if (!isDirty) return;
    const handler = (e: BeforeUnloadEvent) => {
      e.preventDefault();
    };
    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
  }, [isDirty]);

  const editorViewRef = {
    get current() {
      return editorPaneRef.current?.editorView ?? null;
    },
  } as RefObject<EditorView | null>;

  // The site is light only: the editor always uses its light theme.
  const effectiveTheme = "light" as const;

  // Heading parsing + scroll sync
  const headings = useMemo(() => parseHeadings(content), [content]);
  const scrollSyncEnabled = tab !== "preview";

  useScrollSync({
    editorViewRef,
    previewContainerRef,
    headings,
    enabled: scrollSyncEnabled,
  });

  // Image drop/paste: with Encrypt on the image is never uploaded — it becomes a data URL in place.
  const handleImageFile = useCallback(
    async (file: File, view: EditorView) => {
      const id = nanoid(8);
      const { from } = view.state.selection.main;
      const placeholder = `![Uploading...](uploading-${id})`;
      const placeholderLen = placeholder.length;

      view.dispatch({ changes: { from, insert: placeholder } });
      const insertPos = from;

      const removePlaceholder = () => {
        const textAtPos = view.state.doc.sliceString(insertPos, insertPos + placeholderLen);
        if (textAtPos === placeholder) {
          view.dispatch({
            changes: { from: insertPos, to: insertPos + placeholderLen, insert: "" },
          });
        }
      };

      if (encryptOn) {
        if (!isEmbeddableImage(file.type)) {
          toast.error("Invalid image type. Allowed: PNG, JPG, GIF, WebP.");
          removePlaceholder();
          return;
        }
        if (file.size > MAX_EMBEDDED_IMAGE_BYTES) {
          toast.error("Image too large. Maximum size is 5 MB.");
          removePlaceholder();
          return;
        }
        try {
          const dataUrl = await readFileAsDataUrl(file);
          // Verify placeholder still exists at expected position
          const textAtPos = view.state.doc.sliceString(insertPos, insertPos + placeholderLen);
          if (textAtPos === placeholder) {
            view.dispatch({
              changes: {
                from: insertPos,
                to: insertPos + placeholderLen,
                insert: `![${file.name}](${dataUrl})`,
              },
            });
          }
        } catch {
          toast.error("Could not read the image.");
          removePlaceholder();
        }
        return;
      }

      try {
        const formData = new FormData();
        formData.append("file", file);
        const res = await authFetch("/api/images/upload", {
          method: "POST",
          body: formData,
        });
        if (!res.ok) {
          throw new Error(await apiErrorDetail(res, "Upload failed"));
        }
        const { url, filename } = await res.json();

        // Verify placeholder still exists at expected position
        const textAtPos = view.state.doc.sliceString(insertPos, insertPos + placeholderLen);
        if (textAtPos === placeholder) {
          view.dispatch({
            changes: {
              from: insertPos,
              to: insertPos + placeholderLen,
              insert: `![${filename}](${url})`,
            },
          });
        }
        toast.success("Image uploaded");
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "Upload failed");
        removePlaceholder();
      }
    },
    [encryptOn],
  );

  const words = content.trim() ? content.trim().split(/\s+/).length : 0;

  // Encryption on: no drafts at all, so the status line says exactly that.
  const statusLine = !draftsOk
    ? "Drafts are off while encryption is on."
    : (() => {
        const status = [
          isDirty ? "Unsaved changes" : null,
          autoSave.savedAt ? `draft saved ${timeFormat.format(autoSave.savedAt)}` : null,
        ].filter(Boolean);
        return status.length
          ? `${status.join(", ")}.`.replace(/^./, (c) => c.toUpperCase())
          : editSlug
            ? "No changes since it was opened."
            : "A draft saves in this browser as you type.";
      })();

  // The panes, toolbar, preview and publish bar step aside while ciphertext is
  // in play and the tab is not unlocked; the text stays in memory only.
  const lockedHidden = shouldHideWhileLocked(pageIsEncrypted) && keyStatus !== "unlocked";

  // The dialog reads the account-key context, and a signed-out visitor has no
  // provider above it: the locked state's sign-in link is their way in, and
  // the dialog never mounts.
  const unlockDialog = accountKey ? (
    <UnlockDialog
      open={lockDialogOpen}
      onOpenChange={handleUnlockDialogClose}
      onRecover={() => setLockDialogOpen(false)}
    />
  ) : null;

  if (!mounted || gate.status === "loading") {
    return <EditorSkeleton label={mounted ? "Loading document" : "Loading editor"} />;
  }

  if (gate.status === "blocked") {
    return <EditorBlocked icon={gate.icon} title={gate.title} message={gate.message} />;
  }

  if (gate.status === "locked-encrypted") {
    return (
      <>
        <EditorBlocked
          icon={Lock}
          title="This page is encrypted."
          message={accountKey ? "Unlock your account key to edit it." : "Sign in to edit it."}
          action={
            accountKey ? (
              <Button type="button" size="sm" onClick={() => setLockDialogOpen(true)}>
                Unlock
              </Button>
            ) : (
              <a
                href={`/auth/login?next=${encodeURIComponent(editSlug ? `/editor?slug=${editSlug}` : "/editor")}`}
                className="inline-flex h-8 items-center rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground hover:bg-primary/88"
              >
                Sign in
              </a>
            )
          }
        />
        {unlockDialog}
      </>
    );
  }

  if (lockedHidden) {
    // The pane is for an encrypted page only, and its action follows the
    // status: locked shows Unlock; any other status shows the words and no
    // button — there is no record this Unlock could open.
    const keyUnreadable = keyStatus !== "locked";
    return (
      <>
        <EditorBlocked
          icon={Lock}
          title="Locked."
          message={keyUnreadable ? "The account key of this account could not be read." : "Unlock to continue editing."}
          action={
            keyUnreadable ? undefined : (
              <Button type="button" size="sm" onClick={() => setLockDialogOpen(true)}>
                Unlock
              </Button>
            )
          }
        />
        {!keyUnreadable && unlockDialog}
      </>
    );
  }

  const tabs: { id: TabMode; label: string }[] = [
    { id: "write", label: "Write" },
    { id: "preview", label: "Preview" },
    ...(editSlug ? [{ id: "history" as const, label: "History" }] : []),
  ];

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="mb-4 flex shrink-0 items-start justify-between gap-4">
        <div className="min-w-0 flex-1">
          <h1 className="text-2xl font-semibold tracking-[-0.01em] text-card-foreground max-sm:text-[22px]">
            <input
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") e.currentTarget.blur();
              }}
              placeholder={editTitle ?? "Untitled document"}
              aria-label="Document title"
              spellCheck={false}
              className="-mx-1.5 w-[calc(100%+12px)] truncate rounded-md bg-transparent px-1.5 outline-none transition-colors duration-150 placeholder:text-muted-foreground hover:bg-raised focus-visible:bg-sheet focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring"
            />
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">{statusLine}</p>
        </div>
        {editSlug && (
          <Button
            variant="outline"
            size="sm"
            aria-pressed={showVersionHistory}
            onClick={() => setShowVersionHistory(!showVersionHistory)}
            className="shrink-0 max-md:hidden"
          >
            <History className="size-3.5" strokeWidth={1.5} aria-hidden />
            Version history
          </Button>
        )}
      </div>

      <div role="group" aria-label="Show" className="mb-3 inline-flex w-max shrink-0 rounded-lg border border-border bg-raised p-0.5 md:hidden">
        {tabs.map((t) => (
          <button
            key={t.id}
            type="button"
            aria-pressed={tab === t.id}
            onClick={() => setTab(t.id)}
            className={`h-9 rounded-md px-3 text-sm transition-colors duration-150 ${
              tab === t.id ? "bg-sheet font-medium text-foreground ring-1 ring-border" : "text-muted-foreground"
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      <div
        className={`grid min-h-0 flex-1 gap-4 ${
          showVersionHistory && editSlug
            ? "md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_300px]"
            : "md:grid-cols-2"
        }`}
      >
        <Pane
          title="Markdown"
          meta={<span className="max-lg:hidden">Line {cursor.line}, column {cursor.column}</span>}
          actions={<EditorToolbar editorRef={editorViewRef} />}
          className={tab !== "write" ? "max-md:hidden" : undefined}
        >
          <EditorPane
            key={userEpoch}
            ref={editorPaneRef}
            content={content}
            onChange={setContent}
            theme={effectiveTheme}
            onImageFile={handleImageFile}
            onCursorChange={handleCursorChange}
          />
        </Pane>

        <Pane
          title="Preview"
          meta={`${words.toLocaleString("en")} ${words === 1 ? "word" : "words"}, ${content.length.toLocaleString("en")} characters${words ? `, ${Math.ceil(words / 200)} min read` : ""}`}
          className={tab !== "preview" ? "max-md:hidden" : undefined}
        >
          <EditorPreview ref={previewContainerRef} content={content} headings={headings} />
        </Pane>

        {editSlug && (showVersionHistory || tab === "history") && (
          <Pane
            title="Version history"
            className={`${showVersionHistory ? "" : "md:hidden"} ${tab !== "history" ? "max-md:hidden" : ""}`}
            bodyClassName="overflow-y-auto p-4"
            actions={
              <button
                type="button"
                onClick={() => setShowVersionHistory(false)}
                aria-label="Close version history"
                className="grid size-7 place-items-center rounded-md text-muted-foreground hover:bg-active hover:text-foreground max-md:hidden"
              >
                <X className="size-4" strokeWidth={1.5} />
              </button>
            }
          >
            <VersionHistory key={userEpoch} slug={editSlug} encrypted={loadedEncrypted} onRestored={handleRestored} />
          </Pane>
        )}
      </div>

      <EditorPublishBar
        key={`bar-${userEpoch}`}
        content={content}
        title={title}
        initialTitle={initialTitle}
        mode={editSlug ? "edit" : "create"}
        editSlug={editSlug || undefined}
        initialIsPrivate={loadedIsPrivate}
        loadedEncrypted={loadedEncrypted}
        encryptOn={encryptOn}
        onEncryptChange={handleEncryptChange}
        onContentReplace={setContent}
        onPublished={(_slug, _url, saved) => {
          setPublishedContent(saved);
          // The page is what this save made it: encrypted when the switch was
          // on at that moment, plain after a turn-off.
          setPageIsEncrypted(encryptOn);
        }}
        onClearDraft={() => {
          if (encryptOn) {
            deleteEditorDrafts(editSlug);
            return;
          }
          clearDraft();
          autoSave.clearDraft();
        }}
      />
    </div>
  );
}
