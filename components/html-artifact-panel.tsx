"use client";

import { useEffect } from "react";
import Link from "next/link";
import { Check, Copy, Download, MessageSquare, Minus, X } from "lucide-react";
import { squareButton } from "@/app/(content)/_ui/public-styles";
import { BookmarkToggle } from "@/components/bookmark-toggle";
import { CommentsSection } from "@/components/comments-section";
import { EmbedSnippet } from "@/components/embed-snippet";
import { QrCodeButton } from "@/components/qr-code-button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { cn } from "@/lib/utils";

export interface HtmlArtifactShareSummary {
  id: string;
  slug: string;
  filename: string | null;
  mimeType: string | null;
  fileSizeLabel: string | null;
  typeLabel: string;
  uploadedAt: string;
  expiresIn: string | null;
  viewCount: number;
  hasPassword: boolean;
  isPrivate: boolean;
  burnAfterReading: boolean;
  oneTimeDownload: boolean;
}

export type CopyStatus = "idle" | "copied" | "failed";

interface HtmlArtifactPanelProps {
  id: string;
  share: HtmlArtifactShareSummary;
  displayName: string;
  copyStatus: CopyStatus;
  isAuthenticated: boolean;
  password?: string;
  containerRef: React.RefObject<HTMLDivElement | null>;
  onCopyLink: () => void;
  onDownload: () => void;
  onMinimize: () => void;
  onClose: () => void;
}

const DIALOG_SELECTOR = '[data-slot="dialog-content"], [data-slot="dialog-overlay"]';
const PANEL_SURFACE =
  "absolute bottom-full right-0 mb-2 max-h-[calc(100dvh-5.5rem)] w-[320px] max-w-[calc(100vw-2rem)] overflow-y-auto rounded-lg border border-border bg-sheet/95 p-4 text-foreground backdrop-blur-md shadow-[0_14px_32px_rgba(0,0,0,0.16),0_0_0_1px_rgba(255,255,255,0.3)]";
const ICON_BTN =
  "inline-flex size-7 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-surface-warm hover:text-foreground";
const FOOTER_LINK =
  "text-foreground underline decoration-[var(--meta)] underline-offset-4 hover:decoration-current";

const hasOpenDialog = () => document.querySelector('[data-slot="dialog-content"]') !== null;

export function HtmlArtifactPanel({
  id,
  share,
  displayName,
  copyStatus,
  isAuthenticated,
  password,
  containerRef,
  onCopyLink,
  onDownload,
  onMinimize,
  onClose,
}: HtmlArtifactPanelProps) {
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !hasOpenDialog()) onClose();
    };
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Node && containerRef.current?.contains(target)) return;
      if (target instanceof Element && target.closest(DIALOG_SELECTOR)) return;
      onClose();
    };
    // Clicks inside the sandboxed iframe do not bubble to this document, so close on window blur.
    const handleWindowBlur = () => {
      if (!hasOpenDialog()) onClose();
    };

    window.addEventListener("keydown", handleKeyDown);
    document.addEventListener("pointerdown", handlePointerDown);
    window.addEventListener("blur", handleWindowBlur);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      document.removeEventListener("pointerdown", handlePointerDown);
      window.removeEventListener("blur", handleWindowBlur);
    };
  }, [containerRef, onClose]);

  const isPublic = !share.isPrivate && !share.hasPassword;
  const badges = [
    share.hasPassword && "Password",
    share.burnAfterReading && "Burns after reading",
    share.oneTimeDownload && "One-time",
    share.isPrivate && "Private",
  ].filter((label): label is string => Boolean(label));

  const typeAndSize = share.fileSizeLabel ? `${share.typeLabel}, ${share.fileSizeLabel}` : share.typeLabel;
  const expiryText = share.expiresIn
    ? share.expiresIn === "Expired" ? "Expired" : `in ${share.expiresIn}`
    : "Never";

  return (
    <section id={id} aria-label="Share details" data-testid="artifact-pill-panel" className={PANEL_SURFACE}>
      <div className="flex items-start justify-between gap-2">
        <h2 className="min-w-0 flex-1 truncate font-sans text-sm font-medium text-foreground" title={displayName}>
          {displayName}
        </h2>
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={onMinimize}
            aria-label="Minimize DropItX controls"
            title="Minimize controls"
            data-testid="artifact-minimize"
            className={ICON_BTN}
          >
            <Minus className="size-4" aria-hidden="true" />
          </button>
          <button type="button" onClick={onClose} aria-label="Close share details" title="Close" className={ICON_BTN}>
            <X className="size-4" aria-hidden="true" />
          </button>
        </div>
      </div>

      {badges.length > 0 && (
        <div className="mt-2 flex flex-wrap gap-1.5">
          {badges.map((label) => (
            <span key={label} className="badge text-xs">{label}</span>
          ))}
        </div>
      )}

      <dl className="kv mt-3">
        <div><dt>File</dt><dd>{typeAndSize}</dd></div>
        <div><dt>Views</dt><dd className="tabular-nums">{share.viewCount.toLocaleString("en-US")}</dd></div>
        <div><dt>Shared</dt><dd>{share.uploadedAt}</dd></div>
        <div><dt>Expires</dt><dd>{expiryText}</dd></div>
      </dl>

      <div className="mt-3 grid grid-cols-2 gap-2">
        <button type="button" onClick={onDownload} className={squareButton("quiet", "small")}>
          <Download className="size-4" aria-hidden="true" />
          <span>Download</span>
        </button>
        <button type="button" onClick={onCopyLink} className={squareButton("quiet", "small")}>
          {copyStatus === "copied" ? <Check className="size-4" aria-hidden="true" /> : <Copy className="size-4" aria-hidden="true" />}
          <span>{copyStatus === "copied" ? "Copied" : copyStatus === "failed" ? "Copy failed" : "Copy link"}</span>
        </button>
        <QrCodeButton slug={share.slug} />
        <BookmarkToggle shareId={share.id} slug={share.slug} />
        <Dialog>
          <DialogTrigger asChild>
            <button type="button" className={cn(squareButton("quiet", "small"), "col-span-2")} data-testid="artifact-comments-trigger">
              <MessageSquare className="size-4" aria-hidden="true" />
              <span>Comments</span>
            </button>
          </DialogTrigger>
          <DialogContent className="max-h-[85dvh] max-w-2xl overflow-y-auto">
            <DialogHeader className="flex flex-row items-center justify-between gap-4 text-left">
              <DialogTitle className="truncate">{displayName}</DialogTitle>
              <DialogClose asChild>
                <button type="button" aria-label="Close comments" className={cn(ICON_BTN, "size-8 shrink-0")}>
                  <X className="size-4" aria-hidden="true" />
                </button>
              </DialogClose>
            </DialogHeader>
            <DialogDescription className="sr-only">Comments for {displayName}</DialogDescription>
            <CommentsSection slug={share.slug} isAuthenticated={isAuthenticated} password={password} />
          </DialogContent>
        </Dialog>
      </div>

      {isPublic && <div className="mt-3"><EmbedSnippet slug={share.slug} /></div>}

      <div className="mt-3 flex items-center justify-between gap-3 border-t border-border pt-3 text-sm">
        <Link href="/" className={FOOTER_LINK}>DropItX home</Link>
        <Link href="/search" className={FOOTER_LINK}>Search shares</Link>
      </div>
      <p className="mt-2 text-xs text-muted-foreground">Uploaded HTML runs in a sandbox.</p>
    </section>
  );
}
