/**
 * The three-way line merge of two versions of one note.
 * Spec: docs/vault-item-format.md section 9 ("Conflicts").
 *
 * `base` is the text of the last version this device synced, `ours` the new
 * version made on this device, `theirs` the version that came from the server.
 * Each is a whole note text (front matter and body), line ends LF, exactly as
 * it was decrypted and decoded. Nothing is normalized.
 *
 * The `dx-save-count` line is left out of the merge: it is replaced by a
 * placeholder line in all three texts before the diff runs, and a merged
 * result writes `dx-save-count: N` with N = max(count of ours, count of
 * theirs) + 1 in its place.
 *
 * Never throws. Logs nothing. Deterministic: the same three texts always
 * give the same result.
 */

import { splitNoteText } from "./text.ts";
import { MAX_SAVE_COUNT, parseSaveCount } from "./savecount.ts";

export const MERGE_MAX_LINES = 200_000;
export const MERGE_MAX_STEPS = 16_000_000;

export type MergeOutcome =
  | { ok: true; kind: "ours"; text: string }
  | { ok: true; kind: "theirs"; text: string }
  | { ok: true; kind: "merged"; text: string; saveCount: number }
  | { ok: false; reason: "conflict" | "too-complex" | "internal" };

/** A line that cannot occur in a note (section 4 forbids control characters in keys). */
const PLACEHOLDER = "\u0000dx-save-count\u0000";

interface Hunk {
  /** Base lines [start, end) are replaced by `lines`. An insertion has start === end. */
  start: number;
  end: number;
  lines: string[];
}

/** The work counter of one merge: comparisons of two lines and Myers cell updates. */
class Budget {
  steps = 0;
  exceeded = false;
  count(n: number): void {
    this.steps += n;
    if (this.steps > MERGE_MAX_STEPS) this.exceeded = true;
  }
}

function countNewlines(text: string): number {
  let lines = 1;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) lines++;
  }
  return text.length === 0 ? 0 : lines;
}

interface CountLine {
  /** Index of the count line in the text's line array. */
  index: number;
  value: number;
}

/**
 * The `dx-save-count` line of a text: the first line inside its front matter
 * block that has no indent before its key and whose key is `dx-save-count`
 * (rule 2). A text with no block, no such line, two such lines, or a value
 * `parseSaveCount` refuses, is a conflict.
 */
function findCountLine(text: string, lines: string[]): CountLine | null {
  if (lines[0] !== "---") return null;
  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i] === "---") {
      end = i;
      break;
    }
  }
  if (end === -1) return null;
  if (splitNoteText(text).block === null) return null;

  let found: CountLine | null = null;
  for (let i = 1; i < end; i++) {
    const line = lines[i];
    const colon = line.indexOf(":");
    if (colon === -1) continue;
    const rawKey = line.slice(0, colon);
    if (rawKey.length === 0 || rawKey.startsWith(" ") || rawKey.startsWith("\t")) continue;
    const trimmed = rawKey.trim();
    const key = trimmed === '"dx-save-count"' ? "dx-save-count" : trimmed;
    if (key !== "dx-save-count") continue;
    if (found !== null) return null; // two such lines
    const parsed = parseSaveCount(line.slice(colon + 1).trim());
    if (!parsed.ok) return null;
    found = { index: i, value: parsed.value };
  }
  return found;
}

function withPlaceholder(lines: string[], count: CountLine): string[] {
  const out = lines.slice();
  out[count.index] = PLACEHOLDER;
  return out;
}

