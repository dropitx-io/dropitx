import { notFound } from "next/navigation";
import type { HtmlArtifactShareSummary } from "@/components/html-artifact-panel";
import { HtmlArtifactShell } from "@/components/html-artifact-shell";
import { Skeleton } from "@/components/ui/skeleton";
import { formatFileSize, getShortFileTypeLabel } from "@/lib/file-utils";
import { getShareContent, type ShareMeta } from "@/lib/share-data";
import type { ShareFilePayload } from "@/types/share-content";

interface HtmlArtifactLoaderProps {
  share: ShareMeta;
  displayName: string;
  viewCount: number;
  expiresIn: string | null;
  shareUrl: string;
  gated: boolean;
  needsReveal: boolean;
  isAuthenticated: boolean;
}

export function HtmlArtifactSkeleton() {
  return (
    <div
      role="status"
      aria-label="Loading the shared page"
      className="flex min-h-dvh w-screen items-center justify-center bg-background p-6"
    >
      <div className="grid w-full max-w-md gap-3">
        <Skeleton className="h-5 w-1/2 rounded-sm" />
        <Skeleton className="h-4 w-full rounded-sm" />
        <Skeleton className="h-4 w-4/5 rounded-sm" />
      </div>
    </div>
  );
}

/** Loads HTML artifact content on the server only when the share is neither password-gated nor self-deleting. */
export async function HtmlArtifactLoader({
  share,
  displayName,
  viewCount,
  expiresIn,
  shareUrl,
  gated,
  needsReveal,
  isAuthenticated,
}: HtmlArtifactLoaderProps) {
  let initialContent: ShareFilePayload | null = null;
  if (!gated && !needsReveal) {
    const body = await getShareContent(share.slug);
    if (!body) notFound();
    initialContent = { content: body.content, encoding: body.encoding };
  }

  const uploadedAt = new Date(share.created_at).toLocaleDateString("en-US", {
    year: "numeric",
    month: "short",
    day: "numeric",
  });

  const summary: HtmlArtifactShareSummary = {
    id: share.id,
    slug: share.slug,
    filename: share.filename ?? null,
    mimeType: share.mime_type ?? null,
    fileSizeLabel: share.file_size ? formatFileSize(share.file_size) : null,
    typeLabel: getShortFileTypeLabel(share.filename, share.mime_type),
    uploadedAt,
    expiresIn,
    viewCount,
    hasPassword: share.has_password,
    isPrivate: share.is_private,
    burnAfterReading: share.burn_after_reading,
    oneTimeDownload: share.one_time_download,
  };

  return (
    <HtmlArtifactShell
      share={summary}
      initialContent={initialContent}
      displayName={displayName}
      shareUrl={shareUrl}
      gated={gated}
      needsReveal={needsReveal}
      isAuthenticated={isAuthenticated}
    />
  );
}
