/**
 * Links.
 * Spec: docs/vault-item-format.md section 7 — one forward pass over the text
 * outside code blocks and code spans; everything else is text, raw HTML
 * included. The Markdown parser is never called (rule 13 of section 11): the
 * parser is quadratic on bracket-heavy bodies and breaks on table rows and
 * nested quotes, and one hostile note must never stop the index.
 *
 * The pass keeps a monotone forward cache for every search — the next `]]`,
 * `|`, `#` and the next closing backtick run — so no search starts before a
 * previous result, and it drops a candidate whose target part is over 2,048
 * UTF-16 units before slicing it (a target is at most 1,024 code points; the
 * limit is on the target part, not on a label). findLinks never throws.
 */

import { foldCase } from "./fold.ts";
import { codeRanges, createSpanResolver } from "./text-scan.ts";
import { trimWhitespace } from "./unicode.ts";

export const MAX_TARGET_CODE_POINTS = 1024;
export const MAX_LINKS = 1000;

/** A target part longer than this many UTF-16 units is over the code point cap for sure. */
const TARGET_UNIT_PREFILTER = 2048;

export type IndexScanFailure = "internal";

export interface Link {
  /** The text between `[[` and the first `|` or `#`, trimmed, one trailing `.md` removed. */
  target: string;
  /** The text after `|`, or null when there is none. */
  label: string | null;
  /** The text between `#` and the next `|` or the end, or null when there is none. */
  part: string | null;
  /** True for `![[plan]]` — version 1 counts an embed as a link. */
  embed: boolean;
  /** Offset of the `[[` in the body (UTF-16 code units). */
  start: number;
  /** Offset one past the closing `]]`. */
  end: number;
}

export interface LinkScan {
  links: Link[];
  /** "internal" when the pass failed unexpectedly; the links are then empty. */
  code: IndexScanFailure | null;
}

/** The links of a body. Never throws. */
export function findLinks(body: string): LinkScan {
  try {
    return { links: linksByScan(body), code: null };
  } catch {
    return { links: [], code: "internal" };
  }
}

/** The linear scan: one forward pass over the text outside code. */
function linksByScan(body: string): Link[] {
  const links: Link[] = [];
  const ranges = codeRanges(body);
  const spanEnd = createSpanResolver(body);
  const n = body.length;
  let rangeIdx = 0;
  let pos = 0;
  // Monotone forward caches: -2 unknown, -1 searched with no match ahead,
  // otherwise the position found. A search never starts before a previous
  // result, so the pass stays linear.
  let close = -2;
  let pipeAt = -2;
  let hashAt = -2;

  const skipCode = (): void => {
    while (rangeIdx < ranges.length && ranges[rangeIdx].end <= pos) rangeIdx += 1;
    if (rangeIdx < ranges.length && ranges[rangeIdx].start <= pos && pos < ranges[rangeIdx].end) {
      pos = ranges[rangeIdx].end;
    }
  };
  const regionEnd = (after: number): number => {
    while (rangeIdx < ranges.length && ranges[rangeIdx].end <= after) rangeIdx += 1;
    return rangeIdx < ranges.length && ranges[rangeIdx].start >= after ? ranges[rangeIdx].start : n;
  };

  while (pos < n && links.length < MAX_LINKS) {
    skipCode();
    if (pos >= n) break;
    const ch = body[pos];
    if (ch === "`") {
      let k = 0;
      while (pos + k < n && body[pos + k] === "`") k += 1;
      const end = spanEnd(pos, k, regionEnd(pos + k));
      pos = end === -1 ? pos + 1 : end;
      continue;
    }
    if (ch === "[" && body.startsWith("[[", pos)) {
      const after = pos + 2;
      if (backslashesBefore(body, pos) % 2 === 1) {
        pos = after;
        continue;
      }
      const limit = regionEnd(after);
      if (close === -2 || (close !== -1 && close < after)) {
        close = body.indexOf("]]", after);
      }
      const closeInRegion = close !== -1 && close < limit ? close : -1;
      if (closeInRegion === -1) {
        pos = limit; // no further link end in this region
        continue;
      }
      if (pipeAt === -2 || (pipeAt !== -1 && pipeAt < after)) {
        pipeAt = body.indexOf("|", after);
      }
      if (hashAt === -2 || (hashAt !== -1 && hashAt < after)) {
        hashAt = body.indexOf("#", after);
      }
      const pipe = pipeAt !== -1 && pipeAt < closeInRegion ? pipeAt : -1;
      const hash = hashAt !== -1 && hashAt < closeInRegion ? hashAt : -1;
      const split = pipe !== -1 && hash !== -1 ? Math.min(pipe, hash) : pipe !== -1 ? pipe : hash;

      const targetEnd = split === -1 ? closeInRegion : split;
      if (targetEnd - after > TARGET_UNIT_PREFILTER) {
        pos = closeInRegion + 2;
        continue;
      }
      const targetPart = body.slice(after, targetEnd);
      if ([...targetPart].length > MAX_TARGET_CODE_POINTS) {
        pos = closeInRegion + 2;
        continue;
      }

      const embed = pos > 0 && body[pos - 1] === "!";
      links.push(buildLink(
        targetPart,
        split === -1 ? null : { at: body[split], rest: body.slice(split + 1, closeInRegion) },
        embed,
        pos,
        closeInRegion + 2,
      ));
      pos = closeInRegion + 2;
      continue;
    }
    pos += 1;
  }
  return links;
}

