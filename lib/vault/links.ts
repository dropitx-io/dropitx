/**
 * Links.
 * Spec: docs/vault-item-format.md section 7 — one forward pass over the text
 * outside code blocks and code spans; everything else is text, raw HTML
 * included. A link ends at the first `]]` before the next blank line. The
 * Markdown parser is never called (rule 13 of section 11): the parser is
 * quadratic on bracket-heavy bodies and breaks on table rows and nested
 * quotes, and one hostile note must never stop the index.
 *
 * The pass keeps a monotone forward cache for every search — the next `]]`,
 * `|` and `#` outside code and spans, and the next blank line — so no search
 * starts before a previous result, and it drops a candidate whose target
 * part is over 2,048 UTF-16 units before slicing it (a target is at most
 * 1,024 code points; the limit is on the target part, not on a label).
 * findLinks never throws.
 */

import { foldCase } from "./fold.ts";
import { scanBody } from "./text-scan.ts";
import type { BodyScan, Range } from "./text-scan.ts";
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

/**
 * The links of a body. Never throws. Pass the BodyScan of a scanBody call
 * when the body is read for links and tags together, so the body is scanned
 * once.
 */
export function findLinks(body: string, scan?: BodyScan): LinkScan {
  try {
    return { links: linksByScan(body, scan ?? scanBody(body)), code: null };
  } catch {
    return { links: [], code: "internal" };
  }
}

/** Merge code ranges and spans into one sorted skip list. */
function mergedRanges(scan: BodyScan): Range[] {
  const out: Range[] = [];
  let a = 0;
  let b = 0;
  for (;;) {
    const x = scan.codeRanges[a];
    const y = scan.spanRanges[b];
    if (x === undefined && y === undefined) break;
    if (y === undefined || (x !== undefined && x.start <= y.start)) {
      out.push(x);
      a += 1;
    } else {
      out.push(y);
      b += 1;
    }
  }
  return out;
}

/** The linear scan: one forward pass over the text outside code. */
function linksByScan(body: string, scan: BodyScan): Link[] {
  const links: Link[] = [];
  const ranges = mergedRanges(scan);
  const runs = scan.runs;
  const n = body.length;
  let rangeIdx = 0;
  let runIdx = 0;
  let pos = 0;
  // Monotone forward caches: -2 unknown, -1 searched with no match ahead,
  // otherwise the position found. A search never starts before a previous
  // result, so the pass stays linear.
  let close = -2;
  let pipeAt = -2;
  let hashAt = -2;
  let blankFrom = -1;
  let blankAt = -1;

  // The first position of needle at or after `from` that is not inside code
  // or a span. The cursor is local: a search for `|` or `#` can run far
  // ahead of the walk, and it must not consume the walk's own range pointer.
  const outsideIndex = (needle: string, from: number): number => {
    let cursor = from;
    let ri = rangeIdx;
    for (;;) {
      while (ri < ranges.length && ranges[ri].end <= cursor) ri += 1;
      if (ri < ranges.length && ranges[ri].start <= cursor) {
        cursor = ranges[ri].end;
        continue;
      }
      const idx = body.indexOf(needle, cursor);
      if (idx === -1) return -1;
      if (ri < ranges.length && idx >= ranges[ri].start) {
        cursor = ranges[ri].end;
        continue;
      }
      return idx;
    }
  };

  // The offset of the next blank line at or after `from`, or n.
  const nextBlank = (from: number): number => {
    if (blankAt > from) return blankAt;
    let p = Math.max(from, blankFrom);
    while (p < n) {
      const eol = body.indexOf("\n", p);
      const end = eol === -1 ? n : eol;
      let j = p;
      while (j < end && (body[j] === " " || body[j] === "\t")) j += 1;
      if (j === end) {
        blankFrom = from;
        blankAt = p;
        return p;
      }
      p = end === n ? n : end + 1;
    }
    blankFrom = from;
    blankAt = n;
    return n;
  };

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

  while (pos < n && links.length < MAX_LINKS) {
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
    if (ch === "[" && body.startsWith("[[", pos)) {
      const after = pos + 2;
      if (backslashesBefore(body, pos) % 2 === 1) {
        pos = after;
        continue;
      }
      const paraEnd = nextBlank(after);
      if (close === -2 || (close !== -1 && close < after)) {
        close = outsideIndex("]]", after);
      }
      const closeInPara = close !== -1 && close < paraEnd ? close : -1;
      if (closeInPara === -1) {
        pos = paraEnd; // no link end before the next blank line
        continue;
      }
      if (pipeAt === -2 || (pipeAt !== -1 && pipeAt < after)) {
        pipeAt = outsideIndex("|", after);
      }
      if (hashAt === -2 || (hashAt !== -1 && hashAt < after)) {
        hashAt = outsideIndex("#", after);
      }
      const pipe = pipeAt !== -1 && pipeAt < closeInPara ? pipeAt : -1;
      const hash = hashAt !== -1 && hashAt < closeInPara ? hashAt : -1;
      const split = pipe !== -1 && hash !== -1 ? Math.min(pipe, hash) : pipe !== -1 ? pipe : hash;

      const targetEnd = split === -1 ? closeInPara : split;
      if (targetEnd - after > TARGET_UNIT_PREFILTER) {
        pos = closeInPara + 2;
        continue;
      }
      const targetPart = body.slice(after, targetEnd);
      if ([...targetPart].length > MAX_TARGET_CODE_POINTS) {
        pos = closeInPara + 2;
        continue;
      }

      const embed = pos > 0 && body[pos - 1] === "!";
      links.push(buildLink(
        targetPart,
        split === -1 ? null : { at: body[split], rest: body.slice(split + 1, closeInPara) },
        embed,
        pos,
        closeInPara + 2,
      ));
      pos = closeInPara + 2;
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
