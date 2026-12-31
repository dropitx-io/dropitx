/**
 * The note text helpers the sync engine needs (contract sections 4, 5, 9).
 * The front matter key line finder is the one rule 2 of the merge describes:
 * the block is what splitNoteText finds, a line with no indent before its
 * key, the key is the text before the first `:` with spaces at its ends
 * removed and one pair of double quotes removed.
 */

import { splitNoteText } from "./text.ts";
import { modelValue, readFrontMatter, scalarText } from "./frontmatter.ts";
import { conflictCopyPath, isValidPath, unsortedPath } from "./path.ts";
import { isValidTitle } from "./note.ts";

/** CR LF and a lone CR become LF. Nothing else changes (no Unicode normalization). */
export function normalizeLineEnds(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

function unquote(value: string): string {
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    return value.slice(1, -1);
  }
  return value;
}

/** The value written after the key's colon, trimmed, one quote pair removed. */
function keyLineValue(raw: string): string {
  const colon = raw.indexOf(":");
  return unquote(raw.slice(colon + 1).trim());
}

/** The lines of the front matter block: from 1 to the second `---` line, when there is one. */
function frontMatterRange(lines: string[]): { start: number; end: number } | null {
  if (lines[0] !== "---") return null;
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i] === "---") return { start: 1, end: i };
  }
  return null;
}

interface KeyMatch {
  /** The line's index in the text's line array. */
  line: number;
  /** The raw line. */
  raw: string;
}

function matchKey(raw: string, key: string): boolean {
  const colon = raw.indexOf(":");
  if (colon === -1) return false;
  const head = raw.slice(0, colon);
  if (head.startsWith(" ") || head.startsWith("\t")) return false;
  return unquote(head.trim()) === key;
}

/** Every line of the front matter block whose key is `key`, in order. */
export function findKeyLines(text: string, key: string): KeyMatch[] {
  const lines = text.split("\n");
  const range = frontMatterRange(lines);
  if (range === null || splitNoteText(text).block === null) return [];
  const out: KeyMatch[] = [];
  for (let i = range.start; i < range.end; i += 1) {
    if (matchKey(lines[i], key)) out.push({ line: i, raw: lines[i] });
  }
  return out;
}

/** The line of a key in the front matter, or null when there is no such line. */
export function findKeyLine(text: string, key: string): KeyMatch | null {
  const all = findKeyLines(text, key);
  return all.length > 0 ? all[0] : null;
}

/** A new note: front matter with the path and `dx-save-count: 1`, then an empty body. Null for an invalid path. */
export function newNoteText(path: string): string | null {
  if (!isValidPath(path).valid) return null;
  return `---\npath: ${scalarText(path)}\ndx-save-count: 1\n---\n`;
}

/** The text with the value of the front matter `key` line replaced, at the same line. Null when the line is missing. */
function setKeyLineValue(text: string, key: string, writtenValue: string): string | null {
  const found = findKeyLine(text, key);
  if (found === null) return null;
  const lines = text.split("\n");
  lines[found.line] = `${key}: ${writtenValue}`;
  return lines.join("\n");
}

/** The text with the `dx-save-count` line's value replaced by `count`. Null when the line is missing. */
export function setSaveCountLine(text: string, count: number): string | null {
  return setKeyLineValue(text, "dx-save-count", String(count));
}

/** The text with the `path` line's value replaced by the written form of `path`. Null when the line is missing. */
export function setPathLine(text: string, path: string): string | null {
  return setKeyLineValue(text, "path", scalarText(path));
}

export interface ConflictCopyText {
  text: string;
  /** The path written in the copy. */
  path: string;
}

/**
 * A conflict copy of a note text (contract section 9): the copy's path by the
 * naming rule, the `path` line and the `dx-save-count` line rewritten, a
 * `dx-conflict-copy-of` line right after the count line in place of an older
 * one, and a valid title with ` (conflict copy)` at its end. The body is not
 * changed. Null when no copy can be named (the shown path is not valid, or
 * there is no count line).
 */