function backslashesBefore(body: string, at: number): number {
  let count = 0;
  let i = at - 1;
  while (i >= 0 && body[i] === "\\") {
    count += 1;
    i -= 1;
  }
  return count;
}

interface SplitRest {
  at: string;
  rest: string;
}

function buildLink(targetPart: string, split: SplitRest | null, embed: boolean, start: number, end: number): Link {
  let label: string | null = null;
  let part: string | null = null;
  if (split !== null) {
    if (split.at === "|") {
      label = split.rest;
    } else {
      const pipe = split.rest.indexOf("|");
      if (pipe === -1) {
        part = split.rest;
      } else {
        part = split.rest.slice(0, pipe);
        label = split.rest.slice(pipe + 1);
      }
    }
  }
  let target = trimWhitespace(targetPart);
  if (target.endsWith(".md")) target = target.slice(0, -3);
  return { target, label, part, embed, start, end };
}

export type LinkResolution =
  | { ok: true; path: string }
  | { ok: false; reason: "missing" | "ambiguous" };

function withoutMd(path: string): string {
  return path.endsWith(".md") ? path.slice(0, -3) : path;
}

function foldedStem(path: string): string {
  return foldCase(withoutMd(path).normalize("NFC"));
}

function firstMatch(matches: string[]): LinkResolution {
  if (matches.length === 1) return { ok: true, path: matches[0] };
  if (matches.length > 1) return { ok: false, reason: "ambiguous" };
  return { ok: false, reason: "missing" };
}

/** The five resolution steps of section 7; stops at the first step that matches. */
export function resolveLink(target: string, livePaths: readonly string[]): LinkResolution {
  const trimmed = trimWhitespace(target);
  let wanted = trimmed;
  if (wanted.endsWith(".md")) wanted = wanted.slice(0, -3);
  let matches = livePaths.filter((path) => withoutMd(path) === wanted);
  if (matches.length > 0) return firstMatch(matches);

  const foldedTarget = foldCase(wanted.normalize("NFC"));
  matches = livePaths.filter((path) => foldedStem(path) === foldedTarget);
  if (matches.length > 0) return firstMatch(matches);

  if (!wanted.includes("/")) {
    matches = livePaths.filter((path) => {
      const stem = withoutMd(path).split("/").pop() as string;
      return stem === wanted;
    });
    if (matches.length > 0) return firstMatch(matches);

    matches = livePaths.filter((path) => {
      const stem = withoutMd(path).split("/").pop() as string;
      return foldCase(stem.normalize("NFC")) === foldedTarget;
    });
    if (matches.length > 0) return firstMatch(matches);
  }
  return { ok: false, reason: "missing" };
}
