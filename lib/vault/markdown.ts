/**
 * The Markdown tree a client renders with — CommonMark with GFM
 * (remark-parse + remark-gfm, the packages the app renders notes with).
 * Links and body tags are found in this tree.
 * Spec: docs/vault-item-format.md sections 6 and 7.
 */

import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import type { Node, Root, Text } from "mdast";

const parser = unified().use(remarkParse).use(remarkGfm);

export function parseMarkdownTree(text: string): Root {
  return parser.parse(text) as Root;
}

export interface TextSlice {
  value: string;
  /** Offset of the first character in the parsed text (UTF-16 code units). */
  start: number;
  /** Offset one past the last character. */
  end: number;
}

/** The text nodes of the tree, in document order, with their source offsets. */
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
