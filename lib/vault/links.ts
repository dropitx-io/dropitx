/**
 * Links.
 * Spec: docs/vault-item-format.md section 7 — wikilinks in the Markdown tree
 * the app renders, their target/label/part, the embed flag, and the five
 * resolution steps against the live notes.
 */

import { foldCase } from "./fold.ts";
import { parseMarkdownTree, textNodes } from "./markdown.ts";
import { trimWhitespace } from "./unicode.ts";

export const MAX_TARGET_CODE_POINTS = 1024;
export const MAX_LINKS = 1000;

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

/** The links of a body, found in the same Markdown tree the app renders. */
export function findLinks(body: string): Link[] {
  const links: Link[] = [];
  for (const slice of textNodes(parseMarkdownTree(body))) {
    const text = body.slice(slice.start, slice.end);
    let scan = 0;
    while (scan < text.length && links.length < MAX_LINKS) {
      const open = text.indexOf("[[", scan);
      if (open === -1) break;
      const at = slice.start + open;
      scan = open + 2;
      if (backslashesBefore(body, at) % 2 === 1) continue;
      const close = text.indexOf("]]", open + 2);
      if (close === -1) continue;
      const inner = text.slice(open + 2, close);
      if ([...inner].length > MAX_TARGET_CODE_POINTS) continue;
      const embed = at > 0 && body[at - 1] === "!";
      links.push(parseLink(inner, embed, at, slice.start + close + 2));
    }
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

function parseLink(inner: string, embed: boolean, start: number, end: number): Link {
  const split = indexOfTypeOrHash(inner);
  const targetPart = split === -1 ? inner : inner.slice(0, split);
  let label: string | null = null;
  let part: string | null = null;
  if (split !== -1) {
    const rest = inner.slice(split + 1);
    if (inner[split] === "|") {
      label = rest;
    } else {
      const pipe = rest.indexOf("|");
      if (pipe === -1) {
        part = rest;
      } else {
        part = rest.slice(0, pipe);
        label = rest.slice(pipe + 1);
      }
    }
  }
  let target = trimWhitespace(targetPart);
  if (target.endsWith(".md")) target = target.slice(0, -3);
  return { target, label, part, embed, start, end };
}

function indexOfTypeOrHash(inner: string): number {
  const pipe = inner.indexOf("|");
  const hash = inner.indexOf("#");
  if (pipe === -1) return hash;
  if (hash === -1) return pipe;
  return Math.min(pipe, hash);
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
  let wanted = trimWhitespace(target);
  if (wanted.endsWith(".md")) wanted = wanted.slice(0, -3);
  let matches = livePaths.filter((path) => withoutMd(path) === wanted);
  const step = firstMatch(matches);
  if (matches.length > 0) return step;

  const foldedTarget = foldCase(wanted.normalize("NFC"));
  matches = livePaths.filter((path) => foldedStem(path) === foldedTarget);
  if (matches.length > 0) return firstMatch(matches);

  if (!target.includes("/")) {
    matches = livePaths.filter((path) => {
      const stem = withoutMd(path).split("/").pop() as string;
      return stem === target;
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
