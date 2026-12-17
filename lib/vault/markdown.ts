/**
 * The Markdown tree the viewer renders with — remark-parse + remark-gfm, the
 * packages the app renders notes with.
 *
 * This parser is NOT for the link and tag index: the index uses the linear
 * scan in text-scan.ts (docs/vault-item-format.md section 7, rule 13 of
 * section 11). The parser has three measured hazards, so
 * parseMarkdownTree never runs unbounded and never throws:
 *
 * - Table rows: a 128 KiB body of `|---|---|` lines parses in 6.8 s
 *   (micromark 4.0.2, measured on this machine).
 * - Nested block quotes: a 64 KiB body of `> ` lines makes the parser throw
 *   RangeError: Maximum call stack size exceeded.
 * - Bracket-heavy bodies: micromark resolves links in time quadratic in the
 *   bracket count (64 KiB of "[[ ]" = 2.8 s, 256 KiB = 26 s), and any parse
 *   costs about 0.5-1 µs per character (1 MiB of prose = 557 ms).
 *
 * treeFeasible screens for the cheap cases; anything else, and any throw, is
 * reported as "not renderable as Markdown".
 */

import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import type { Node, Root, Text } from "mdast";

const parser = unified().use(remarkParse).use(remarkGfm);

/** A body over this size is not parsed. */
export const TREE_MAX_LENGTH = 131072;

/** A body with more `[` or `]` than this is not parsed. */
export const TREE_MAX_BRACKETS = 2000;

/** True when the parser is expected to handle this body quickly. */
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

export type MarkdownParse =
  | { ok: true; tree: Root }
  | { ok: false; code: "not-renderable" };

/** Parse a note body for the viewer; never throws, never runs unbounded. */
export function parseMarkdownTree(text: string): MarkdownParse {
  if (!treeFeasible(text)) return { ok: false, code: "not-renderable" };
  try {
    return { ok: true, tree: parser.parse(text) as Root };
  } catch {
    return { ok: false, code: "not-renderable" };
  }
}

export interface TextSlice {
  value: string;
  /** Offset of the first character in the parsed text (UTF-16 code units). */
  start: number;
  /** Offset one past the last character. */
  end: number;
}

/** The text nodes of a tree, in document order, with their source offsets. */
export function textNodes(tree: Root): TextSlice[] {
  const out: TextSlice[] = [];
  const visit = (node: Node): void => {
    if (node.type === "text") {
      const text = node as Text;
      const offset = text.position?.start.offset;
      const end = text.position?.end.offset;
      if (offset !== undefined && end !== undefined) {
        out.push({ value: text.value, start: offset, end });
      }
      return;
    }
    const children = (node as { children?: Node[] }).children;
    if (children) for (const child of children) visit(child);
  };
  visit(tree);
  return out;
}
