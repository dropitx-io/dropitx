/**
 * Linear code-region scanning for links and body tags.
 *
 * The app renders with remark-parse/micromark, and the contract wants links
 * found in the tree it renders — but that parser is quadratic on
 * bracket-heavy input (measured with micromark 4.0.2: 16 KiB of "[[ ]" =
 * 33 ms, 64 KiB = 2.8 s, 256 KiB = 26 s) and costs about 0.5-1 µs per
 * character in general (1 MiB of prose = 557 ms, 1 MiB of "\\#a " = 1074 ms),
 * so a one-megabyte note would blow any index-build budget before the first
 * scan. findLinks and bodyTags therefore use the rendered tree for notes the
 * parser handles quickly (treeFeasible) and this module's linear scan of the
 * raw text for the rest: fenced code, indented code, inline code spans and
 * inline HTML are skipped by the shapes of CommonMark. The scan mirrors the
 * tree, not the parser: on list-item indents and raw-HTML block edges the
 * two can disagree.
 */

export interface Range {
  start: number;
  end: number;
}

/** A body over this size goes to the linear scan, whatever it holds. */
export const TREE_MAX_LENGTH = 131072;

/** A body with more `[` or `]` than this goes to the linear scan: micromark's link resolution grows with their square. */
export const TREE_MAX_BRACKETS = 2000;

/** True when the remark tree is the cheap, safe way to read this body. */
export function treeFeasible(body: string): boolean {
  if (body.length > TREE_MAX_LENGTH) return false;
  let brackets = 0;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (ch === "[" || ch === "]") {
      brackets += 1;
      if (brackets > TREE_MAX_BRACKETS) return false;
    }
  }
  return true;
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

/**
 * One past the closing backtick run of the code span that opens with the run
 * at `at`, or -1 when no run of exactly that length closes it before a blank
 * line (a code span cannot hold a blank line).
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

/**
 * One past the end of the inline HTML that starts at `at`, or -1 when it is
 * no tag shape: comments, processing instructions, declarations, CDATA and
 * open or close tags, all closed on the line that opens them.
 */
export function inlineHtmlEnd(body: string, at: number, limit: number): number {
  if (body[at] !== "<") return -1;
  const rest = body.slice(at, Math.min(limit, at + 512));
  if (rest.startsWith("<!--")) {
    const end = body.indexOf("-->", at + 4);
    return end === -1 || end >= limit ? -1 : end + 3;
  }
  if (rest.startsWith("<?")) {
    const end = body.indexOf("?>", at + 2);
    return end === -1 || end >= limit ? -1 : end + 2;
  }
  if (rest.startsWith("<![CDATA[")) {
    const end = body.indexOf("]]>", at + 9);
    return end === -1 || end >= limit ? -1 : end + 3;
  }
  if (!/^<\/?[A-Za-z]/.test(rest)) return -1;
  const gt = body.indexOf(">", at);
  if (gt === -1 || gt >= limit) return -1;
  const line = body.slice(at, gt + 1);
  if (line.includes("\n") || line.includes("<")) return -1;
  return gt + 1;
}
