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
import { foldCase } from "./fold.ts";
import { isValidPath, pathMeetsRule7, prepareRule7Index, stemName, unsortedPath } from "./path.ts";
import type { PreparedRule7 } from "./path.ts";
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
  | "property-key-too-long"
  | "internal-error";

/** The problems that make a client mark a note (section 8). */
const MARKING: ReadonlySet<NoteProblem> = new Set([
  "no-front-matter",
  "front-matter-unreadable",
  "path-invalid",
  "path-rule7",
  "duplicate-path",
  "meta-path-mismatch",
  "save-count-invalid",
  "property-key-too-long",
  "internal-error",
]);

export interface NoteReadOptions {
  /**
   * The paths of the live notes, for rule 7 of section 5 and duplicate
   * paths: the raw array, or the object prepareLivePaths builds once per
   * vault, which makes one readNote call O(1) in the number of live notes.
   */
  livePaths?: readonly string[] | PreparedLivePaths;
  /** The note's path from the decrypted container meta (section 3). */
  metaName?: string;
}

/** The live paths of a vault, prepared once for many readNote calls. */
export interface PreparedLivePaths {
  /** The rule 7 index: the folded live paths and the folders of live notes. */
  rule7: PreparedRule7;
  /** How many live notes each folded path holds, for the duplicate check. */
  foldedCounts: ReadonlyMap<string, number>;
}

/** Prepare the live paths of a vault once; readNote accepts the result. */
export function prepareLivePaths(livePaths: readonly string[]): PreparedLivePaths {
  const foldedCounts = new Map<string, number>();
  for (const livePath of livePaths) {
    const folded = foldCase(livePath.normalize("NFC"));
    foldedCounts.set(folded, (foldedCounts.get(folded) ?? 0) + 1);
  }
  return { rule7: prepareRule7Index(livePaths), foldedCounts };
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
        const prepared = "rule7" in livePaths ? livePaths : prepareLivePaths(livePaths);
        if (!pathMeetsRule7(shownPath, prepared.rule7)) problems.push("path-rule7");
        const folded = foldCase(shownPath.normalize("NFC"));
        if ((prepared.foldedCounts.get(folded) ?? 0) > 1) {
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

  if (propertyKeyTooLong(model)) problems.push("property-key-too-long");

  return finish(split.body, model, shownPath, problems, null, title, saveCount);
}

/** Section 6: a user property key is at most 200 code points. */
const MAX_PROPERTY_KEY_CODE_POINTS = 200;

/** The keys the format itself writes (section 4); the cap does not apply to them. */
const RESERVED_FRONT_MATTER_KEYS = new Set(["path", "title", "tags"]);

function propertyKeyTooLong(model: FrontMatterModel): boolean {
  for (const entry of model.entries) {
    if (RESERVED_FRONT_MATTER_KEYS.has(entry.key) || entry.key.startsWith("dx-")) continue;
    if ([...entry.key].length > MAX_PROPERTY_KEY_CODE_POINTS) return true;
  }
  return false;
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
