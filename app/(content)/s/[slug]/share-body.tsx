import { notFound } from "next/navigation";
import { PasswordGate } from "@/components/password-gate";
import { ShareContentArea } from "@/components/share-content-area";
import { Skeleton } from "@/components/ui/skeleton";
import { getShareContent, type ShareMeta } from "@/lib/share-data";
import { getShareDelivery, type StreamedDelivery } from "@/lib/share-delivery";
import type { ShareFilePayload } from "@/types/share-content";

interface ShareBodyProps {
  slug: string;
  filename?: string | null;
  mimeType?: string | null;
  fileSize?: number | null;
  /** Private or password-protected: the browser needs the sign-in to read the file. */
  viaAccount: boolean;
  groupFiles: ShareMeta["group_files"];
  /** Password-protected for a non-owner: the gate fetches content itself after an unlock. */
  gated: boolean;
  /** Burn-after-reading / one-time shares are revealed by an explicit click, never read here. */
  needsReveal: boolean;
  isAuthenticated: boolean;
}

export function ShareBodySkeleton() {
  return (
    <div role="status" aria-label="Loading the shared page" className="grid max-w-[680px] gap-4">
      <Skeleton className="h-6 w-3/4 rounded-sm" />
      <Skeleton className="h-6 w-full rounded-sm" />
      <Skeleton className="h-6 w-5/6 rounded-sm" />
      <Skeleton className="h-[40vh] w-full rounded-sm" />
    </div>
  );
}

/** The share's content area. Reads the content (counting a view) only when the share may be shown outright and is small. */
export async function ShareBody({
  slug,
  filename,
  mimeType,
  fileSize,
  viaAccount,
  groupFiles,
  gated,
  needsReveal,
  isAuthenticated,
}: ShareBodyProps) {
  if (gated) {
    return (
      <PasswordGate
        key={slug}
        slug={slug}
        filename={filename}
        mimeType={mimeType}
        groupFiles={groupFiles}
        isAuthenticated={isAuthenticated}
        selfDeleting={needsReveal}
      />
    );
  }

  let content: ShareFilePayload | null = null;
  let streamed: { delivery: StreamedDelivery; viaAccount: boolean } | undefined;
  if (!needsReveal) {
    const delivery = getShareDelivery({ mimeType, fileSize });
    if (delivery === "server") {
      const body = await getShareContent(slug);
      if (!body) notFound();
      content = body;
    } else {
      streamed = { delivery, viaAccount };
    }
  }

  return (
    <ShareContentArea
      slug={slug}
      filename={filename}
      mimeType={mimeType}
      content={content}
      streamed={streamed}
      groupFiles={groupFiles}
      isAuthenticated={isAuthenticated}
    />
  );
}
