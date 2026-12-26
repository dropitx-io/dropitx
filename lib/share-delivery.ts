import { baseMime } from "./mime.ts";

/**
 * How a share's file reaches the visitor. The web server holds a whole `/content`
 * answer in memory to render it, so only a small file is read there.
 */
export type ShareDelivery =
  /** Read by the server and rendered with the page. */
  | "server"
  /** A player or viewer pointed at the API's `/raw`. */
  | "media"
  /** Large text: the browser reads `/content` itself and renders it. */
  | "text"
  /** Any other large file: a download. */
  | "download";

export type StreamedDelivery = Exclude<ShareDelivery, "server">;

export const SERVER_READ_LIMIT = 5 * 1024 * 1024;

/** The types the API's `/raw` serves inline. */
const MEDIA_TYPES = new Set([
  "video/mp4", "video/webm", "video/ogg", "video/quicktime",
  "audio/mpeg", "audio/mp4", "audio/wav", "audio/x-wav", "audio/ogg", "audio/webm", "audio/aac", "audio/flac",
  "image/png", "image/jpeg", "image/gif", "image/webp", "image/avif",
  "application/pdf",
]);

export function getShareDelivery(file: { mimeType?: string | null; fileSize?: number | null }): ShareDelivery {
  const mime = baseMime(file.mimeType);
  if (MEDIA_TYPES.has(mime)) return "media";
  // A row with no recorded size (an early upload) can be of any size.
  if (file.fileSize != null && file.fileSize <= SERVER_READ_LIMIT) return "server";
  return mime.startsWith("text/") ? "text" : "download";
}

export interface GroupFileAccess {
  mime_type?: string | null;
  file_size?: number | null;
  has_password: boolean;
  burn_after_reading: boolean;
  one_time_download: boolean;
}

/**
 * The delivery of a file in a group, or null when the tab reads it the usual way:
 * a small file, one that deletes itself on its first read (revealed by a click),
 * or a protected one opened with the password the visitor typed (`/unlock`).
 */
export function getGroupFileDelivery(file: GroupFileAccess, hasUnlockPassword: boolean): StreamedDelivery | null {
  if (file.burn_after_reading || file.one_time_download) return null;
  if (file.has_password && hasUnlockPassword) return null;
  const delivery = getShareDelivery({ mimeType: file.mime_type, fileSize: file.file_size });
  return delivery === "server" ? null : delivery;
}
