/**
 * How a decrypted item renders on the share page (PR 5), decided by its `meta`
 * and its plaintext size. Pure decisions only: the client components under
 * `app/(content)/s/[slug]/` read them, and the tests run them under node.
 *
 * `meta.name` is text whoever sealed the item chose (design N7/N8): it renders
 * as text only — React escapes it — and a sanitised copy becomes the download
 * file name. It never reaches an attribute, a URL or raw HTML.
 */
import type { ItemMeta } from "./crypto/item.ts";
import { isHtmlMime, isMarkdownMime } from "./mime.ts";

export type ItemRenderMode = "markdown" | "text" | "source" | "download" | "too-large-text";

/** The most plaintext a text item shows inline: 1 MiB; anything larger falls back to Download. */
export const MAX_INLINE_TEXT_BYTES = 1048576;

/** Shown while the item is still sealed, and in place of an empty `meta.name`. */
export const FALLBACK_NAME = "Encrypted page";

export function renderMode(meta: ItemMeta, plaintextBytes: number): ItemRenderMode {
  if (meta.kind === "binary") return "download";
  if (plaintextBytes > MAX_INLINE_TEXT_BYTES) return "too-large-text";
  if (isMarkdownMime(meta.mime)) return "markdown";
  if (isHtmlMime(meta.mime)) return "source";
  return "text";
}

// Control characters (C0 and C1), every format character — the bidi controls,
// the zero-width marks, the byte order mark, the Arabic letter mark and the
// tag characters — and the variation selectors: never shown, so a name cannot
// hide text direction tricks or invisible separators behind them (design N8).
const CONTROL_AND_BIDI = /[\p{Cc}\p{Cf}\u{FE00}-\u{FE0F}]/gu;

export function displayName(meta: Pick<ItemMeta, "name">, slug: string): string {
  // slug is part of the signature but unused: an empty name falls back to the
  // constant below, never to the slug.
  void slug;
  const cleaned = meta.name.replace(CONTROL_AND_BIDI, "").replace(/\s+/gu, " ").trim();
  return cleaned || FALLBACK_NAME;
}

const EXTENSION_BY_MIME: Record<string, string> = {
  "text/markdown": ".md",
  "text/html": ".html",
  "text/plain": ".txt",
};

const MAX_NAME_CODE_POINTS = 200;

/**
 * A safe download file name built from the item's name: separators and NUL gone,
 * every `..` gone, trailing dots and spaces gone, cut at 200 code points (never
 * inside a surrogate pair). An empty result falls back to the slug. A text item
 * whose name carries no extension gains one by its mime, so the file opens as
 * what it is.
 */
export function downloadFileName(meta: ItemMeta, slug: string): string {
  let name = displayName(meta, slug).replace(/[/\\\u0000]/gu, "");
  while (name.includes("..")) name = name.replaceAll("..", "");
  name = name.replace(/[. ]+$/u, "");
  const points = Array.from(name);
  if (points.length > MAX_NAME_CODE_POINTS) name = points.slice(0, MAX_NAME_CODE_POINTS).join("");
  if (!name) return slug;
  if (meta.kind === "text") {
    // A text item's download always ends with its mime's extension, ignoring
    // case: `invoice.pdf` as HTML must not travel as HTML bytes under a PDF
    // name. A binary item keeps its name exactly as sanitised.
    const extension = EXTENSION_BY_MIME[meta.mime] ?? "";
    if (extension && !name.toLowerCase().endsWith(extension.toLowerCase())) name += extension;
  }
  return name;
}
