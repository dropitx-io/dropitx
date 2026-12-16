"use client";

import { useEffect, useMemo, useRef } from "react";
import { Download } from "lucide-react";
import { MarkdownViewerWrapper } from "@/components/markdown-viewer-wrapper";
import { formatFileSize, getShortFileTypeLabel } from "@/lib/file-utils";
import { downloadFileName, renderMode } from "@/lib/item-display";
import type { ItemMeta } from "@/lib/crypto/item";

export interface OpenedEncryptedShare {
  meta: ItemMeta;
  /** The decrypted bytes. Owned by the parent, which wipes them on unmount and pagehide. */
  plaintext: Uint8Array;
}

interface EncryptedShareContentProps {
  opened: OpenedEncryptedShare;
  slug: string;
  /** The view count as the metadata gave it; the content read below is that visit. */
  viewCount: number;
  createdAt: string;
  expiresAt: string | null;
}

function formatUploaded(dateStr: string): string {
  return new Date(dateStr).toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric" });
}

function formatExpiresIn(expiresAt: string | null): string | null {
  if (!expiresAt) return null;
  const diffMs = new Date(expiresAt).getTime() - Date.now();
  if (diffMs <= 0) return "Expired";
  const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24));
  const diffHours = Math.floor(diffMs / (1000 * 60 * 60));
  if (diffDays > 0) return `${diffDays} day${diffDays !== 1 ? "s" : ""}`;
  return `${diffHours} hour${diffHours !== 1 ? "s" : ""}`;
}

/**
 * A decrypted encrypted item, rendered by its `meta` (A4). The HTML mode shows
 * the markup as escaped text, never rendered and never in a frame; the text of
 * a text mode is a JS string and cannot be wiped — only the bytes can, and the
 * parent owns that.
 */
export function EncryptedShareContent({ opened, slug, viewCount, createdAt, expiresAt }: EncryptedShareContentProps) {
  const { meta, plaintext } = opened;
  const mode = renderMode(meta, plaintext.length);
  const name = downloadFileName(meta, slug);
  const urlRef = useRef<string | null>(null);

  // The decoded text exists for the page's lifetime; a string cannot be wiped,
  // so this is the one copy that stays (spec section 10 promises no more).
  const text = useMemo(
    () => (mode === "markdown" || mode === "text" || mode === "source" ? new TextDecoder().decode(plaintext) : ""),
    [mode, plaintext],
  );

  // One object URL at a time, built from the decrypted bytes in memory (never
  // the API's /download route, which would return the container and count a
  // download); revoked when replaced and on unmount.
  useEffect(
    () => () => {
      if (urlRef.current !== null) URL.revokeObjectURL(urlRef.current);
    },
    [],
  );

  function download() {
    if (urlRef.current !== null) URL.revokeObjectURL(urlRef.current);
    const blob = new Blob([plaintext.slice()], { type: meta.mime });
    urlRef.current = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = urlRef.current;
    anchor.download = name;
    anchor.click();
  }

  const downloadButton = (
    <button type="button" onClick={download} className="btn btn-dark" data-testid="encrypted-download">
      <Download className="size-4" strokeWidth={1.5} aria-hidden />
      Download
    </button>
  );

  const expiresIn = formatExpiresIn(expiresAt);
  const badges = [
    meta.kind === "binary"
      ? getShortFileTypeLabel(null, meta.mime)
      : `${getShortFileTypeLabel(null, meta.mime)}, ${formatFileSize(plaintext.length)}`,
    `${viewCount.toLocaleString("en-US")} ${viewCount === 1 ? "view" : "views"}`,
    `Shared ${formatUploaded(createdAt)}`,
    ...(expiresIn ? [expiresIn === "Expired" ? "Expired" : `Expires in ${expiresIn}`] : []),
  ];

  return (
    <div className="grid max-w-[680px] gap-4" data-testid="encrypted-share-content">
      <div className="reader-meta rise" style={{ "--i": 1 } as React.CSSProperties}>
        {badges.map((b) => (
          <span key={b} className="badge">
            {b}
          </span>
        ))}
      </div>
      {mode === "markdown" && <MarkdownViewerWrapper content={text} />}
      {mode === "text" && (
        <pre className="max-w-full overflow-x-auto whitespace-pre-wrap rounded-md bg-raised p-4 text-sm">{text}</pre>
      )}
      {mode === "source" && (
        <div className="grid gap-4">
          {/* Escaped text, never rendered: React escapes everything below. */}
          <pre className="max-w-full overflow-x-auto whitespace-pre-wrap rounded-md bg-raised p-4 text-sm">{text}</pre>
          {downloadButton}
        </div>
      )}
      {mode === "download" && (
        <div className="card card-pad grid max-w-[34em] justify-items-start gap-3">
          <p className="body-sm fg-2">This item is a file ({meta.mime}). Download it to open it.</p>
          {downloadButton}
        </div>
      )}
      {mode === "too-large-text" && (
        <div className="card card-pad grid max-w-[34em] justify-items-start gap-3">
          <p>This page is too large to show here. It holds {formatFileSize(plaintext.length)} of text.</p>
          {downloadButton}
        </div>
      )}
    </div>
  );
}
