/**
 * Linear code-region scanning for links and body tags — the index pass of
 * docs/vault-item-format.md sections 6 and 7 (rule 13 of section 11): one
 * forward pass over the text outside code blocks and code spans; everything
 * else is text, raw HTML included, so no HTML is skipped here.
 *
 * The Markdown parser is never involved: it is quadratic on bracket-heavy
 * input and breaks on table rows and nested quotes (the measurements are in
 * markdown.ts's header). Every forward search in this module is cached and
 * monotone — a search never starts before a previous result — so the pass is
 * linear on every input shape measured so far.
 *
 * The scan mirrors CommonMark with GFM for the constructs it skips, within
 * these limits: fences at any indent are tracked without list context, and
 * an inline code span's reach ends at a blank line. The scan is the index's
 * own reader, not a re-implementation of the parser.
 */

export interface Range {
  start: number;
  end: number;
}

/** The leading run of backticks or tildes of a line's content, or null. */
function fenceRun(content: string): { char: string; len: number } | null {
  if (content.length === 0) return null;
  const char = content[0];
  if (char !== "`" && char !== "~") return null;
  let len = 0;
  while (len < content.length && content[len] === char) len += 1;
  return { char, len };
}

/**
 * The code ranges of a body — fenced code blocks and indented code blocks —
 * as linear intervals. Fences open on a line whose first characters are 3 or
 * more backticks or tildes at any indent (a backtick fence's info string may
 * not hold a backtick) and close on a line with a run of the same character
 * of at least that length and nothing else. Indented code starts on a line
 * indented 4 or more after a blank line and runs through blanks and indented
 * lines.
 */
export function codeRanges(body: string): Range[] {
  const ranges: Range[] = [];
  const n = body.length;
  let pos = 0;
  let mode: "text" | "fence" | "indented" = "text";
  let fenceChar = "";
  let fenceLen = 0;
  let rangeStart = -1;
  let prevBlank = true;

  const startRange = (at: number): void => {
    rangeStart = at;
  };
  const endRange = (at: number): void => {
    if (rangeStart !== -1) {
      ranges.push({ start: rangeStart, end: at });
      rangeStart = -1;
    }
  };

  while (pos < n) {
    let lineEnd = body.indexOf("\n", pos);
    const lastLine = lineEnd === -1;
    if (lastLine) lineEnd = n;
    let i = pos;
    let indent = 0;
    while (i < lineEnd) {
      const ch = body[i];
      if (ch === " ") indent += 1;
      else if (ch === "\t") indent += 4;
      else break;
      i += 1;
    }
    const content = body.slice(i, lineEnd);
    const blank = content.length === 0;
    const lineEndWithBreak = lastLine ? n : lineEnd + 1;

    if (mode === "fence") {
      const run = fenceRun(content);
      if (run && run.char === fenceChar && run.len >= fenceLen && content.slice(run.len).trim() === "") {
        mode = "text";
        prevBlank = false;
        endRange(lineEndWithBreak);
      }
    } else {
      const run = fenceRun(content);
      const opensFence = run !== null && run.len >= 3 && (run.char !== "`" || !content.slice(run.len).includes("`"));
      if (opensFence) {
        startRange(pos);
        mode = "fence";
        fenceChar = run.char;
        fenceLen = run.len;
        prevBlank = false;
      } else if (mode === "indented" && (blank || indent >= 4)) {
        // the indented range stays open through blanks
        prevBlank = blank;
      } else if (indent >= 4 && prevBlank && !blank) {
        startRange(pos);
        mode = "indented";
        prevBlank = false;
      } else {
        if (mode === "indented") {
          endRange(pos);
          mode = "text";
        }
        prevBlank = blank;
      }
    }
    pos = lineEndWithBreak;
  }
  endRange(n);
  return ranges;
}

interface SpanCacheEntry {
  /** How far the search for this run length has already looked. */
  upTo: number;
  /** A verified closing run's end position, or -1 when none was found up to upTo. */
  closeAt: number;
}

/**
 * A span resolver for one body: resolves the code span that opens with the
 * backtick run at `at` (which runs to `at + k`) to the position one past its
 * closing run of exactly k backticks, or -1 when none closes it before a
 * blank line or before `limit`. The callers pass the start of the next code
 * range as the limit: a line that opens code ends the paragraph, so a span
 * never reaches into it. One resolver per scan; the searches are cached per
 * run length and region, and monotone — a stream of never-closing spans
 * stays linear.
 */
export function createSpanResolver(body: string): (at: number, k: number, limit: number) => number {
  const cache = new Map<string, SpanCacheEntry>();
  return (at: number, k: number, limit: number): number => {
    const key = `${k}:${limit}`;
    const entry = cache.get(key) ?? { upTo: -1, closeAt: -1 };
    cache.set(key, entry);
    if (entry.closeAt > at) return entry.closeAt;
    if (entry.closeAt === -1 && entry.upTo > at + k) return -1;
    let j = Math.max(entry.upTo, at + k);
    while (j < limit) {
      const ch = body[j];
      if (ch === "`") {
        let m = 0;
        while (j < limit && body[j] === "`") {
          m += 1;
          j += 1;
        }
        if (m === k) {
          entry.upTo = j;
          entry.closeAt = j;
          return j;
        }
        entry.upTo = j;
      } else if (ch === "\n") {
        let l = j + 1;
        while (l < limit && (body[l] === " " || body[l] === "\t")) l += 1;
        if (l >= limit || body[l] === "\n") {
          entry.upTo = l;
          entry.closeAt = -1;
          return -1;
        }
        j += 1;
      } else {
        j += 1;
      }
    }
    entry.upTo = limit;
    entry.closeAt = -1;
    return -1;
  };
}

/**
 * One past the closing backtick run of the code span that opens with the run
 * at `at`, or -1 when none closes it before a blank line. Single-shot form
 * without a cache; the scans use createSpanResolver instead.
 */
export function inlineSpanEnd(body: string, at: number, limit: number): number {
  let k = 0;
  let i = at;
  while (i < limit && body[i] === "`") {
    k += 1;
    i += 1;
  }
  let j = i;
  while (j < limit) {
    const ch = body[j];
    if (ch === "`") {
      let m = 0;
      while (j < limit && body[j] === "`") {
        m += 1;
        j += 1;
      }
      if (m === k) return j;
    } else if (ch === "\n") {
      let l = j + 1;
      while (l < limit && (body[l] === " " || body[l] === "\t")) l += 1;
      if (l >= limit || body[l] === "\n") return -1;
      j += 1;
    } else {
      j += 1;
    }
  }
  return -1;
}
