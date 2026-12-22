/**
 * Linear code-region and code-span scanning for links and body tags — the
 * index pass of docs/vault-item-format.md section 7, "How the pass reads a
 * body" (rules 1 to 8) and rule 13 of section 11. One forward pass over the
 * body; the Markdown parser is never called.
 *
 * The eight rules, briefly: columns with tab stops (1); quote marks removed
 * level by level (2); list items with their content column, nesting (3);
 * fenced code that ends at its closer, its item or quote, or the body (4);
 * indented code only while no paragraph is open (5); lazy continuation lines
 * (6); code spans paired left to right by maximal backtick runs of equal
 * length in one paragraph (7); then links and tags in the text that is left
 * (8). Tables, HTML blocks and link reference definitions are not read: a
 * line is read by the eight rules whatever it looks like.
 *
 * The pass is linear in the body length. Every search that could rescan —
 * the next `]]`, `|`, `#`, and the pairing of backtick runs — is served from
 * monotone caches or binary search over lists built in the single pass.
 */

export interface Range {
  start: number;
  end: number;
}

/** One maximal run of backticks outside code, with its paragraph id. */
export interface BacktickRun {
  start: number;
  /** One past the last backtick of the run. */
  end: number;
  /** The run length in backticks. */
  k: number;
  /** The paragraph the run sits in; runs of different paragraphs never pair. */
  paraId: number;
}

/** The shared result of one pass over a body, for links and for body tags. */
export interface BodyScan {
  /** Fenced and indented code blocks. */
  codeRanges: Range[];
  /** Paired inline code spans. */
  spanRanges: Range[];
  /** Every maximal backtick run outside code, in body order. */
  runs: BacktickRun[];
}

const isBlankText = (t: string): boolean => t.length === 0;
const isAtxHeading = (t: string): boolean => /^#{1,6}(?:[ \t]|$)/.test(t);
const isThematicBreak = (t: string): boolean => /^([-*_])(?:[ \t]*\1){2,}[ \t]*$/.test(t);
const isSetextLine = (t: string): boolean => /^(?:=+|-+)[ \t]*$/.test(t);

interface ListMarker {
  w: number;
  ordered: boolean;
  start: number;
  spaced: boolean;
}

function listMarker(text: string): ListMarker | null {
  const m = /^([-*+]|\d{1,9}[.)])([ \t]+|$)/.exec(text);
  if (!m) return null;
  const ordered = /^\d/.test(m[1]);
  return {
    w: m[1].length,
    ordered,
    start: ordered ? Number.parseInt(m[1], 10) : 1,
    spaced: m[2].length > 0,
  };
}

function fenceRunOf(text: string): { char: string; len: number } | null {
  if (text[0] !== "`" && text[0] !== "~") return null;
  const char = text[0];
  let len = 0;
  while (len < text.length && text[len] === char) len += 1;
  return { char, len };
}

function opensFenceLine(text: string): boolean {
  const f = fenceRunOf(text);
  return f !== null && f.len >= 3 && (f.char !== "`" || !text.slice(f.len).includes("`"));
}

/** A line that holds only the list marker, nothing after it (r5 rule 3). */
function isEmptyItem(text: string): boolean {
  return /^([-*+]|\d{1,9}[.)])[ \t]*$/.test(text);
}

function startsBlock(text: string): boolean {
  if (isBlankText(text)) return true;
  if (opensFenceLine(text) || isAtxHeading(text) || isThematicBreak(text) || isSetextLine(text)) return true;
  if (listMarker(text) !== null && !isEmptyItem(text)) return true;
  return text[0] === ">";
}

interface OpenItem {
  /** true for a block quote level, false for a list item. */
  q: boolean;
  /** The content column of a list item. */
  col: number;
}

interface CodeLeaf {
  kind: "fence" | "ind";
  char: string;
  len: number;
  depth: number;
}

/**
 * One pass over the body: block ranges by rules 1 to 6, a paragraph id per
 * line, the backtick runs of text lines, and the paired spans of rule 7.
 */