/** One side's hunks against the base, or null when the budget ran out. */
function computeHunks(base: string[], side: string[], budget: Budget): Hunk[] | null {
  const hunks: Hunk[] = [];
  // (a) drop the lines equal at the head and at the tail.
  const minLen = Math.min(base.length, side.length);
  let start = 0;
  while (start < minLen && base[start] === side[start]) {
    start++;
    budget.count(1);
    if (budget.exceeded) return null;
  }
  let endB = base.length;
  let endS = side.length;
  while (endB > start && endS > start && base[endB - 1] === side[endS - 1]) {
    endB--;
    endS--;
    budget.count(1);
    if (budget.exceeded) return null;
  }
  if (start === endB && start === endS) return hunks;

  // (b) split what is left at lines that occur exactly once on both sides and
  // whose positions rise together (the longest increasing subsequence).
  const split = uniqueCommonAnchors(base, side, start, endB, start, endS);
  if (!split.anyCommon) {
    // No line occurs on both sides: every line changed. The minimal script is
    // one hunk, and Myers would run only to bust the budget.
    budget.count(endB - start);
    if (budget.exceeded) return null;
    hunks.push({ start, end: endB, lines: side.slice(start, endS) });
    return hunks;
  }
  const anchors = split.anchors;

  // (d) walk the regions with an explicit stack, not recursion.
  const stack: { a0: number; a1: number; b0: number; b1: number }[] = [];
  let prevA = start;
  let prevB = start;
  for (const anchor of anchors) {
    if (prevA < anchor.a || prevB < anchor.b) stack.push({ a0: prevA, a1: anchor.a, b0: prevB, b1: anchor.b });
    prevA = anchor.a + 1;
    prevB = anchor.b + 1;
  }
  if (prevA < endB || prevB < endS) stack.push({ a0: prevA, a1: endB, b0: prevB, b1: endS });

  while (stack.length > 0) {
    const region = stack.pop() as { a0: number; a1: number; b0: number; b1: number };
    if (budget.exceeded) return null;
    if (region.a0 === region.a1) {
      if (region.b0 < region.b1) {
        hunks.push({ start: region.a0, end: region.a0, lines: side.slice(region.b0, region.b1) });
      }
      continue;
    }
    if (region.b0 === region.b1) {
      hunks.push({ start: region.a0, end: region.a1, lines: [] });
      continue;
    }
    // Re-trim inside the region, then (c) Myers' O(ND) diff.
    let a0 = region.a0;
    let b0 = region.b0;
    let a1 = region.a1;
    let b1 = region.b1;
    while (a0 < a1 && b0 < b1 && base[a0] === side[b0]) {
      a0++;
      b0++;
      budget.count(1);
    }
    while (a1 > a0 && b1 > b0 && base[a1 - 1] === side[b1 - 1]) {
      a1--;
      b1--;
      budget.count(1);
    }
    if (budget.exceeded) return null;
    if (a0 === a1) {
      if (b0 < b1) hunks.push({ start: a0, end: a0, lines: side.slice(b0, b1) });
      continue;
    }
    if (b0 === b1) {
      hunks.push({ start: a0, end: a1, lines: [] });
      continue;
    }
    if (!myersRegion(base, side, a0, a1, b0, b1, budget, hunks)) return null;
  }
  if (budget.exceeded) return null;
  hunks.sort((x, y) => x.start - y.start || x.end - y.end);
  return hunks;
}

/**
 * Lines that occur exactly once in each region, as (base index, side index)
 * pairs whose side positions rise: the longest increasing subsequence. Also
 * says whether any line occurs on both sides at all.
 */
function uniqueCommonAnchors(
  base: string[],
  side: string[],
  a0: number,
  a1: number,
  b0: number,
  b1: number,
): { anchors: { a: number; b: number }[]; anyCommon: boolean } {
  const baseCounts = new Map<string, number>();
  for (let i = a0; i < a1; i++) baseCounts.set(base[i], (baseCounts.get(base[i]) ?? 0) + 1);
  const sidePos = new Map<string, number>();
  const sideCounts = new Map<string, number>();
  for (let i = b0; i < b1; i++) {
    sideCounts.set(side[i], (sideCounts.get(side[i]) ?? 0) + 1);
    if (!sidePos.has(side[i])) sidePos.set(side[i], i);
  }
  let anyCommon = false;
  const matches: { a: number; b: number }[] = [];
  for (let i = a0; i < a1; i++) {
    const line = base[i];
    if (sideCounts.has(line)) anyCommon = true;
    if (baseCounts.get(line) !== 1) continue;
    if (sideCounts.get(line) !== 1) continue;
    matches.push({ a: i, b: sidePos.get(line) as number });
  }
  if (matches.length === 0) return { anchors: [], anyCommon };
  // LIS over the b positions (strictly increasing), patience with parent pointers.
  const tails: number[] = [];
  const tailIndex: number[] = [];
  const parent: number[] = new Array(matches.length).fill(-1);
  for (let i = 0; i < matches.length; i++) {
    const b = matches[i].b;
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (tails[mid] < b) lo = mid + 1;
      else hi = mid;
    }
    if (lo === tails.length) {
      tails.push(b);
      tailIndex.push(i);
    } else {
      tails[lo] = b;
      tailIndex[lo] = i;
    }
    parent[i] = lo > 0 ? tailIndex[lo - 1] : -1;
  }
  const out: { a: number; b: number }[] = [];
  let at = tailIndex[tails.length - 1];
  while (at !== -1) {
    out.push(matches[at]);
    at = parent[at];
  }
  out.reverse();
  return { anchors: out, anyCommon };
}

