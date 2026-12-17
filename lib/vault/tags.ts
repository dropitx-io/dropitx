/**
 * Tags.
 * Spec: docs/vault-item-format.md section 6 — the valid tag form, the same
 * tag (NFC + full case folding), the front matter list (cap 100, duplicates
 * removed keeping the first) and body tags (cap 1,000).
 */

import { foldCase } from "./fold.ts";
import { parseMarkdownTree, textNodes } from "./markdown.ts";
import { codeRanges, inlineHtmlEnd, inlineSpanEnd, treeFeasible } from "./text-scan.ts";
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
 * backslashes turning it off. At most 1,000; the rest stay text. For a note
 * the parser handles quickly the tags come from the same remark tree the app
 * renders; for every other note (text-scan.treeFeasible) a linear scan of the
 * raw text takes over, with code excluded by text-scan's linear code ranges
 * and inline skips.
 */
export function bodyTags(body: string): string[] {
  return treeFeasible(body) ? bodyTagsFromTree(body) : bodyTagsByScan(body);
}

function bodyTagsFromTree(body: string): string[] {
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

/** The linear scan: one forward pass over the text outside code. */
function bodyTagsByScan(body: string): string[] {
  const tags: string[] = [];
  const ranges = codeRanges(body);
  const n = body.length;
  let rangeIdx = 0;
  let pos = 0;

  const skipCode = (): void => {
    while (rangeIdx < ranges.length && ranges[rangeIdx].end <= pos) rangeIdx += 1;
    if (rangeIdx < ranges.length && ranges[rangeIdx].start <= pos && pos < ranges[rangeIdx].end) {
      pos = ranges[rangeIdx].end;
    }
  };

  while (pos < n && tags.length < MAX_BODY_TAGS) {
    skipCode();
    if (pos >= n) break;
    const ch = body[pos];
    if (ch === "`") {
      const spanEnd = inlineSpanEnd(body, pos, n);
      pos = spanEnd === -1 ? pos + 1 : spanEnd;
      continue;
    }
    if (ch === "<") {
      const htmlEnd = inlineHtmlEnd(body, pos, n);
      pos = htmlEnd === -1 ? pos + 1 : htmlEnd;
      continue;
    }
    if (ch === "#") {
      if (startsTag(body, pos)) {
        const end = endOfTag(body, pos + 1);
        const candidate = body.slice(pos + 1, end);
        if (isValidTag(candidate).valid) {
          tags.push(candidate);
          pos = end;
          continue;
        }
      }
      pos += 1;
      continue;
    }
    pos += 1;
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
