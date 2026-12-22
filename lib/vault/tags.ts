/**
 * Tags.
 * Spec: docs/vault-item-format.md section 6 — the valid tag form, the same
 * tag (NFC + full case folding), the front matter list (cap 100, duplicates
 * removed keeping the first) and body tags (cap 1,000), found by the pass of
 * section 7: one forward pass over the text outside code blocks and code
 * spans, with everything else — raw HTML included — counted as text. The
 * Markdown parser is never called, and bodyTags never throws.
 */

import { foldCase } from "./fold.ts";
import { scanBody } from "./text-scan.ts";
import type { BodyScan } from "./text-scan.ts";
import { hasForbiddenPathChar, isNfc, isTagChar, isWhitespaceChar } from "./unicode.ts";
import type { FrontMatterValue } from "./frontmatter.ts";

export type TagValidity = { valid: true } | { valid: false; code: string };

const MAX_TAG_CODE_POINTS = 100;

/** A valid tag: 1 to 100 code points, NFC, the tag charset only, one non-digit, no empty part, and no character that rule 3 of section 5 forbids. */
export function isValidTag(tag: string): TagValidity {
  const length = [...tag].length;
  if (length === 0) return { valid: false, code: "empty" };
  if (!isNfc(tag)) return { valid: false, code: "not-nfc" };
  if (length > MAX_TAG_CODE_POINTS) return { valid: false, code: "too-long" };
  for (const ch of tag) {
    if (!isTagChar(ch)) return { valid: false, code: "charset" };
  }
  if (hasForbiddenPathChar(tag)) return { valid: false, code: "forbidden" };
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

export interface TagScan {
  tags: string[];
  /** "internal" when the pass failed unexpectedly; the tags are then empty. */
  code: "internal" | null;
}

/**
 * The body tags of a note. Never throws. Pass the BodyScan of a scanBody
 * call when the body is read for links and tags together, so the body is
 * scanned once.
 */
export function bodyTags(body: string, scan?: BodyScan): TagScan {
  try {
    return { tags: bodyTagsByScan(body, scan ?? scanBody(body)), code: null };
  } catch {
    return { tags: [], code: "internal" };
  }
}

/** The linear scan: one forward pass over the text outside code. */
function bodyTagsByScan(body: string, scan: BodyScan): string[] {
  const tags: string[] = [];
  const ranges = [...scan.codeRanges, ...scan.spanRanges].sort((a, b) => a.start - b.start);
  const runs = scan.runs;
  const n = body.length;
  let rangeIdx = 0;
  let runIdx = 0;
  let pos = 0;

  const skip = (): void => {
    // Keep skipping while the position sits inside code, a span or a run:
    // a jump can land on the start of the next one.
    for (;;) {
      let jumped = false;
      while (rangeIdx < ranges.length && ranges[rangeIdx].end <= pos) rangeIdx += 1;
      if (rangeIdx < ranges.length && ranges[rangeIdx].start <= pos && pos < ranges[rangeIdx].end) {
        pos = ranges[rangeIdx].end;
        jumped = true;
      }
      while (runIdx < runs.length && runs[runIdx].end <= pos) runIdx += 1;
      if (runIdx < runs.length && runs[runIdx].start <= pos && pos < runs[runIdx].end) {
        pos = runs[runIdx].end;
        jumped = true;
      }
      if (!jumped) break;
    }
  };

  while (pos < n && tags.length < MAX_BODY_TAGS) {
    skip();
    if (pos >= n) break;
    const ch = body[pos];
    if (ch === "`") {
      // An unmatched run: text; continue after the whole run. A backtick
      // that no run collected (an escaped one) is one literal character.
      if (runIdx < runs.length && runs[runIdx].start === pos) pos = runs[runIdx].end;
      else pos += 1;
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