export function scanBody(body: string): BodyScan {
  const codeRanges: Range[] = [];
  const linePara: (number | null)[] = [];
  const runs: BacktickRun[] = [];
  const n = body.length;
  let stack: OpenItem[] = [];
  let para: number | null = null;
  let leaf: CodeLeaf | null = null;
  let leafStart = -1;
  let paraId = 0;
  let currentParaId: number | null = null;
  let pos = 0;
  // The stack depth right after a list item whose marker line held nothing;
  // such an item ends at the next blank line (r5 rule 3).
  let blankItem: number | null = null;

  const closeLeaf = (end: number): void => {
    if (leaf !== null) {
      codeRanges.push({ start: leafStart, end });
      leaf = null;
    }
  };

  while (pos < n) {
    let eol = body.indexOf("\n", pos);
    const last = eol === -1;
    if (last) eol = n;
    const next = last ? n : eol + 1;
    let i = pos;
    let col = 0;
    let base = 0;
    let m = 0;
    let closedFence = false;
    const adv = (minCols: number): void => {
      const target = col + minCols;
      while (i < eol && col < target) {
        const ch = body[i];
        if (ch === " ") {
          col += 1;
          i += 1;
        } else if (ch === "\t") {
          col = (col >> 2 << 2) + 4;
          i += 1;
        } else break;
      }
    };
    const restBlank = (): boolean => {
      let j = i;
      while (j < eol && (body[j] === " " || body[j] === "\t")) j += 1;
      return j === eol;
    };

    for (; m < stack.length; m += 1) {
      const en = stack[m];
      const si = i;
      const sc = col;
      const sb = base;
      if (en.q) {
        adv(3);
        if (col <= 3 && body[i] === ">") {
          i += 1;
          col += 1;
          if (body[i] === " ") {
            i += 1;
            col += 1;
          }
          base = col;
        } else {
          i = si;
          col = sc;
          base = sb;
          break;
        }
      } else {
        const target = base + en.col;
        adv(target - col);
        if (col < target && i < eol) break;
        base = target;
      }
    }
    const rawBlank = body.slice(pos, eol).trim() === "";
    if (restBlank()) m = stack.length;
    if (rawBlank) {
      // A blank line ends every open quote — with the code block opened in
      // it — and a list item whose marker line held nothing (r5 rule 2).
      let cut = stack.length;
      const firstQuote = stack.findIndex((en) => en.q);
      if (firstQuote !== -1) cut = Math.min(cut, firstQuote);
      if (blankItem !== null) cut = Math.min(cut, blankItem - 1);
      if (cut < stack.length) {
        stack = stack.slice(0, cut);
        if (para !== null && para > cut) para = null;
        if (leaf !== null && leaf.depth > cut) closeLeaf(pos);
      }
      blankItem = null;
    }
    adv(1e9);
    const paraBefore: number | null = para;
    // The line's own indent past the containers it belongs to: after the
    // advance, i sits on the first non-blank character, so the indent is the
    // column reached minus the base column (r5 rule 6).
    const indent = col - base;
    const textStart = i;
    const text = body.slice(textStart, eol);

    let startedBlock = false;
    if (m < stack.length) {
      // The line does not reach its item or quote any more: rule 6.
      if (para !== null && para > m && !(indent < 4 && startsBlock(text))) {
        linePara.push(currentParaId);
        collectRuns(body, pos, eol, runs, currentParaId as number);
        pos = next;
        continue;
      }
      startedBlock = true;
      stack = stack.slice(0, m);
      if (para !== null && para > m) para = null;
      if (leaf !== null && leaf.depth > m) closeLeaf(pos);
    }
    const depthBeforeClassify = stack.length;
    const leafAtStart = leaf;
    let cur = textStart;
    let curCol = col;
    let baseCol = base;
    let innerGuard = 0;

    for (;;) {
      innerGuard += 1;
      if (innerGuard > 50) break;
      while (cur < eol && (body[cur] === " " || body[cur] === "\t")) {
        curCol = body[cur] === "\t" ? (curCol >> 2 << 2) + 4 : curCol + 1;
        cur += 1;
      }
      const ind = curCol - baseCol;
      const t = body.slice(cur, eol);
      const d = stack.length;
      if (leaf !== null && leaf.kind === "fence") {
        const fi = fenceRunOf(t);
        if (fi && fi.char === leaf.char && fi.len >= leaf.len && t.slice(fi.len).trim() === "") {
          closeLeaf(next);
          closedFence = true;
        }
        break;
      }
      if (leaf !== null && leaf.kind === "ind") {
        if (isBlankText(t) || ind >= 4) break;
        closeLeaf(pos);
      }
      if (isBlankText(t)) {
        para = null;
        break;
      }
      if (ind < 4) {
        if (opensFenceLine(t)) {
          const fi = fenceRunOf(t) as { char: string; len: number };
          leaf = { kind: "fence", char: fi.char, len: fi.len, depth: d };
          leafStart = pos;
          para = null;
          break;
        }
        if (isAtxHeading(t) || isThematicBreak(t)) {
          para = null;
          break;
        }
        const mk = listMarker(t);
        // A line interrupts an open paragraph only when something follows
        // the marker and, for digits, the number is 1 (r5 rule 3); an item
        // with nothing on its marker line never interrupts.
        if (mk !== null && !(para === d && ((mk.ordered && mk.start !== 1) || isEmptyItem(t)))) {
          startedBlock = true;
          let j = cur + mk.w;
          let c = curCol + mk.w;
          const startC = c;
          while (j < eol && (body[j] === " " || body[j] === "\t")) {
            c = body[j] === "\t" ? (c >> 2 << 2) + 4 : c + 1;
            j += 1;
          }
          const sp = c - startC;
          const contentBlank = j === eol;
          let itemCol: number;
          let contentCol: number;
          let cj = j;
          if (!mk.spaced || contentBlank || sp >= 5) {
            itemCol = ind + mk.w + 1;
            contentCol = startC + 1;
            cj = cur + mk.w;
            if (body[cj] === " ") cj += 1;
          } else {
            itemCol = ind + mk.w + sp;
            contentCol = c;
          }
          stack.push({ q: false, col: itemCol });
          blankItem = contentBlank ? stack.length : null;
          para = null;
          cur = cj;
          curCol = contentCol;
          baseCol = contentCol;
          continue;
        }
        if (isSetextLine(t) && para === d) {
          para = null;
          break;
        }
        if (ind <= 3 && body[cur] === ">") {
          startedBlock = true;
          blankItem = null;
          let k = cur + 1;
          let kc = curCol + 1;
          if (body[k] === " ") {
            k += 1;
            kc += 1;
          }
          stack.push({ q: true, col: 0 });
          cur = k;
          curCol = kc;
          baseCol = kc;
          para = null;
          continue;
        }
      }
      if (ind >= 4 && para === null) {
        leaf = { kind: "ind", char: "", len: 0, depth: d };
        leafStart = pos;
        break;
      }
      para = d;
      break;
    }
    // A line with content that left the containers as they were gives the
    // empty item its content: it no longer ends at a blank line.
    if (!rawBlank && stack.length === depthBeforeClassify) blankItem = null;

    const stillOpen = leaf !== null && leaf === leafAtStart;
    const openedNow = leaf !== null && leaf !== leafAtStart && leafStart === pos;
    const lineCode = stillOpen || openedNow || closedFence;
    if (lineCode) {
      linePara.push(null);
      currentParaId = null;
    } else if (para !== null) {
      // A span never pairs across a block start (r5 rule 7's same-paragraph
      // rule): a new item, a new quote or a closed container starts a new id
      // even at the same depth.
      if (paraBefore === null || paraBefore !== para || startedBlock) paraId += 1;
      currentParaId = paraId;
      linePara.push(currentParaId);
      collectRuns(body, pos, eol, runs, currentParaId);
    } else {
      // A text line that is not a paragraph line: a heading, a thematic
      // break or a setext underline. It starts its own block, so no span
      // pairs across it; its own backticks pair within it.
      paraId += 1;
      currentParaId = paraId;
      linePara.push(currentParaId);
      collectRuns(body, pos, eol, runs, currentParaId);
    }
    pos = next;
  }
  closeLeaf(n);

  return { codeRanges, spanRanges: pairSpans(runs), runs };
}

