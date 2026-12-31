"use client";

import { useCallback, useRef, useState } from "react";
import { Check, Copy, ExternalLink, Loader2, SlidersHorizontal } from "lucide-react";
import { toast } from "sonner";
import { trackEvent, AnalyticsEvent } from "@/lib/analytics";
import { useAuth } from "@/components/auth-provider";
import { useOptionalAccountKey } from "@/components/account-key-provider";
import { apiDetailWords, apiErrorDetail, authFetch } from "@/lib/api-client";
import {
  AccountKeyError,
  assertAccountKeyGuard,
  captureAccountKeyGuard,
  refresh,
  sealItem,
  isAccountPassphrase,
  type AccountKeyGuard,
  type SealedItem,
} from "@/lib/account-key-session";
import { CryptoError, utf8Encode, wipe } from "@/lib/crypto";
import type { components } from "@/lib/api-types";
import { SITE_URL } from "@/lib/site-url";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Switch } from "@/components/app-shell/switch";
import { EXPIRATION_OPTIONS, ExpirationSelect } from "@/components/expiration-select";
import { BurnAfterReadingToggle } from "@/components/burn-after-reading-toggle";
import { SetupDialog } from "@/components/account-key/setup-dialog";
import { UnlockDialog } from "@/components/account-key/unlock-dialog";
import { accountKeyErrorWords } from "@/components/account-key/shared";
import {
  buildEncryptedPublishForm,
  buildItemMeta,
  encryptLink,
  encryptedApiErrorWords,
  findUploadedImages,
  inlineImages,
  sendEncryptedSave,
  stillSameAccount,
  updateTitleToSend,
  type ImageRead,
} from "@/lib/editor-encrypt";
import { CopyLinkButton } from "@/components/links/copy-link-button";

interface EditorPublishBarProps {
  content: string;
  /** The title field; sent when set. */
  title: string;
  /** The share's title as loaded, so an update sends the title only when the user changed it. */
  initialTitle?: string;
  mode: "create" | "edit";
  editSlug?: string;
  /** Privacy of the share being edited, so an update never changes it unless the user does. */
  initialIsPrivate?: boolean;
  /** The loaded page is a DXE1 row: turning the switch off asks first. */
  loadedEncrypted?: boolean;
  /** The switch's value lives in the shell (it drives drafts, image drops and the locked panes). */
  encryptOn: boolean;
  /** A confirmed switch change; the shell applies it and deletes this editor's drafts when it turns on. */
  onEncryptChange?: (next: boolean) => void;
  /** The content an encrypted save actually sealed (uploaded images inlined); the editor shows it. */
  onContentReplace?: (next: string) => void;
  /** Called after a successful publish or update, with the exact content that was saved. */
  onPublished?: (slug: string, url: string, publishedContent: string) => void;
  onClearDraft?: () => void;
}

type PublishBody = components["schemas"]["PublishRequest"];
type UpdateBody = components["schemas"]["UpdatePublishRequest"];

type KeyDialog = "unlock" | "setup";
type EncryptConfirm = "on" | "off" | null;

interface PublishedRow {
  slug: string;
  /** The plain share URL, never a fragment. */
  url: string;
  /** The link with its `#key=` fragment, for an encrypted row only. */
  link?: string;
  encrypted: boolean;
  summary?: string;
}

