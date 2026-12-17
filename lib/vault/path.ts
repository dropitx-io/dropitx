/**
 * Paths.
 * Spec: docs/vault-item-format.md section 5 (rules 1 to 7, case and
 * normalization), section 8 (the shown path) and section 9 (conflict copies).
 */

import { foldCase } from "./fold.ts";
import {
  hasForbiddenPathChar,
  hasWhitespaceEnds,
  isNfc,
  isWindowsReservedChar,
} from "./unicode.ts";

export type PathValidity =
  | { valid: true }
  | { valid: false; rule: 1 | 2 | 3 | 4 | 5 | 6; code: string };

const MD_SUFFIX = ".md";

/** Windows refuses these file names; the stem before the first dot counts too (rule 5). */
const WINDOWS_DEVICE_NAMES = new Set([
  "con", "prn", "aux", "nul",
  "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8", "com9",
  "com\u00b9", "com\u00b2", "com\u00b3",
  "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9",
  "lpt\u00b9", "lpt\u00b2", "lpt\u00b3",
]);

function isWindowsDeviceName(name: string): boolean {
  const lower = name.toLowerCase();
  if (WINDOWS_DEVICE_NAMES.has(lower)) return true;
  const dot = lower.indexOf(".");
  return dot > 0 && WINDOWS_DEVICE_NAMES.has(lower.slice(0, dot));
}

/** A path is valid by rules 1 to 6 of section 5; rule 7 needs the live notes and is separate. */
export function isValidPath(path: string): PathValidity {
  if (path.length === 0) return { valid: false, rule: 1, code: "empty" };
  if (path.startsWith("/")) return { valid: false, rule: 1, code: "leading-slash" };
  if (path.endsWith("/")) return { valid: false, rule: 1, code: "trailing-slash" };
  const segments = splitPath(path);
  if (segments.some((s) => s.length === 0)) return { valid: false, rule: 1, code: "empty-segment" };

  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    if (!isNfc(segment)) return { valid: false, rule: 2, code: "not-nfc" };
    const bytes = new TextEncoder().encode(segment).byteLength;
    if (bytes < 1 || bytes > 255) return { valid: false, rule: 2, code: "segment-bytes" };
    if (hasWhitespaceEnds(segment)) return { valid: false, rule: 2, code: "edge-whitespace" };
    if (segment.startsWith(".")) return { valid: false, rule: 2, code: "dot-start" };
    for (const ch of segment) {
      if (hasForbiddenPathChar(ch)) {
        return { valid: false, rule: 3, code: "forbidden-char" };
      }
      if (isWindowsReservedChar(ch)) return { valid: false, rule: 4, code: "windows-char" };
    }
  }

  const last = segments[segments.length - 1];
  if (!last.endsWith(MD_SUFFIX)) return { valid: false, rule: 5, code: "extension" };
  const name = last.slice(0, -MD_SUFFIX.length);
  if (name.length === 0) return { valid: false, rule: 5, code: "extension" };
  if (isWindowsDeviceName(name)) return { valid: false, rule: 5, code: "device-name" };

  if (codePoints(path) > 1024) return { valid: false, rule: 6, code: "too-many-code-points" };
  return { valid: true };
}

export function codePoints(text: string): number {
  return [...text].length;
}

export function splitPath(path: string): string[] {
  return path.split("/");
}

/** The path without its last segment; "" for a note at the root. */
export function parentPath(path: string): string {
  const segments = splitPath(path);
  segments.pop();
  return segments.join("/");
}

/** The last segment of a path. */
export function baseName(path: string): string {
  const segments = splitPath(path);
  return segments[segments.length - 1];
}

/** The last segment without its `.md` — a note's default title (section 6). */
export function stemName(path: string): string {
  const name = baseName(path);
  return name.endsWith(MD_SUFFIX) ? name.slice(0, -MD_SUFFIX.length) : name;
}

