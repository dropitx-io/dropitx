import { baseMime, isHtmlMime } from "./mime.ts";

export type ShareViewerMode = "html-artifact" | "document";

export interface ShareViewerModeInput {
  filename?: string | null;
  mimeType?: string | null;
  groupFileCount: number;
}

export function isHtmlFilename(filename: string | null | undefined): boolean {
  const trimmed = (filename ?? "").trim().toLowerCase();
  return trimmed.endsWith(".html") || trimmed.endsWith(".htm");
}

export function isHtmlArtifactShare(input: ShareViewerModeInput): boolean {
  if (input.groupFileCount > 1) return false;
  if (isHtmlMime(input.mimeType)) return true;
  const mime = baseMime(input.mimeType);
  return (!mime || mime === "application/octet-stream") && isHtmlFilename(input.filename);
}

export function getShareViewerMode(input: ShareViewerModeInput): ShareViewerMode {
  return isHtmlArtifactShare(input) ? "html-artifact" : "document";
}
