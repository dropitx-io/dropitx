"use client";

import { BinaryShareContent } from "@/components/binary-share-content";
import { HtmlViewer } from "@/components/html-viewer";
import { MarkdownViewerWrapper } from "@/components/markdown-viewer-wrapper";
import type { ShareFilePayload } from "@/types/share-content";
import { isMarkdownMime } from "@/lib/mime";

interface ShareFileContentProps {
  content: ShareFilePayload;
  filename?: string | null;
  mimeType?: string | null;
}

export function ShareFileContent({ content, filename, mimeType }: ShareFileContentProps) {
  if (content.encoding === "base64") {
    return <BinaryShareContent content={content.content} filename={filename} mimeType={mimeType} />;
  }

  if (isMarkdownMime(mimeType)) {
    return <MarkdownViewerWrapper content={content.content} />;
  }

  return <HtmlViewer htmlContent={content.content} />;
}