/** Each segment put in NFC, to run before a client creates or imports a path (section 5). */
export function nfcPath(path: string): string {
  return splitPath(path)
    .map((segment) => segment.normalize("NFC"))
    .join("/");
}

/** Two paths are the same path after NFC and full case folding (section 5). */
export function samePath(a: string, b: string): boolean {
  return foldCase(a.normalize("NFC")) === foldCase(b.normalize("NFC"));
}

/**
 * The folded live paths, prepared once for many rule 7 checks: an import
 * checks 10,000 paths against 50,000 live notes, so one check is O(1)
 * against the index instead of a scan of the array.
 */
export function prepareRule7Index(livePaths: readonly string[]): ReadonlySet<string> {
  return new Set(livePaths.map((livePath) => foldCase(livePath.normalize("NFC"))));
}

/** The folded taken paths, prepared once for many free-path searches. */
export function prepareTakenPaths(taken: readonly string[]): ReadonlySet<string> {
  return new Set(taken.map((takenPath) => foldCase(takenPath.normalize("NFC"))));
}

function hasFolded(taken: readonly string[] | ReadonlySet<string>, candidate: string): boolean {
  if (Array.isArray(taken)) return taken.some((takenPath) => samePath(candidate, takenPath));
  return (taken as ReadonlySet<string>).has(foldCase(candidate.normalize("NFC")));
}

/**
 * Rule 7 of section 5: the path is no live note's path, and no segment of it
 * folds equal to a live note's path — a note is never a file and a folder at
 * once, and never the same path as a live note (section 5, "Case and
 * normalization"). `livePaths` may be a prepared index from
 * prepareRule7Index.
 */
export function pathMeetsRule7(path: string, livePaths: readonly string[] | ReadonlySet<string>): boolean {
  const index: ReadonlySet<string> = Array.isArray(livePaths)
    ? prepareRule7Index(livePaths)
    : (livePaths as ReadonlySet<string>);
  if (index.has(foldCase(path.normalize("NFC")))) return false;
  return !splitPath(path).some((segment) => index.has(foldCase(segment.normalize("NFC"))));
}

function withStemSuffix(path: string, suffix: string): string {
  const segments = splitPath(path);
  const last = segments[segments.length - 1];
  const stem = last.endsWith(MD_SUFFIX) ? last.slice(0, -MD_SUFFIX.length) : last;
  segments[segments.length - 1] = stem + suffix + MD_SUFFIX;
  return segments.join("/");
}

/**
 * The first path of this shape that no taken path folds equal to:
 * the path itself, then ` 2`, ` 3`, ... before `.md` (sections 8 and 10).
 * `taken` may be a prepared set from prepareTakenPaths.
 */
export function nextFreePath(path: string, taken: readonly string[] | ReadonlySet<string>): string {
  for (let n = 1; ; n += 1) {
    const candidate = n === 1 ? path : withStemSuffix(path, ` ${n}`);
    if (!hasFolded(taken, candidate)) return candidate;
  }
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

/**
 * The conflict copy path of section 9: ` (conflict copy <date> <time> UTC)`
 * inserted before `.md`, read from the copying device's clock at that moment.
 * When that path is taken, ` 2`, ` 3` and so on go after `UTC`.
 * `taken` may be a prepared set from prepareTakenPaths.
 */
export function conflictCopyPath(
  path: string,
  date: Date,
  taken: readonly string[] | ReadonlySet<string> = [],
): string {
  const stamp = `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}`
    + ` ${pad2(date.getUTCHours())}${pad2(date.getUTCMinutes())}${pad2(date.getUTCSeconds())} UTC`;
  for (let n = 1; ; n += 1) {
    const suffix = n === 1 ? ` (conflict copy ${stamp})` : ` (conflict copy ${stamp} ${n})`;
    const candidate = withStemSuffix(path, suffix);
    if (!hasFolded(taken, candidate)) return candidate;
  }
}

/** The path a note without a usable path is shown under (section 8). */
export function unsortedPath(id: string): string {
  return `Unsorted/${id}.md`;
}