/** The maximal backtick runs of one text line, skipping escaped runs. */
function collectRuns(
  body: string,
  from: number,
  eol: number,
  runs: BacktickRun[],
  paraId: number,
): void {
  let pos = from;
  while (pos < eol) {
    if (body[pos] !== "`") {
      pos += 1;
      continue;
    }
    let k = 0;
    while (pos + k < eol && body[pos + k] === "`") k += 1;
    let backslashes = 0;
    let b = pos - 1;
    while (b >= from && body[b] === "\\") {
      backslashes += 1;
      b -= 1;
    }
    if (backslashes % 2 === 0) {
      runs.push({ start: pos, end: pos + k, k, paraId });
    }
    pos += k;
  }
}

/**
 * Pair the runs greedily from left to right (rule 7): a run opens a span
 * with the first later run of the same length in the same paragraph; after a
 * pair the pass continues after the closing run; a run with no closing run
 * is text. Binary search over the per-length, per-paragraph start lists.
 */
function pairSpans(runs: readonly BacktickRun[]): Range[] {
  const spans: Range[] = [];
  const startsByLengthPara = new Map<string, number[]>();
  for (const run of runs) {
    const key = `${run.k}:${run.paraId}`;
    let list = startsByLengthPara.get(key);
    if (list === undefined) {
      list = [];
      startsByLengthPara.set(key, list);
    }
    list.push(run.start);
  }
  const indexAtOrAfter = (list: readonly number[], from: number): number => {
    let lo = 0;
    let hi = list.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (list[mid] < from) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  let i = 0;
  while (i < runs.length) {
    const run = runs[i];
    const list = startsByLengthPara.get(`${run.k}:${run.paraId}`) as number[];
    const lo = indexAtOrAfter(list, run.end);
    if (lo < list.length) {
      const closeStart = list[lo];
      const closeEnd = closeStart + run.k;
      spans.push({ start: run.start, end: closeEnd });
      // Continue after the closing run.
      let a = i;
      let b = runs.length;
      while (a < b) {
        const mid = (a + b) >> 1;
        if (runs[mid].start < closeEnd) a = mid + 1;
        else b = mid;
      }
      i = a;
    } else {
      i += 1;
    }
  }
  return spans;
}
