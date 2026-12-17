/**
 * Reading a note.
 * Spec: docs/vault-item-format.md section 8 — open the text, show what is
 * wrong, change nothing; and section 9 for the save count form.
 */

import { decodeNoteText, splitNoteText } from "./text.ts";
import {
  modelValue,
  readFrontMatter,
} from "./frontmatter.ts";
import type { FrontMatterModel, FrontMatterProblem, FrontMatterValue } from "./frontmatter.ts";
import { isValidPath, pathMeetsRule7, prepareRule7Index, samePath, stemName, unsortedPath } from "./path.ts";
import { isValidTag } from "./tags.ts";
import { parseSaveCount } from "./savecount.ts";
import { hasForbiddenPathChar, hasWhitespaceEnds } from "./unicode.ts";

export type NoteProblem =
  | "no-front-matter"
  | "front-matter-unreadable"
  | "path-invalid"
  | "path-rule7"
  | "duplicate-path"
  | "meta-path-mismatch"
  | "save-count-invalid"
  | "title-invalid"
  | "tag-invalid"
  | "internal-error";

/** The problems that make a client mark a note (section 8, rows 1 to 7). */
const MARKING: ReadonlySet<NoteProblem> = new Set([
  "no-front-matter",
  "front-matter-unreadable",
  "path-invalid",
  "path-rule7",
  "duplicate-path",
  "meta-path-mismatch",
  "save-count-invalid",
  "internal-error",
]);

export interface NoteReadOptions {
  /** The paths of the live notes, for rule 7 of section 5 and duplicate paths. */
  livePaths?: readonly string[];
  /** The note's path from the decrypted container meta (section 3). */
  metaName?: string;
}

export type NoteRead =
  | {
    ok: true;
    body: string;
    frontMatter: FrontMatterModel | null;
    shownPath: string;
    title: string;
    problems: NoteProblem[];
    marked: boolean;
    unreadable: { code: FrontMatterProblem; line?: number; column?: number } | null;
    saveCount: { ok: true; value: number } | { ok: false } | null;
  }
  | { ok: false; code: "utf8" };

/** A title: at most 255 code points, one line, trimmed, nothing rule 3 forbids (section 6). */
export function isValidTitle(title: string): boolean {
  if (typeof title !== "string" || title.length === 0) return false;
  if (title.includes("\n") || title.includes("\r")) return false;
  if ([...title].length > 255) return false;
  if (hasWhitespaceEnds(title)) return false;
  if (hasForbiddenPathChar(title)) return false;
  return true;
}

function titleFallback(title: FrontMatterValue | undefined): string | null {
  if (title !== undefined && title.kind === "string" && isValidTitle(title.value)) return title.value;
  return null;
}

/** Read a note's text with its id; reports the body, the model, the problems and the shown path. Never throws. */
export function readNote(bytes: Uint8Array, id: string, options: NoteReadOptions = {}): NoteRead {
  try {
    return readNoteChecked(bytes, id, options);
  } catch {
    return finish("", null, unsortedPath(id), ["internal-error"], null, null, null);
  }
}

function readNoteChecked(bytes: Uint8Array, id: string, options: NoteReadOptions): NoteRead {
  const decoded = decodeNoteText(bytes);
  if (!decoded.ok) return { ok: false, code: "utf8" };
  const text = decoded.text;
  const split = splitNoteText(text);
  const problems: NoteProblem[] = [];
  const livePaths = options.livePaths;
  const metaName = options.metaName;

  if (split.block === null) {
    if (split.problem === "fm-no-end") {
      problems.push("front-matter-unreadable");
      return finish(text, null, unsortedPath(id), problems, null, null, null);
    }
    problems.push("no-front-matter");
    return finish(text, null, unsortedPath(id), problems, null, null, null);
  }

  const read = readFrontMatter(split.block);
  if (!read.ok) {
    problems.push("front-matter-unreadable");
    return finish(split.body, null, unsortedPath(id), problems, { code: read.code, line: read.line, column: read.column }, null, null);
  }

  const model = read.model;
  const pathValue = modelValue(model, "path");
  let shownPath: string;
  let fmPath: string | null = null;
  if (pathValue !== undefined && pathValue.kind === "string") {
    fmPath = pathValue.value;
    const validity = isValidPath(fmPath);
    if (validity.valid) {
      shownPath = fmPath;
      if (livePaths) {
        const rule7 = prepareRule7Index(livePaths);
        if (!pathMeetsRule7(shownPath, rule7)) problems.push("path-rule7");
        if (livePaths.filter((live) => samePath(live, shownPath)).length > 1) {
          problems.push("duplicate-path");
        }
      }
    } else {
      problems.push("path-invalid");
      shownPath = unsortedPath(id);
    }
  } else {
    problems.push("path-invalid");
    shownPath = unsortedPath(id);
  }
  if (metaName !== undefined && metaName !== fmPath) problems.push("meta-path-mismatch");

  const saveCountRaw = read.rawScalars.get("dx-save-count");
  let saveCount: { ok: true; value: number } | { ok: false } | null = null;
  if (saveCountRaw === undefined) {
    saveCount = { ok: false };
    problems.push("save-count-invalid");
  } else {
    const parsed = parseSaveCount(saveCountRaw);
    saveCount = parsed.ok ? { ok: true, value: parsed.value } : { ok: false };
    if (!parsed.ok) problems.push("save-count-invalid");
  }

  const titleValue = modelValue(model, "title");
  const fallback = titleFallback(titleValue);
  const title = fallback ?? stemName(shownPath);
  if (fallback === null && titleValue !== undefined) problems.push("title-invalid");

  const tagsValue = modelValue(model, "tags");
  if (tagsValue !== undefined && tagsAreDropped(tagsValue)) problems.push("tag-invalid");

  return finish(split.body, model, shownPath, problems, null, title, saveCount);
}

function tagsAreDropped(value: FrontMatterValue): boolean {
  const candidates = value.kind === "list" ? value.items : [value];
  for (const candidate of candidates) {
    if (candidate.kind !== "string") return true;
    if (!isValidTag(candidate.value).valid) return true;
  }
  return false;
}

function finish(
  body: string,
  frontMatter: FrontMatterModel | null,
  shownPath: string,
  problems: NoteProblem[],
  unreadable: { code: FrontMatterProblem; line?: number; column?: number } | null,
  title: string | null,
  saveCount: { ok: true; value: number } | { ok: false } | null,
): NoteRead {
  return {
    ok: true,
    body,
    frontMatter,
    shownPath,
    title: title ?? stemName(shownPath),
    problems,
    marked: problems.some((problem) => MARKING.has(problem)),
    unreadable,
    saveCount,
  };
}
