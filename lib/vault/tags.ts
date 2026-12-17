/**
 * Tags.
 * Spec: docs/vault-item-format.md section 6 — the valid tag form, the same
 * tag (NFC + full case folding), the front matter list (cap 100, duplicates
 * removed keeping the first) and body tags (cap 1,000).
 */

import { foldCase } from "./fold.ts";
import { parseMarkdownTree, textNodes } from "./markdown.ts";
import { isNfc, isTagChar, isWhitespaceChar } from "./unicode.ts";
import type { FrontMatterValue } from "./frontmatter.ts";

export type TagValidity = { valid: true } | { valid: false; code: string };

const MAX_TAG_CODE_POINTS = 100;

/** A valid tag: 1 to 100 code points, NFC, the tag charset only, one non-digit, no empty part. */
export function isValidTag(tag: string): TagValidity {
  const length = [...tag].length;
  if (length === 0) return { valid: false, code: "empty" };
  if (!isNfc(tag)) return { valid: false, code: "not-nfc" };
  if (length > MAX_TAG_CODE_POINTS) return { valid: false, code: "too-long" };
  for (const ch of tag) {
    if (!isTagChar(ch)) return { valid: false, code: "charset" };
  }
  if (!/[^\p{Nd}]/u.test(tag)) return { valid: false, code: "all-digits" };
  if (tag.startsWith("/") || tag.endsWith("/") || tag.includes("//")) {
    return { valid: false, code: "slash" };
  }
  return { valid: true };
}

/** Two tags are the same tag after NFC and full case folding (section 6). */
export function sameTag(a: string, b: string): boolean {
  return foldCase(a.normalize("NFC")) === foldCase(b.normalize("NFC"));
}

/** The tags of the note index from a front matter `tags` value (a list, or one string). */
export function frontMatterTags(value: FrontMatterValue | undefined): string[] {
  const candidates = candidatesOf(value);
  const tags: string[] = [];
  for (const candidate of candidates) {
    if (candidate === undefined || candidate.kind !== "string") continue;
    if (!isValidTag(candidate.value).valid) continue;
    if (tags.some((tag) => sameTag(tag, candidate.value))) continue;
    tags.push(candidate.value);
    if (tags.length >= 100) break;
  }
  return tags;
}

function candidatesOf(value: FrontMatterValue | undefined): FrontMatterValue[] {
  if (value === undefined) return [];
  if (value.kind === "list") return value.items;
  return [value];
}

export const MAX_BODY_TAGS = 1000;

/**
 * The body tags of a note: `#tag` with the `#` at the start of a line or right
 * after whitespace, outside code blocks and code spans, with an odd number of
 * backslashes turning it off. At most 1,000; the rest stay text.
 */
export function bodyTags(body: string): string[] {
  const tags: string[] = [];
  for (const slice of textNodes(parseMarkdownTree(body))) {
    const text = body.slice(slice.start, slice.end);
    let scan = 0;
    while (scan < text.length && tags.length < MAX_BODY_TAGS) {
      const hash = text.indexOf("#", scan);
      if (hash === -1) break;
      const at = slice.start + hash;
      scan = hash + 1;
      if (!startsTag(body, at)) continue;
      const end = endOfTag(text, hash + 1);
      const candidate = text.slice(hash + 1, end);
      if (!isValidTag(candidate).valid) continue;
      tags.push(candidate);
    }
  }
  return tags;
}

/** A `#` opens a tag at the start of a line or right after whitespace, and an odd number of backslashes turns it off. */
function startsTag(body: string, at: number): boolean {
  let backslashes = 0;
  let i = at - 1;
  while (i >= 0 && body[i] === "\\") {
    backslashes += 1;
    i -= 1;
  }
  if (backslashes % 2 === 1) return false;
  const before = at - backslashes;
  if (before === 0) return true;
  return isWhitespaceChar(body[before - 1]);
}

function endOfTag(text: string, from: number): number {
  let end = from;
  while (end < text.length && isTagChar(text[end])) end += 1;
  return end;
}