/**
 * Myers' O(ND) diff on one region, phase 1 without snapshots (the probe that
 * counts the work), phase 2 with snapshots for the backtrack. V-array memory
 * is linear in the lines. Appends hunks in place. False when the budget ran out.
 */
function myersRegion(
  base: string[],
  side: string[],
  a0: number,
  a1: number,
  b0: number,
  b1: number,
  budget: Budget,
  hunks: Hunk[],
): boolean {
  const n = a1 - a0;
  const m = b1 - b0;
  const maxD = n + m;
  const offset = maxD + 1;
  const v = new Int32Array(2 * maxD + 3);
  v[offset + 1] = 0;

  let distance = -1;
  phase1: for (let d = 0; d <= maxD; d++) {
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])) {
        x = v[offset + k + 1];
      } else {
        x = v[offset + k - 1] + 1;
      }
      let y = x - k;
      let steps = 1; // one Myers cell update
      while (x < n && y < m && base[a0 + x] === side[b0 + y]) {
        x++;
        y++;
        steps++;
      }
      v[offset + k] = x;
      budget.steps += steps;
      if (budget.steps > MERGE_MAX_STEPS) {
        budget.exceeded = true;
        return false;
      }
      if (x >= n && y >= m) {
        distance = d;
        break phase1;
      }
    }
  }
  if (distance < 0) return false; // unreachable; defensive

  // Phase 2: the same run with a snapshot of the used diagonals per depth.
  const snapshots: Int32Array[] = new Array(distance + 1);
  v.fill(0);
  v[offset + 1] = 0;
  for (let d = 0; d <= distance; d++) {
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])) {
        x = v[offset + k + 1];
      } else {
        x = v[offset + k - 1] + 1;
      }
      let y = x - k;
      while (x < n && y < m && base[a0 + x] === side[b0 + y]) {
        x++;
        y++;
      }
      v[offset + k] = x;
    }
    snapshots[d] = v.slice(offset - d, offset + d + 1);
  }

  // Backtrack: one move per depth, in reverse, then reversed to forward order.
  const moves: { del: boolean; at: number; line?: string }[] = [];
  let x = n;
  let y = m;
  for (let d = distance; d >= 1; d--) {
    const k = x - y;
    const snap = snapshots[d - 1];
    let prevK: number;
    if (k === -d || (k !== d && snap[k - 1 + (d - 1)] < snap[k + 1 + (d - 1)])) {
      prevK = k + 1;
    } else {
      prevK = k - 1;
    }
    const prevX = snap[prevK + (d - 1)];
    const prevY = prevX - prevK;
    if (prevK === k - 1) {
      moves.push({ del: true, at: prevX });
    } else {
      moves.push({ del: false, at: prevX, line: side[b0 + prevY] });
    }
    while (x > prevX && y > prevY) {
      x--;
      y--;
    }
    x = prevX;
    y = prevY;
  }
  moves.reverse();

  // Coalesce the moves into hunks (two hunks of one side that touch are one).
  let current: Hunk | null = null;
  for (const move of moves) {
    if (move.del) {
      if (current !== null && move.at === current.end) {
        current.end = move.at + 1;
      } else {
        if (current !== null) hunks.push(current);
        current = { start: a0 + move.at, end: a0 + move.at + 1, lines: [] };
      }
    } else {
      if (current !== null && move.at === current.end) {
        current.lines.push(move.line as string);
      } else {
        if (current !== null) hunks.push(current);
        current = { start: a0 + move.at, end: a0 + move.at, lines: [move.line as string] };
      }
    }
  }
  if (current !== null) hunks.push(current);
  return true;
}

interface Group {
  start: number;
  end: number;
  ours: Hunk[];
  theirs: Hunk[];
}

/** One side's lines for the group's base range: hunks applied, gaps filled from the base. */
function sideLinesInGroup(base: string[], side: Hunk[], group: Group): string[] {
  const out: string[] = [];
  let pos = group.start;
  for (const hunk of side) {
    while (pos < hunk.start) {
      out.push(base[pos++]);
    }
    for (const line of hunk.lines) out.push(line);
    pos = hunk.end;
  }
  while (pos < group.end) out.push(base[pos++]);
  return out;
}

