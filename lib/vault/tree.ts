/**
 * The folder tree of a vault, built from the paths of its note views. Pure:
 * nothing is mutated — the input array and its notes come out unchanged.
 */

import { foldCase } from "./fold.ts";
import { splitPath, stemName } from "./path.ts";
import type { NoteView } from "./read.ts";

export interface FolderNode {
  name: string;
  path: string;
  folders: FolderNode[];
  notes: NoteView[];
}

/** foldCase first, then the name itself in raw code point order; a tie keeps the order it came in. */
function byFoldedName(a: string, b: string): number {
  const aFolded = foldCase(a);
  const bFolded = foldCase(b);
  if (aFolded !== bFolded) return aFolded < bFolded ? -1 : 1;
  if (a !== b) return a < b ? -1 : 1;
  return 0;
}

export function buildFolderTree(notes: readonly NoteView[]): FolderNode {
  const root: FolderNode = { name: "", path: "", folders: [], notes: [] };
  const foldersByPath = new Map<string, FolderNode>();

  const folderAt = (parts: string[]): FolderNode => {
    const path = parts.join("/");
    const known = foldersByPath.get(path);
    if (known !== undefined) return known;
    const node: FolderNode = { name: parts[parts.length - 1], path, folders: [], notes: [] };
    foldersByPath.set(path, node);
    const parent = parts.length === 1 ? root : folderAt(parts.slice(0, -1));
    parent.folders.push(node);
    return node;
  };

  for (const note of notes) {
    if (note.path === null) continue;
    const parts = splitPath(note.path);
    if (parts.length === 1) root.notes.push(note);
    else folderAt(parts.slice(0, -1)).notes.push(note);
  }

  const sortNode = (node: FolderNode): void => {
    node.folders.sort((a, b) => byFoldedName(a.name, b.name));
    node.notes.sort((a, b) => byFoldedName(stemName(a.path as string), stemName(b.path as string)));
    for (const folder of node.folders) sortNode(folder);
  };
  sortNode(root);
  return root;
}

/** The notes of a folder and of every folder inside it; an empty folder is 0. */
export function countNotes(node: FolderNode): number {
  let total = node.notes.length;
  for (const folder of node.folders) total += countNotes(folder);
  return total;
}

/** Those notes themselves: the folder's own first, then each folder inside it. */
export function notesIn(node: FolderNode): NoteView[] {
  return [...node.notes, ...node.folders.flatMap(notesIn)];
}
