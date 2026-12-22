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
 * The rule 7 index of a vault, prepared once for many checks: an import
 * checks 10,000 paths against 50,000 live notes, so one check is O(1)
 * against the index instead of a scan of the array. `live` holds the folded
 * live paths; `folders` holds the folded proper prefixes of the live paths —
 * every folder that holds a live note, at any depth.
 */
export interface PreparedRule7 {
  live: ReadonlySet<string>;
  folders: ReadonlySet<string>;
}

export function prepareRule7Index(livePaths: readonly string[]): PreparedRule7 {
  const live = new Set<string>();
  const folders = new Set<string>();
  for (const livePath of livePaths) {
    const folded = foldCase(livePath.normalize("NFC"));
    live.add(folded);
    const segments = folded.split("/");
    for (let k = 1; k < segments.length; k += 1) {
      folders.add(segments.slice(0, k).join("/"));
    }
  }
  return { live, folders };
}

export function isLivePath(path: string, index: readonly string[] | PreparedRule7): boolean {
  const prepared = "live" in index ? index : prepareRule7Index(index);
  return prepared.live.has(foldCase(path.normalize("NFC")));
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
 * Rule 7 of section 5: no folder of the path is a live note, and no live
 * note is in a folder of the path — a note is never a file and a folder at
 * once. Formally: false when a proper prefix of the path folds onto a live
 * note, or the path itself folds onto a folder of a live note. A note's own
 * path is neither, so a vault read with all live paths flags nothing.
 * `index` may be a prepared index from prepareRule7Index.
 */
export function pathMeetsRule7(path: string, index: readonly string[] | PreparedRule7): boolean {
  const prepared = "live" in index ? index : prepareRule7Index(index);
  const folded = foldCase(path.normalize("NFC"));
  const segments = folded.split("/");
  for (let k = 1; k < segments.length; k += 1) {
    if (prepared.live.has(segments.slice(0, k).join("/"))) return false;
  }
  return !prepared.folders.has(folded);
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
