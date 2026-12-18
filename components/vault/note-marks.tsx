"use client";

import { CloudOff, CloudUpload, FileWarning, Files, History, OctagonX, TriangleAlert } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { MARK_NAME, markBanner, noteMark } from "@/lib/vault/ui-marks";
import type { MarkInput, NoteMark } from "@/lib/vault/ui-marks";

const ICONS: Record<NoteMark, LucideIcon> = {
  "conflict-copy": Files,
  "edited-after-delete": TriangleAlert,
  "back-after-delete": History,
  "needs-fix": FileWarning,
  "cannot-open": OctagonX,
  "waiting": CloudUpload,
  "only-here": CloudOff,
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
    <span className={cn("inline-flex shrink-0 items-center", toneOf(mark), className)} title={MARK_NAME[mark]}>
      <Icon className="size-3.5" strokeWidth={1.5} aria-hidden />
      <span className="sr-only">{MARK_NAME[mark]}</span>
    </span>
  );
}

/** The banner of the note's first mark, in a warning box above the note. No action on a banner in this step. */
export function MarkBanner({ input }: { input: MarkInput }) {
  const words = markBanner(input);
  if (words === null) return null;
  return (
    <div role="status" className="flex items-start gap-2.5 rounded-lg bg-pill-warning px-3.5 py-2.5 text-sm text-pill-warning-foreground">
      <TriangleAlert className="mt-0.5 size-4 shrink-0" strokeWidth={1.5} aria-hidden />
      <p className="min-w-0 flex-1">{words}</p>
    </div>
  );
}
