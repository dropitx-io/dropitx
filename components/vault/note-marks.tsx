"use client";

import { CloudOff, CloudUpload, FileWarning, Files, History, OctagonX, RefreshCw, Trash2, TriangleAlert } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { markBanners, markName, noteMark } from "@/lib/vault/ui-marks";
import type { MarkInput, NoteMark } from "@/lib/vault/ui-marks";

const ICONS: Record<NoteMark, LucideIcon> = {
  "cannot-open": OctagonX,
  "conflict-copy": Files,
  "unreadable": OctagonX,
  "another-note": OctagonX,
  "refused-version": TriangleAlert,
  "refused-aside": OctagonX,
  "aside-refused-gone": TriangleAlert,
  "trash-full": Trash2,
  "edited-after-delete": TriangleAlert,
  "back-after-delete": History,
  "not-deleted-changed": History,
  "edit-is-conflict-copy": Files,
  "earlier-text-in-trash": History,
  "needs-fix": FileWarning,
  "vault-full": CloudOff,
  "storage-limit": CloudOff,
  "not-synced": CloudOff,
  "conflict-copy-not-pushed": CloudOff,
  "server-refused": CloudOff,
  "too-large": CloudOff,
  "only-here": CloudOff,
  "push-stopped": RefreshCw,
  "waiting": CloudUpload,
};

function toneOf(mark: NoteMark): string {
  if (mark === "cannot-open") return "text-destructive";
  if (mark === "waiting") return "text-muted-foreground";
  return "text-warning";
}

/** The icon of the note's first mark, with the mark name as hidden text and as a tooltip. Nothing when the note has no mark. */
export function MarkIcon({ input, className }: { input: MarkInput; className?: string }) {
  const mark = noteMark(input);
  if (mark === null) return null;
  const Icon = ICONS[mark];
  return (
    <span className={cn("inline-flex shrink-0 items-center", toneOf(mark), className)} title={markName(mark)}>
      <Icon className="size-3.5" strokeWidth={1.5} aria-hidden />
      <span className="sr-only">{markName(mark)}</span>
    </span>
  );
}

/** The texts of the note's marks, in a warning box above the note. */
export function MarkBanner({ input }: { input: MarkInput }) {
  const banners = markBanners(input);
  if (banners.length === 0) return null;
  return (
    <div role="status" className="flex items-start gap-2.5 rounded-lg bg-pill-warning px-3.5 py-2.5 text-sm text-pill-warning-foreground">
      <TriangleAlert className="mt-0.5 size-4 shrink-0" strokeWidth={1.5} aria-hidden />
      <div className="min-w-0 flex-1 space-y-1">
        {banners.map((words) => (
          <p key={words}>{words}</p>
        ))}
      </div>
    </div>
  );
}