function sameLines(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/** Never throws. */
export function mergeNoteText(base: string, ours: string, theirs: string): MergeOutcome {
  try {
    return mergeNoteTextChecked(base, ours, theirs);
  } catch {
    return { ok: false, reason: "internal" };
  }
}

function mergeNoteTextChecked(base: string, ours: string, theirs: string): MergeOutcome {
  // Caps first: more than MERGE_MAX_LINES lines in any of the three is too-complex at once.
  if (
    countNewlines(base) > MERGE_MAX_LINES ||
    countNewlines(ours) > MERGE_MAX_LINES ||
    countNewlines(theirs) > MERGE_MAX_LINES
  ) {
    return { ok: false, reason: "too-complex" };
  }

  const baseLineArr = base.split("\n");
  const oursLineArr = ours.split("\n");
  const theirsLineArr = theirs.split("\n");
  const baseCount = findCountLine(base, baseLineArr);
  const oursCount = findCountLine(ours, oursLineArr);
  const theirsCount = findCountLine(theirs, theirsLineArr);
  if (baseCount === null || oursCount === null || theirsCount === null) {
    return { ok: false, reason: "conflict" };
  }

  if (ours === base) return { ok: true, kind: "theirs", text: theirs };
  if (theirs === base) return { ok: true, kind: "ours", text: ours };

  const budget = new Budget();
  const baseLines = withPlaceholder(baseLineArr, baseCount);
  const oursLines = withPlaceholder(oursLineArr, oursCount);
  const theirsLines = withPlaceholder(theirsLineArr, theirsCount);

  const oursHunks = computeHunks(baseLines, oursLines, budget);
  if (oursHunks === null) return { ok: false, reason: "too-complex" };
  const theirsHunks = computeHunks(baseLines, theirsLines, budget);
  if (theirsHunks === null) return { ok: false, reason: "too-complex" };

  // Walk the base from the top; hunks that meet join into one group.
  const all: { side: "ours" | "theirs"; hunk: Hunk }[] = [];
  for (const hunk of oursHunks) all.push({ side: "ours", hunk });
  for (const hunk of theirsHunks) all.push({ side: "theirs", hunk });
  all.sort((x, y) => x.hunk.start - y.hunk.start || x.hunk.end - y.hunk.end);

  const merged: string[] = [];
  let at = 0;
  let i = 0;
  while (i < all.length) {
    const group: Group = { start: all[i].hunk.start, end: all[i].hunk.end, ours: [], theirs: [] };
    (all[i].side === "ours" ? group.ours : group.theirs).push(all[i].hunk);
    i++;
    while (i < all.length && all[i].hunk.start <= group.end) {
      group.end = Math.max(group.end, all[i].hunk.end);
      (all[i].side === "ours" ? group.ours : group.theirs).push(all[i].hunk);
      i++;
    }
    while (at < group.start) {
      merged.push(baseLines[at++]);
    }
    if (group.ours.length === 0 && group.theirs.length === 0) return { ok: false, reason: "internal" };
    if (group.theirs.length === 0) {
      for (const line of sideLinesInGroup(baseLines, group.ours, group)) merged.push(line);
    } else if (group.ours.length === 0) {
      for (const line of sideLinesInGroup(baseLines, group.theirs, group)) merged.push(line);
    } else {
      const oursLinesInGroup = sideLinesInGroup(baseLines, group.ours, group);
      const theirsLinesInGroup = sideLinesInGroup(baseLines, group.theirs, group);
      if (!sameLines(oursLinesInGroup, theirsLinesInGroup)) {
        return { ok: false, reason: "conflict" };
      }
      for (const line of oursLinesInGroup) merged.push(line);
    }
    at = group.end;
  }
  while (at < baseLines.length) {
    merged.push(baseLines[at++]);
  }

  // The placeholder line becomes the new save count: the higher of the two counts plus one.
  const placeholderAt = merged.indexOf(PLACEHOLDER);
  if (placeholderAt === -1) return { ok: false, reason: "internal" };
  const saveCount = Math.max(oursCount.value, theirsCount.value) + 1;
  if (saveCount > MAX_SAVE_COUNT) return { ok: false, reason: "conflict" };
  merged[placeholderAt] = `dx-save-count: ${saveCount}`;
  return { ok: true, kind: "merged", text: merged.join("\n"), saveCount };
}
