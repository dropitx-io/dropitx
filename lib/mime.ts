/**
 * Media-type comparisons for render decisions.
 *
 * Stored types may carry parameters ("text/markdown; charset=utf-8" from the v1 API),
 * so compare the bare type, case-insensitively, never the raw string.
 */
export function baseMime(mimeType: string | null | undefined): string {
  return (mimeType ?? "").split(";")[0].trim().toLowerCase();
}

export function isMarkdownMime(mimeType: string | null | undefined): boolean {
  return baseMime(mimeType) === "text/markdown";
}

export function isHtmlMime(mimeType: string | null | undefined): boolean {
  return baseMime(mimeType) === "text/html";
}
