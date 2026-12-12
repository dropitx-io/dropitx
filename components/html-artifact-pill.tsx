"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import Link from "next/link";
import { Check, ChevronDown, Download, Link2, MoreHorizontal } from "lucide-react";
import { BrandMark } from "@/components/brand-mark";
import {
  HtmlArtifactPanel,
  type CopyStatus,
  type HtmlArtifactShareSummary,
} from "@/components/html-artifact-panel";
import { safeHtmlDownloadName } from "@/lib/html-csp";
import { cn } from "@/lib/utils";

type PillState = "collapsed" | "expanded" | "minimized";

interface HtmlArtifactPillProps {
  share: HtmlArtifactShareSummary;
  displayName: string;
  shareUrl: string;
  htmlContent: string;
  isAuthenticated: boolean;
  password?: string;
}

const PILL_ANCHOR_CLASS =
  "fixed z-40 bottom-[max(1rem,env(safe-area-inset-bottom))] right-[max(1rem,env(safe-area-inset-right))] font-sans";

const PILL_SURFACE_CLASS =
  "bg-sheet/95 text-foreground backdrop-blur-md border border-border shadow-[0_8px_24px_rgba(0,0,0,0.14),0_0_0_1px_rgba(255,255,255,0.3)]";

const ICON_BTN_CLASS =
  "inline-flex size-8 items-center justify-center rounded-full text-foreground transition-colors hover:bg-surface-warm";

export function HtmlArtifactPill({
  share,
  displayName,
  shareUrl,
  htmlContent,
  isAuthenticated,
  password,
}: HtmlArtifactPillProps) {
  const [pillState, setPillState] = useState<PillState>("collapsed");
  const [copyStatus, setCopyStatus] = useState<CopyStatus>("idle");
  const copyTimerRef = useRef<number | undefined>(undefined);
  const containerRef = useRef<HTMLDivElement>(null);
  const panelId = useId();

  useEffect(() => () => window.clearTimeout(copyTimerRef.current), []);

  const handleCopyLink = useCallback(async () => {
    try {
      if (!navigator.clipboard?.writeText) {
        throw new Error("Clipboard unavailable");
      }
      await navigator.clipboard.writeText(shareUrl);
      setCopyStatus("copied");
    } catch {
      setCopyStatus("failed");
    }
    window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => setCopyStatus("idle"), 2400);
  }, [shareUrl]);

  const handleDownload = useCallback(() => {
    const blob = new Blob([htmlContent], { type: "text/html;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = safeHtmlDownloadName(share.filename, share.slug);
    link.rel = "noopener";
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  }, [htmlContent, share.filename, share.slug]);

  const handleClose = useCallback(() => setPillState("collapsed"), []);
  const handleMinimize = useCallback(() => setPillState("minimized"), []);

  if (pillState === "minimized") {
    return (
      <div className={PILL_ANCHOR_CLASS}>
        <button
          type="button"
          onClick={() => setPillState("collapsed")}
          aria-label="Show DropItX controls"
          title="Show DropItX controls"
          data-testid="artifact-pill-restore"
          className={cn(
            PILL_SURFACE_CLASS,
            "inline-flex size-9 items-center justify-center rounded-full transition-transform active:scale-95",
          )}
        >
          <BrandMark />
        </button>
      </div>
    );
  }

  const isExpanded = pillState === "expanded";

  return (
    <div ref={containerRef} className={PILL_ANCHOR_CLASS}>
      {isExpanded && (
        <HtmlArtifactPanel
          id={panelId}
          share={share}
          displayName={displayName}
          copyStatus={copyStatus}
          isAuthenticated={isAuthenticated}
          password={password}
          containerRef={containerRef}
          onCopyLink={handleCopyLink}
          onDownload={handleDownload}
          onMinimize={handleMinimize}
          onClose={handleClose}
        />
      )}

      <div
        aria-live="polite"
        className={cn(
          "mb-1.5 text-right text-xs",
          copyStatus === "failed"
            ? "rounded-full bg-pill-negative px-2.5 py-1 text-pill-negative-foreground shadow-sm"
            : "sr-only",
        )}
      >
        {copyStatus === "copied" ? "Link copied" : copyStatus === "failed" ? "Copy failed" : ""}
      </div>

      <div
        data-testid="artifact-pill"
        className={cn(PILL_SURFACE_CLASS, "inline-flex items-center gap-1 rounded-full p-1 pl-1.5")}
      >
        <Link
          href="/"
          aria-label="DropItX home"
          className="inline-flex items-center gap-1.5 rounded-full px-1.5 py-1 text-sm font-medium text-foreground no-underline transition-colors hover:bg-surface-warm"
        >
          <BrandMark />
          <span className="hidden sm:inline">DropItX</span>
        </Link>

        <span aria-hidden="true" className="h-4 w-px bg-border" />

        <button
          type="button"
          onClick={handleCopyLink}
          aria-label="Copy link"
          title={copyStatus === "copied" ? "Copied" : copyStatus === "failed" ? "Copy failed" : "Copy link"}
          data-testid="artifact-copy-link"
          className={ICON_BTN_CLASS}
        >
          {copyStatus === "copied" ? (
            <Check className="size-4 text-success" aria-hidden="true" />
          ) : (
            <Link2 className="size-4" aria-hidden="true" />
          )}
        </button>

        <button
          type="button"
          onClick={handleDownload}
          aria-label="Download HTML"
          title="Download HTML"
          data-testid="artifact-download"
          className={ICON_BTN_CLASS}
        >
          <Download className="size-4" aria-hidden="true" />
        </button>

        <button
          type="button"
          onClick={() => setPillState(isExpanded ? "collapsed" : "expanded")}
          aria-expanded={isExpanded}
          aria-controls={panelId}
          aria-label={isExpanded ? "Hide share details" : "Show share details"}
          title={isExpanded ? "Hide details" : "Share details"}
          data-testid="artifact-pill-toggle"
          className={ICON_BTN_CLASS}
        >
          {isExpanded ? (
            <ChevronDown className="size-4" aria-hidden="true" />
          ) : (
            <MoreHorizontal className="size-4" aria-hidden="true" />
          )}
        </button>
      </div>
    </div>
  );
}
