/**
 * The Markdown parse of a note body, made to run in a worker (the parse of
 * some bodies takes seconds or more memory than a tab has). The result is the
 * HTML tree that react-markdown would build itself, and only when it is small
 * enough for the page to draw without stopping.
 */

import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import remarkRehype from "remark-rehype";
import type { Root } from "hast";

/** Table cells a body may ask for; more is refused before the parse. */
export const NOTE_MAX_TABLE_CELLS = 30_000;
/** Nodes of the finished tree. */
export const NOTE_MAX_NODES = 30_000;
/** Nodes inside one another. */
export const NOTE_MAX_DEPTH = 250;
/** Characters of all texts and attributes (one long link used many times is copied each time). */
export const NOTE_MAX_CHARS = 500_000;

/** Nothing but quote and list markers and what a table's delimiter row is made of. */
const DELIMITER_ROW = /^[ \t>+*\d.)|:-]*$/;

/**
 * At least as many table cells as the body can make: every short row is filled
 * to the width of the delimiter row, so the cost is columns times rows.
 */
export function estimateTableCells(body: string): number {
  let cells = 0;
  let columns = 0;
  for (const line of body.split(/\r\n?|\n/)) {
    if (/^[ \t>]*$/.test(line)) {
      columns = 0;
      continue;
    }
    if (DELIMITER_ROW.test(line) && line.includes("-")) {
      const wide = line.includes("|") ? (line.match(/-+/g)?.length ?? 1) : 1;
      columns = Math.max(columns, wide);
    }
    cells += columns;
  }
  return cells;
}

interface TreeNode {
  value?: unknown;
  properties?: Record<string, unknown>;
  children?: TreeNode[];
  position?: unknown;
}

/** True while the tree is inside the three limits. Drops the source positions, which the page does not use. */
function fits(root: TreeNode): boolean {
  const open: [TreeNode, number][] = [[root, 0]];
  let nodes = 0;
  let chars = 0;
  for (let next = open.pop(); next !== undefined; next = open.pop()) {
    const [node, depth] = next;
    delete node.position;
    nodes += 1;
    if (typeof node.value === "string") chars += node.value.length;
    for (const value of Object.values(node.properties ?? {})) chars += String(value).length;
    if (nodes > NOTE_MAX_NODES || depth > NOTE_MAX_DEPTH || chars > NOTE_MAX_CHARS) return false;
    for (const child of node.children ?? []) open.push([child, depth + 1]);
  }
  return true;
}

/**
 * The tree of a body, or null when it is past a limit or the parser throws.
 * No error leaves this function: its message could quote the note.
 */
export function noteTree(body: string): Root | null {
  try {
    if (estimateTableCells(body) > NOTE_MAX_TABLE_CELLS) return null;
    // As react-markdown builds it, so the page draws what it drew before.
    const processor = unified().use(remarkParse).use(remarkGfm).use(remarkRehype, { allowDangerousHtml: true });
    const tree = processor.runSync(processor.parse(body), body) as Root;
    return fits(tree as TreeNode) ? tree : null;
  } catch {
    return null;
  }
}