export function makeConflictCopyText(
  text: string,
  originId: string,
  now: number,
  takenPaths: readonly string[],
): ConflictCopyText | null {
  const pathLine = findKeyLine(text, "path");
  if (pathLine === null) return null;
  const shownPath = keyLineValue(pathLine.raw);
  if (!isValidPath(shownPath).valid) return null;
  const countLine = findKeyLine(text, "dx-save-count");
  if (countLine === null) return null;
  const copyPath = conflictCopyPath(shownPath, new Date(now), takenPaths);

  const lines = text.split("\n");
  lines[pathLine.line] = `path: ${scalarText(copyPath)}`;
  lines[countLine.line] = "dx-save-count: 1";
  const copyOfLine = findKeyLines(text, "dx-conflict-copy-of");
  // Remove an older copy-of line (its index shifts by none so far: it sits after the count line or before it).
  const copyOfIndices = copyOfLine.map((found) => found.line).sort((a, b) => b - a);
  let removedBeforeCount = 0;
  for (const index of copyOfIndices) {
    if (index === pathLine.line || index === countLine.line) continue;
    lines.splice(index, 1);
    if (index < countLine.line) removedBeforeCount += 1;
  }
  const insertAt = countLine.line - removedBeforeCount + 1;
  lines.splice(insertAt, 0, `dx-conflict-copy-of: ${originId}`);

  const joined = lines.join("\n");
  const titleLine = findKeyLine(joined, "title");
  let result = joined;
  if (titleLine !== null) {
    const title = keyLineValue(titleLine.raw);
    if (isValidTitle(title)) {
      const titleLines = result.split("\n");
      titleLines[titleLine.line] = `title: ${scalarText(`${title} (conflict copy)`)}`;
      result = titleLines.join("\n");
    }
  }
  return { text: result, path: copyPath };
}

/** The line a first save writes before text it could not read as front matter (contract section 8). */
const UNREAD_LINES_LINE = "# the lines below could not be read as front matter and are kept unchanged";

/**
 * Section 8's first save through a DropItX editor, as a pure text step the
 * editor runs before it calls `saveNote` or `createNote`:
 *
 * - no block at byte 0: a block with `path: Unsorted/<id>.md` opens the text;
 *   the body is not changed;
 * - a block that cannot be read: a new block with that path and the count,
 *   then the line above as the first body line, then the unreadable block
 *   unchanged, then the body (section 8's order: the line stands between the
 *   new block and the old one, so no rewrite of the front matter can drop it);
 * - a block with no end: the whole text is the body (section 4), so the new
 *   block and the line open the text the editor showed;
 * - a block that reads but holds no valid `path`: that path written in place
 *   of the old one (inserted as the first key when the line is missing);
 * - anything else: the text comes back unchanged.
 *
 * The written block carries `dx-save-count: 1`: the engine rewrites the count
 * of the version it seals, and `prepareSave` needs a valid count to parse.
 */
export function repairForFirstSave(text: string, id: string): string {
  const sorted = unsortedPath(id);
  const split = splitNoteText(text);
  if (split.problem === "fm-no-end") {
    return `---\npath: ${sorted}\ndx-save-count: 1\n---\n${UNREAD_LINES_LINE}\n${text}`;
  }
  if (split.block === null) {
    return `---\npath: ${sorted}\ndx-save-count: 1\n---\n${text}`;
  }
  const read = readFrontMatter(split.block);
  if (!read.ok) {
    return `---\npath: ${sorted}\ndx-save-count: 1\n---\n${UNREAD_LINES_LINE}\n---\n${split.block}\n---\n${split.body}`;
  }
  const value = modelValue(read.model, "path");
  if (value !== undefined && value.kind === "string" && isValidPath(value.value).valid) return text;
  const lines = text.split("\n");
  const written = `path: ${scalarText(sorted)}`;
  const found = findKeyLine(text, "path");
  if (found === null) {
    const range = frontMatterRange(lines);
    lines.splice(range === null ? 1 : range.start, 0, written);
  } else {
    lines[found.line] = written;
  }
  return lines.join("\n");
}
