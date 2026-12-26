"use client";

import { CommentsSection } from "@/components/comments-section";
import { RevealShareContent } from "@/components/reveal-share-content";
import { ShareFileContent } from "@/components/share-file-content";
import { SharePageClient } from "@/components/share-page-client";
import { ShareAnalyticsTracker } from "@/components/share-analytics-tracker";
import { ShareViewedTracker } from "@/components/share-viewed-tracker";
import { StreamedShareContent } from "@/components/streamed-share-content";
import type { StreamedDelivery } from "@/lib/share-delivery";
import type { GroupShare } from "@/types/share";
import type { ShareFilePayload } from "@/types/share-content";
import { isMarkdownMime } from "@/lib/mime";

interface ShareContentAreaProps {
  slug: string;
  /** The share's content, or null when it is streamed, or revealed with a click (self-deleting share). */
  content: ShareFilePayload | null;
  /** Set for a file the server did not read: the browser gets it from the API itself. */
  streamed?: { delivery: StreamedDelivery; viaAccount: boolean };
  filename?: string | null;
  mimeType?: string | null;
  groupFiles: GroupShare[];
  isAuthenticated: boolean;
  /** Password the visitor unlocked the share with, held in memory only; opens protected group siblings. */
  password?: string;
}

/**
 * Everything below a share's metadata header: the content (with file tabs for a
 * group), the comments, and the view trackers. The share page renders it for a
 * readable share and the password gate renders it after a successful unlock, so
 * a protected share is counted as viewed only once it is opened.
 */
export function ShareContentArea({
  slug,
  content,
  streamed,
  filename,
  mimeType,
  groupFiles,
  isAuthenticated,
  password,
}: ShareContentAreaProps) {
  const isMarkdown = isMarkdownMime(mimeType);

  return (
    <>
      <ShareViewedTracker />
      <ShareAnalyticsTracker slug={slug} />
      {(content !== null || streamed) && groupFiles.length > 1 ? (
        <SharePageClient
          groupFiles={groupFiles}
          initialSlug={slug}
          initialContent={content ?? undefined}
          isAuthenticated={isAuthenticated}
          password={password}
        />
      ) : (
        <>
          <div className={isMarkdown && content?.encoding !== "base64" ? "max-w-[720px]" : undefined}>
            {streamed ? (
              <StreamedShareContent key={slug} slug={slug} filename={filename} mimeType={mimeType} {...streamed} />
            ) : content === null ? (
              <RevealShareContent slug={slug} filename={filename} mimeType={mimeType} />
            ) : (
              <ShareFileContent content={content} filename={filename} mimeType={mimeType} />
            )}
          </div>
          <CommentsSection slug={slug} isAuthenticated={isAuthenticated} password={password} />
        </>
      )}
    </>
  );
}