const host = SITE_URL.replace(/^https?:\/\//, "");
const Sep = () => <span aria-hidden className="h-7 w-px shrink-0 bg-rule max-md:hidden" />;

const TOO_LARGE_WORDS = "This page is too large to encrypt (50 MiB at most).";
const PASSPHRASE_PASSWORD_WORDS = "Use a different password. A page password must not be your account passphrase.";
const IMAGES_WORDS =
  "uploaded images. An encrypted page keeps its images inside itself, and this browser could not read them. Remove them, or drop them again while Encrypt is on.";

/** One read of an error body, the encrypted error words around it. */
async function encryptedResponseError(res: Response, fallback: string, storagePrefix: string): Promise<Error> {
  const body = (await res.json().catch(() => null)) as { detail?: unknown } | null;
  const detail = body?.detail;
  return new Error(encryptedApiErrorWords(res.status, detail, storagePrefix, apiDetailWords(detail, fallback)));
}

/** The words for any failure of an encrypted save, exactly by its cause. */
function encryptedFailureWords(err: unknown, cryptoFallback: string): string {
  if (err instanceof AccountKeyError) return accountKeyErrorWords(err);
  if (err instanceof CryptoError) {
    return err.code === "TOO_LARGE" ? TOO_LARGE_WORDS : cryptoFallback;
  }
  return err instanceof Error && err.message ? err.message : "Publishing failed";
}

export function EditorPublishBar({
  content,
  title,
  initialTitle = "",
  mode,
  editSlug,
  initialIsPrivate = false,
  loadedEncrypted = false,
  encryptOn,
  onEncryptChange,
  onContentReplace,
  onPublished,
  onClearDraft,
}: EditorPublishBarProps) {
  const { user, loading: authLoading } = useAuth();
  const accountKey = useOptionalAccountKey();
  const keyStatus = accountKey?.status ?? null;
  const [publishing, setPublishing] = useState(false);
  const [published, setPublished] = useState<PublishedRow | null>(null);
  const [isPrivate, setIsPrivate] = useState(initialIsPrivate);
  const [maxDownloads, setMaxDownloads] = useState("");
  // An existing share keeps its expiry unless the user picks a new one, so editing starts with no choice made.
  const [expiresIn, setExpiresIn] = useState(mode === "edit" ? "" : "30d");
  const [burnAfterReading, setBurnAfterReading] = useState(false);
  const [passwordOn, setPasswordOn] = useState(false);
  const [password, setPassword] = useState("");
  const passwordRef = useRef<HTMLInputElement>(null);
  const [keyDialog, setKeyDialog] = useState<KeyDialog | null>(null);
  const [encryptConfirm, setEncryptConfirm] = useState<EncryptConfirm>(null);
  const [copiedKey, setCopiedKey] = useState(false);

  const create = mode === "create";

  /** Inlines every uploaded image; null means nothing may be sent: the words are on screen, or the account that started the save is gone. */
  const inlineUploadedImages = useCallback(async (source: string, saveGuard: AccountKeyGuard): Promise<string | null> => {
    const urls = findUploadedImages(source);
    if (urls.length === 0) return source;
    const read = async (url: string): Promise<ImageRead> => {
      // A CORS read, no credentials: the uploads are public objects.
      const res = await fetch(url, { mode: "cors" });
      if (!res.ok) throw new Error(`The image at ${url} could not be read (${res.status}).`);
      const mime = res.headers.get("content-type")?.split(";")[0]?.trim() || null;
      return { mime, bytes: new Uint8Array(await res.arrayBuffer()) };
    };
    const { content: inlined, failed } = await inlineImages(source, urls, read);
    if (failed.length > 0) {
      // The reads waited on the network, and the sentence carries this page's
      // image count: it is shown only while the account that started the save
      // is still the one here.
      if (!stillSameAccount(() => assertAccountKeyGuard(saveGuard))) return null;
      toast.error(`This page has ${urls.length} ${IMAGES_WORDS}`);
      return null;
    }
    return inlined;
  }, []);

  const handlePublish = useCallback(async () => {
    if (!content.trim()) {
      toast.error("Content cannot be empty.");
      return;
    }
    if (passwordOn && !password.trim()) {
      toast.error("Set a password, or turn Password off.");
      passwordRef.current?.focus();
      return;
    }

    setPublishing(true);
    // The save is held to the account that started it: captured before the
    // flow's first await, asserted right before the request and again after
    // the answer (inside sendEncryptedSave). It is captured outside the try,
    // so the catch can hold its failure words to the same account.
    const saveGuard = captureAccountKeyGuard();
    try {
      // The page password may not be the account passphrase: refused before
      // anything runs, on the encrypted publish and on the plain one alike.
      if (passwordOn && (await isAccountPassphrase(password))) {
        // The check waited: the refusal is shown only to the account that started the save.
        if (!stillSameAccount(() => assertAccountKeyGuard(saveGuard))) return;
        toast.error(PASSPHRASE_PASSWORD_WORDS);
        return;
      }
      let savedContent = content;
      if (encryptOn) {
        const inlined = await inlineUploadedImages(content, saveGuard);
        if (inlined === null) return;
        savedContent = inlined;
        // The inlining waited on the network: the text goes back into the
        // editor only while the account that started the save is still here.
        if (!stillSameAccount(() => assertAccountKeyGuard(saveGuard))) return;
        onContentReplace?.(savedContent);
      }

      if (encryptOn) {
        const meta = buildItemMeta(title);
        let sealed: SealedItem | null = null;
        try {
          sealed = await sealItem(utf8Encode(savedContent), meta);
          const form = buildEncryptedPublishForm({
            container: sealed.container,
            dekWrappedOwner: sealed.dekWrapped,
            isPrivate,
            expiresIn,
            burnAfterReading,
            oneTimeDownload: false,
            maxDownloads: maxDownloads ? parseInt(maxDownloads, 10) : undefined,
            password: passwordOn ? password : undefined,
          });
          const sent = await sendEncryptedSave({
            assertMoved: () => assertAccountKeyGuard(saveGuard),
            send: () => authFetch("/api/encrypted", { method: "POST", body: form }),
            wipe: () => {
              if (sealed) {
                wipe(sealed.dataKey);
                sealed = null;
              }
            },
          });
          // A hit (before the request or after the answer) ends the flow with
          // nothing shown and nothing adopted; the drawn key was wiped.
          if (!sent.sent) return;
          const res = sent.response;
          if (!res.ok) throw await encryptedResponseError(res, "Publishing failed", "Nothing was published. ");
          const data = (await res.json()) as { slug: string; url: string };
          // The answer's own read sits inside the guard: from here to the last
          // adoption there is no await, so the result enters the page only as
          // the account that started the save.
          if (!stillSameAccount(() => assertAccountKeyGuard(saveGuard))) return;
          const link = encryptLink(data.url, sealed.dataKey);
          wipe(sealed.dataKey);
          sealed = null;
          const expiry = EXPIRATION_OPTIONS.find((o) => o.value === expiresIn)?.label;
          const summary = [
            passwordOn ? "Password on" : "No password",
            expiry ? `expires in ${expiry}` : null,
            burnAfterReading ? "burns after first read" : null,
          ]
            .filter(Boolean)
            .join(", ");
          setPublished({ slug: data.slug, url: data.url, link, encrypted: true, summary });
          toast.success("Published");
          trackEvent(AnalyticsEvent.CONTENT_PUBLISHED, { is_private: isPrivate, encrypted: true, burn: burnAfterReading });
          onPublished?.(data.slug, data.url, savedContent);
          onClearDraft?.();
        } finally {
          // A failure before the link was built leaves no key bytes behind.
          if (sealed) wipe(sealed.dataKey);
        }
        return;
      }

      const body: PublishBody = {
        content: savedContent,
        is_private: isPrivate,
        expires_in: expiresIn,
        burn_after_reading: burnAfterReading,
        one_time_download: false,
        encrypted: false,
      };
      if (title.trim()) body.title = title.trim();
      if (passwordOn) body.password = password;
      if (maxDownloads) body.max_downloads = parseInt(maxDownloads, 10);

      const sent = await sendEncryptedSave({
        assertMoved: () => assertAccountKeyGuard(saveGuard),
        send: () => authFetch("/api/publish", { method: "POST", body: JSON.stringify(body) }),
        wipe: () => {},
      });
      if (!sent.sent) return;
      const res = sent.response;
      if (!res.ok) throw new Error(await apiErrorDetail(res, "Publishing failed"));
      const data = (await res.json()) as { slug: string; url: string };

      const expiry = EXPIRATION_OPTIONS.find((o) => o.value === expiresIn)?.label;
      const summary = [
        passwordOn ? "Password on" : "No password",
        expiry ? `expires in ${expiry}` : null,
        burnAfterReading ? "burns after first read" : null,
      ]
        .filter(Boolean)
        .join(", ");
      if (!stillSameAccount(() => assertAccountKeyGuard(saveGuard))) return;
      setPublished({ slug: data.slug, url: data.url, encrypted: false, summary });
      toast.success("Published");
      trackEvent(AnalyticsEvent.CONTENT_PUBLISHED, { is_private: isPrivate, encrypted: false, burn: burnAfterReading });
      onPublished?.(data.slug, data.url, savedContent);
      onClearDraft?.();
    } catch (err) {
      // The flow waited before it failed, and a server's detail can carry the page's own words:
      // the failure is announced only to the account that started the save.
      if (!stillSameAccount(() => assertAccountKeyGuard(saveGuard))) return;
      toast.error(encryptOn ? encryptedFailureWords(err, "Encrypting failed. Nothing was published.") : err instanceof Error ? err.message : "Publishing failed");
    } finally {
      setPublishing(false);
    }
  }, [content, title, isPrivate, expiresIn, maxDownloads, burnAfterReading, passwordOn, password, encryptOn, inlineUploadedImages, onContentReplace, onPublished, onClearDraft]);

  const handleUpdate = useCallback(async () => {
    if (!editSlug || !content.trim()) return;

    setPublishing(true);
    // The save is held to the account that started it, as in handlePublish:
    // captured before the flow's first await, and outside the try so the
    // catch can hold its failure words to the same account.
    const saveGuard = captureAccountKeyGuard();
    try {
      if (encryptOn) {
        const inlined = await inlineUploadedImages(content, saveGuard);
        if (inlined === null) return;
        const savedContent = inlined;
        // The inlining waited on the network: the text goes back into the
        // editor only while the account that started the save is still here.
        if (!stillSameAccount(() => assertAccountKeyGuard(saveGuard))) return;
        onContentReplace?.(savedContent);
        const meta = buildItemMeta(title);
        let sealed: SealedItem | null = null;
        try {
          sealed = await sealItem(utf8Encode(savedContent), meta);
          const form = buildEncryptedPublishForm({
            container: sealed.container,
            dekWrappedOwner: sealed.dekWrapped,
            isPrivate,
            expiresIn: expiresIn || undefined,
            maxDownloads: maxDownloads ? parseInt(maxDownloads, 10) : undefined,
          });
          const sent = await sendEncryptedSave({
            assertMoved: () => assertAccountKeyGuard(saveGuard),
            send: () =>
              authFetch(`/api/encrypted/${encodeURIComponent(editSlug)}`, {
                method: "PUT",
                body: form,
              }),
            wipe: () => {
              if (sealed) {
                wipe(sealed.dataKey);
                sealed = null;
              }
            },
          });
          // A hit (before the request or after the answer) ends the flow with
          // nothing shown and nothing adopted; the drawn key was wiped.
          if (!sent.sent) return;
          const res = sent.response;
          if (!res.ok) throw await encryptedResponseError(res, "Update failed", "Nothing was changed. ");
          const data = (await res.json()) as { slug: string; url: string };
          const link = encryptLink(data.url, sealed.dataKey);
          wipe(sealed.dataKey);
          sealed = null;
          if (!stillSameAccount(() => assertAccountKeyGuard(saveGuard))) return;
          setPublished({ slug: data.slug, url: data.url, link, encrypted: true });
          toast.success("Updated. This page has a new key: share the new link.");
          setExpiresIn("");
          onPublished?.(editSlug, data.url, savedContent);
          onClearDraft?.();
        } finally {
          if (sealed) wipe(sealed.dataKey);
        }
        return;
      }

      // A plain update; for a page that was encrypted this is the turn-off.
      const turningOff = loadedEncrypted;
      const body: UpdateBody = { content, is_private: isPrivate, encrypted: false };
      const titleToSend = updateTitleToSend(title, initialTitle, turningOff);
      if (titleToSend) body.title = titleToSend;
      if (expiresIn) body.expires_in = expiresIn;
      if (maxDownloads) body.max_downloads = parseInt(maxDownloads, 10);

      const sent = await sendEncryptedSave({
        assertMoved: () => assertAccountKeyGuard(saveGuard),
        send: () =>
          authFetch(`/api/publish/${encodeURIComponent(editSlug)}`, {
            method: "PUT",
            body: JSON.stringify(body),
          }),
        wipe: () => {},
      });
      if (!sent.sent) return;
      const res = sent.response;
      if (!res.ok) throw new Error(await apiErrorDetail(res, "Update failed"));

      const data = await res.json();
      if (!stillSameAccount(() => assertAccountKeyGuard(saveGuard))) return;
      toast.success(turningOff ? "Encryption is off. This page is stored as plain text from now on." : "Updated");
      // The expiry was applied; a later update keeps it unless the user picks another.
      setExpiresIn("");
      onPublished?.(editSlug, data.url, content);
    } catch (err) {
      // The flow waited before it failed: the failure is announced only to the
      // account that started the save.
      if (!stillSameAccount(() => assertAccountKeyGuard(saveGuard))) return;
      toast.error(encryptOn ? encryptedFailureWords(err, "Encrypting failed. Nothing was changed.") : err instanceof Error ? err.message : "Update failed");
    } finally {
      setPublishing(false);
    }
  }, [editSlug, content, title, initialTitle, isPrivate, maxDownloads, expiresIn, loadedEncrypted, encryptOn, inlineUploadedImages, onContentReplace, onPublished, onClearDraft]);

  /** The switch asks before it turns a plain page encrypted or an encrypted page plain. */
  const handleEncryptIntent = useCallback(
    (next: boolean) => {
      if (next === encryptOn) return;
      if (next && mode === "edit" && !loadedEncrypted) {
        setEncryptConfirm("on");
        return;
      }
      if (!next && loadedEncrypted) {
        setEncryptConfirm("off");
        return;
      }
      onEncryptChange?.(next);
    },
    [encryptOn, mode, loadedEncrypted, onEncryptChange],
  );

  const copyEncryptedLink = useCallback(async () => {
    if (!published?.link) return;
    // The link is this account's result row, and the write waits on the
    // browser: the words that follow are shown only to the account that asked.
    const copyGuard = captureAccountKeyGuard();
    try {
      await navigator.clipboard.writeText(published.link);
      if (!stillSameAccount(() => assertAccountKeyGuard(copyGuard))) return;
      toast.success("Link copied with its key. Anyone who has it can read it.");
      setCopiedKey(true);
      setTimeout(() => setCopiedKey(false), 1400);
    } catch {
      if (!stillSameAccount(() => assertAccountKeyGuard(copyGuard))) return;
      toast.error("Failed to copy link");
    }
  }, [published]);

  // With Encrypt on the save waits for the keys: disabled with the reason on its title.
  const encryptBlocked = encryptOn && keyStatus !== "unlocked";
  const encryptBlockedTitle =
    keyStatus === "locked"
      ? "Unlock your account key to publish encrypted."
      : keyStatus === "none"
        ? "Set up your account key to publish encrypted."
        : "Checking your account key.";

  const keyState = (() => {
    if (!encryptOn) return null;
    if (keyStatus === "unlocked") {
      return <span className="text-xs font-medium text-success">Unlocked</span>;
    }
    if (keyStatus === "locked") {
      return (
        <>
          <span className="text-xs text-muted-foreground">Locked</span>
          <Button type="button" size="sm" variant="outline" onClick={() => setKeyDialog("unlock")}>
            Unlock
          </Button>
        </>
      );
    }
    if (keyStatus === "none") {
      return (
        <>
          <span className="text-xs text-muted-foreground">Not set up</span>
          <Button type="button" size="sm" variant="outline" onClick={() => setKeyDialog("setup")}>
            Set up
          </Button>
        </>
      );
    }
    return (
      <>
        <span className="text-xs text-muted-foreground">Checking</span>
        <EncryptKeyRetry />
      </>
    );
  })();

  return (
    <div className="-mx-6 mt-4 flex shrink-0 flex-wrap items-center gap-x-5 gap-y-3 border-t border-border px-6 py-3 max-md:-mx-4 max-md:mt-3 max-md:px-4">
      <div className="flex min-w-0 flex-wrap items-center gap-x-5 gap-y-3">
        {user && accountKey && (
          <>
            <div className="flex flex-wrap items-center gap-2.5">
              <Switch
                id="opt-encrypt"
                checked={encryptOn}
                onChange={handleEncryptIntent}
                disabled={publishing || !!published}
                aria-label="Encrypt"
              />
              <label htmlFor="opt-encrypt" className="cursor-pointer text-sm font-medium">
                Encrypt
              </label>
              {keyState && <span className="flex items-center gap-2">{keyState}</span>}
            </div>
            <Sep />
          </>
        )}
        {create && (
          <>
            <div className="flex flex-wrap items-center gap-2.5">
              <Switch id="opt-password" checked={passwordOn} onChange={setPasswordOn} disabled={publishing || !!published} />
              <label htmlFor="opt-password" className="cursor-pointer text-sm font-medium">
                Password
              </label>
              {passwordOn && (
                <input
                  ref={passwordRef}
                  type="password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="Set a password"
                  autoComplete="new-password"
                  aria-label="Password for this page"
                  disabled={publishing || !!published}
                  className="h-8 w-[168px] rounded-md border border-input bg-sheet px-3 text-sm outline-none placeholder:text-muted-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring max-md:h-11 max-md:w-full"
                />
              )}
            </div>
            <Sep />
          </>
        )}
        <div className="flex items-center gap-2.5">
          <label htmlFor="opt-expiry" className="text-sm font-medium">
            Expires
          </label>
          <ExpirationSelect
            id="opt-expiry"
            value={expiresIn}
            onChange={setExpiresIn}
            disabled={publishing || !!published}
            placeholder="Keep current"
          />
        </div>
        {create && (
          <>
            <Sep />
            {/* A new document only; the update API cannot change it. */}
            <BurnAfterReadingToggle enabled={burnAfterReading} onChange={setBurnAfterReading} disabled={publishing || !!published} />
          </>
        )}
        <Sep />
        <Popover>
          <PopoverTrigger
            disabled={publishing || !!published}
            className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-md px-2 text-sm text-muted-foreground transition-colors duration-150 hover:bg-active hover:text-foreground disabled:opacity-50 max-md:h-11"
          >
            <SlidersHorizontal className="size-4" strokeWidth={1.5} aria-hidden />
            More
            {(isPrivate || maxDownloads) && <span className="text-xs text-card-foreground">(set)</span>}
          </PopoverTrigger>
          <PopoverContent side="top" align="start" className="w-64 gap-3 p-3 shadow-none ring-1 ring-border">
            <div className="flex items-center justify-between gap-3">
              <label htmlFor="opt-private" className="text-sm font-medium">
                Private
              </label>
              <Switch id="opt-private" checked={isPrivate} onChange={setIsPrivate} />
            </div>
            <div className="grid gap-1.5">
              <label htmlFor="opt-max-downloads" className="text-sm font-medium">
                Max downloads
              </label>
              <input
                id="opt-max-downloads"
                type="number"
                min="1"
                placeholder="Unlimited"
                value={maxDownloads}
                onChange={(e) => setMaxDownloads(e.target.value)}
                className="h-8 w-full rounded-md border border-input bg-sheet px-3 text-sm tabular-nums outline-none placeholder:text-muted-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring"
              />
            </div>
          </PopoverContent>
        </Popover>
      </div>

      <div className="ml-auto flex min-w-0 items-center gap-4 max-md:ml-0 max-md:w-full max-md:justify-between">
        {published ? (
          <div role="status" className="flex min-w-0 flex-wrap items-center gap-3">
            <span className="inline-flex items-center gap-1.5 whitespace-nowrap text-sm font-medium text-success">
              <Check className="size-4" strokeWidth={1.5} aria-hidden />
              Published
            </span>
            <span className="flex h-8 min-w-0 items-center gap-1 rounded-md border border-border pl-2.5 pr-1">
              <span className="truncate font-mono text-xs">{host}/s/{published.slug}</span>
              {published.encrypted && (
                <span className="shrink-0 rounded-sm bg-raised px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
                  with key
                </span>
              )}
              {published.encrypted ? (
                <button
                  type="button"
                  aria-label="Copy link with key"
                  title="Copy link with key"
                  onClick={copyEncryptedLink}
                  className="grid size-6 shrink-0 place-items-center rounded-sm text-muted-foreground transition-colors duration-150 hover:bg-active hover:text-foreground max-sm:size-8"
                >
                  {copiedKey ? <Check className="size-3.5" strokeWidth={1.5} /> : <Copy className="size-3.5" strokeWidth={1.5} />}
                </button>
              ) : (
                <CopyLinkButton slug={published.slug} />
              )}
            </span>
            <a
              href={published.encrypted && published.link ? published.link : published.url}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex h-8 items-center gap-1.5 rounded-md border border-input px-3 text-sm font-medium hover:bg-active"
            >
              <ExternalLink className="size-3.5" strokeWidth={1.5} aria-hidden />
              Open
            </a>
            {published.summary && <span className="text-xs text-muted-foreground">{published.summary}.</span>}
          </div>
        ) : (
          <>
            <p className="min-w-0 text-right text-sm max-md:text-left">
              <span className="block text-xs text-muted-foreground">{create ? "Publishes to" : "Updates"}</span>
              {create ? (
                <span className="whitespace-nowrap">A new short link on {host}</span>
              ) : (
                <span className="whitespace-nowrap font-mono text-xs">
                  {host}/s/{editSlug}
                </span>
              )}
            </p>
            {authLoading ? (
              <Button size="sm" disabled className="max-md:h-11">
                {create ? "Publish" : "Update"}
              </Button>
            ) : !user ? (
              <a
                href={`/auth/login?next=${encodeURIComponent(editSlug ? `/editor?slug=${editSlug}` : "/editor")}`}
                className="inline-flex h-8 items-center rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground hover:bg-primary/88 max-md:h-11"
              >
                Sign in to publish
              </a>
            ) : (
              <Button
                size="sm"
                className="max-md:h-11"
                disabled={publishing || !content.trim() || encryptBlocked}
                title={encryptBlocked ? encryptBlockedTitle : undefined}
                onClick={create ? handlePublish : handleUpdate}
              >
                {publishing ? (create ? "Publishing" : "Updating") : create ? "Publish" : "Update"}
              </Button>
            )}
          </>
        )}
      </div>

      {/* The two dialogs read the account-key context, which no provider
          mounts for a signed-out visitor: without the guard they throw at
          render and the whole page ends on the error boundary. */}
      {accountKey && (
        <>
          <SetupDialog open={keyDialog === "setup"} onOpenChange={(next) => setKeyDialog(next ? "setup" : null)} />
          <UnlockDialog
            open={keyDialog === "unlock"}
            onOpenChange={(next) => setKeyDialog(next ? "unlock" : null)}
            onRecover={() => setKeyDialog(null)}
          />
        </>
      )}

      <Dialog
        open={encryptConfirm !== null}
        onOpenChange={(next) => {
          if (!next) setEncryptConfirm(null);
        }}
      >
        <DialogContent className="w-[min(480px,calc(100vw-32px))] rounded-xl border-border bg-sheet text-card-foreground shadow-none">
          <DialogTitle className="text-lg font-semibold">
            {encryptConfirm === "on" ? "Turn on encryption for this page?" : "Turn off encryption for this page?"}
          </DialogTitle>
          <DialogDescription className="text-sm text-muted-foreground">
            {encryptConfirm === "on"
              ? "When you next update, earlier versions and previews on the server are deleted, and the current link stops working: readers need the new link, which carries its key. Our daily backups can hold an unencrypted copy, usually for about 7 days."
              : "From now on the server stores this page as plain text. Earlier encrypted versions stay encrypted."}
          </DialogDescription>
          <div className="flex items-center justify-end gap-2">
            <Button type="button" variant="outline" size="sm" onClick={() => setEncryptConfirm(null)}>
              Cancel
            </Button>
            <Button
              type="button"
              size="sm"
              onClick={() => {
                const target = encryptConfirm === "on";
                setEncryptConfirm(null);
                onEncryptChange?.(target);
              }}
            >
              {encryptConfirm === "on" ? "Turn on encryption" : "Turn off encryption"}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}

/** The Retry of the Checking state, as the profile section renders it. */
function EncryptKeyRetry() {
  const [retrying, setRetrying] = useState(false);
  async function retry() {
    setRetrying(true);
    try {
      await refresh();
    } catch {
      // the status stays "unknown"; the row stays as it is
    } finally {
      setRetrying(false);
    }
  }
  return (
    <Button type="button" size="sm" variant="outline" onClick={retry} disabled={retrying}>
      {retrying && <Loader2 className="size-4 animate-spin" />}
      Retry
    </Button>
  );
}
