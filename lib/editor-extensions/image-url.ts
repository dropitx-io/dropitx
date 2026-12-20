/**
 * An image address is rendered only when it is http, https, or relative to the page (it then has
 * the page's protocol). Everything else is refused: data:, javascript:, vbscript:, blob:, file:,
 * and an address that does not parse.
 */
export function isRenderableImageUrl(url: string, pageUrl: string): boolean {
  if (!url) return false;
  try {
    const { protocol } = new URL(url, pageUrl);
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}
