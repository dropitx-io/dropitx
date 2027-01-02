"use client";

import { useMemo, useState } from "react";
import { ChevronRight, Folder, Layers, Trash2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { countNotes } from "@/lib/vault/tree";
import type { FolderNode } from "@/lib/vault/tree";

interface VaultTreeProps {
  root: FolderNode;
  trashCount: number | null;
  /** The selected folder path, or null for "All notes". */
  selected: string | null;
  onSelect(path: string | null): void;
}

/**
 * The tree's value for the trash: no note folder can select it, because a
 * path never starts with a slash.
 */
export const TRASH_FOLDER = "/trash";

interface Row {
  key: string;
  label: string;
  path: string | null;
  count: number;
  depth: number;
  folder: FolderNode | null;
}

function buildRows(root: FolderNode, closed: ReadonlySet<string>, trashCount: number | null): Row[] {
  const rows: Row[] = [{ key: ":all", label: "All notes", path: null, count: countNotes(root), depth: 0, folder: null }];
  const walk = (node: FolderNode, depth: number): void => {
    for (const folder of node.folders) {
      rows.push({ key: `:f:${folder.path}`, label: folder.name, path: folder.path, count: countNotes(folder), depth, folder });
      if (!closed.has(folder.path)) walk(folder, depth + 1);
    }
  };
  walk(root, 1);
  rows.push({ key: ":trash", label: "Trash", path: TRASH_FOLDER, count: trashCount ?? 0, depth: 0, folder: null });
  return rows;
}

const rowClass = (selected: boolean) =>
  cn(
    "flex w-full cursor-pointer items-center gap-2 rounded-lg pr-2 text-sm transition-colors duration-150",
    selected ? "bg-active font-medium text-foreground" : "text-muted-foreground hover:bg-active hover:text-foreground",
  );

/**
 * The folder tree: "All notes", the folders nested by `/` (each with its
 * count), and Trash after a gap, selectable, with its count. One row is in
 * the Tab order; the arrow keys move, right opens and left closes a folder,
 * Home and End jump, Enter shows the folder.
 */
export function VaultTree({ root, trashCount, selected, onSelect }: VaultTreeProps) {
  // Every folder is open by default (round 1, F9): the state holds the
  // closed ones, so a folder that arrives by a later sync starts open.
  const [closed, setClosed] = useState<Set<string>>(new Set());
  const rows = useMemo(() => buildRows(root, closed, trashCount), [root, closed, trashCount]);
  const isOpen = (path: string): boolean => !closed.has(path);

  const focusRow = (key: string): void => {
    const node = document.querySelector<HTMLElement>(`[data-row="${CSS.escape(key)}"]`);
    node?.focus();
  };

  const select = (row: Row): void => {
    onSelect(row.path);
  };

  const onRowKey = (row: Row, index: number, event: React.KeyboardEvent): void => {
    if (row.folder !== null && (event.key === "ArrowRight" || event.key === "ArrowLeft")) {
      event.preventDefault();
      const open = !closed.has(row.folder.path);
      const next = new Set(closed);
      if (event.key === "ArrowRight" && !open) next.delete(row.folder.path);
      else if (event.key === "ArrowLeft" && open) next.add(row.folder.path);
      else return;
      setClosed(next);
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const next = rows[index + (event.key === "ArrowDown" ? 1 : -1)];
      if (next === undefined) return;
      select(next);
      focusRow(next.key);
    } else if (event.key === "Home" || event.key === "End") {
      event.preventDefault();
      const next = event.key === "Home" ? rows[0] : rows[rows.length - 1];
      if (next === undefined) return;
      select(next);
      focusRow(next.key);
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      select(row);
    }
  };

  return (
    <div role="tree" aria-label="Folders" className="grid gap-0.5">
      {rows.map((row, index) => {
        const isSelected = selected === row.path;
        const open = row.folder !== null && isOpen(row.folder.path);
        const isTrash = row.key === ":trash";
        return (
          <div
            key={row.key}
            data-row={row.key}
            className={isTrash ? cn(rowClass(isSelected), "mt-5") : rowClass(isSelected)}
            role="treeitem"
            aria-selected={isSelected}
            aria-expanded={row.folder !== null ? open : undefined}
            tabIndex={isSelected ? 0 : -1}
            style={{ paddingInlineStart: `${row.depth * 16 + 8}px` }}
            onClick={() => select(row)}
            onKeyDown={(event) => onRowKey(row, index, event)}
          >
            {isTrash ? (
              <span className="grid size-5 shrink-0 place-items-center">
                <Trash2 className="size-4 text-muted-foreground" strokeWidth={1.5} aria-hidden />
              </span>
            ) : row.folder !== null ? (
              <button
                type="button"
                tabIndex={-1}
                aria-label={`${open ? "Close" : "Open"} ${row.label}`}
                className="grid size-5 shrink-0 place-items-center rounded text-muted-foreground hover:text-foreground"
                onClick={(event) => {
                  event.stopPropagation();
                  const path = row.folder?.path ?? "";
                  const next = new Set(closed);
                  if (open) next.add(path);
                  else next.delete(path);
                  setClosed(next);
                }}
              >
                <ChevronRight className={cn("size-3.5 transition-transform", open && "rotate-90")} strokeWidth={1.5} aria-hidden />
              </button>
            ) : (
              <span className="grid size-5 shrink-0 place-items-center">
                <Layers className="size-4 text-muted-foreground" strokeWidth={1.5} aria-hidden />
              </span>
            )}
            {row.folder !== null && <Folder className="size-4 shrink-0 text-muted-foreground" strokeWidth={1.5} aria-hidden />}
            <span className="min-w-0 truncate">{row.label}</span>
            <span className="ml-auto text-xs tabular-nums text-meta">{row.count}</span>
          </div>
        );
      })}
    </div>
  );
}
