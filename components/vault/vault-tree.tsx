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

interface Row {
  key: string;
  label: string;
  path: string | null;
  count: number;
  depth: number;
  folder: FolderNode | null;
}

function buildRows(root: FolderNode, expanded: ReadonlySet<string>): Row[] {
  const rows: Row[] = [{ key: ":all", label: "All notes", path: null, count: countNotes(root), depth: 0, folder: null }];
  const walk = (node: FolderNode, depth: number): void => {
    for (const folder of node.folders) {
      rows.push({ key: `:f:${folder.path}`, label: folder.name, path: folder.path, count: countNotes(folder), depth, folder });
      if (expanded.has(folder.path)) walk(folder, depth + 1);
    }
  };
  walk(root, 1);
  return rows;
}

const rowClass = (selected: boolean) =>
  cn(
    "flex w-full cursor-pointer items-center gap-2 rounded-lg pr-2 text-sm transition-colors duration-150",
    selected ? "bg-active font-medium text-foreground" : "text-muted-foreground hover:bg-active hover:text-foreground",
  );

/**
 * The folder tree: "All notes", the folders nested by `/` (each with its
 * count), and Trash after a gap — shown with its count, not a link in this
 * step. One row is in the Tab order; the arrow keys move, right opens and
 * left closes a folder, Home and End jump, Enter shows the folder.
 */
export function VaultTree({ root, trashCount, selected, onSelect }: VaultTreeProps) {
  const expanded = useMemo(() => {
    const all = new Set<string>();
    const walk = (node: FolderNode): void => {
      for (const folder of node.folders) {
        all.add(folder.path);
        walk(folder);
      }
    };
    walk(root);
    return all;
  }, [root]);
  const [open, setOpen] = useState<Set<string>>(expanded);
  const rows = useMemo(() => buildRows(root, open), [root, open]);

  const focusRow = (key: string): void => {
    const node = document.querySelector<HTMLElement>(`[data-row="${CSS.escape(key)}"]`);
    node?.focus();
  };

  const select = (row: Row): void => {
    onSelect(row.path);
    if (row.folder !== null && !open.has(row.folder.path)) {
      const next = new Set(open);
      next.add(row.folder.path);
      setOpen(next);
    }
  };

  const onRowKey = (row: Row, index: number, event: React.KeyboardEvent): void => {
    if (row.folder !== null && (event.key === "ArrowRight" || event.key === "ArrowLeft")) {
      event.preventDefault();
      const isOpen = open.has(row.folder.path);
      const next = new Set(open);
      if (event.key === "ArrowRight" && !isOpen) next.add(row.folder.path);
      else if (event.key === "ArrowLeft" && isOpen) next.delete(row.folder.path);
      else return;
      setOpen(next);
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
        const isOpen = row.folder !== null && open.has(row.folder.path);
        return (
          <div
            key={row.key}
            data-row={row.key}
            role="treeitem"
            aria-selected={isSelected}
            aria-expanded={row.folder !== null ? isOpen : undefined}
            tabIndex={isSelected ? 0 : -1}
            style={{ paddingInlineStart: `${row.depth * 16 + 8}px` }}
            className={rowClass(isSelected)}
            onClick={() => select(row)}
            onKeyDown={(event) => onRowKey(row, index, event)}
          >
            {row.folder !== null ? (
              <button
                type="button"
                tabIndex={-1}
                aria-label={`${isOpen ? "Close" : "Open"} ${row.label}`}
                className="grid size-5 shrink-0 place-items-center rounded text-muted-foreground hover:text-foreground"
                onClick={(event) => {
                  event.stopPropagation();
                  const next = new Set(open);
                  if (isOpen) next.delete(row.folder?.path ?? "");
                  else next.add(row.folder?.path ?? "");
                  setOpen(next);
                }}
              >
                <ChevronRight className={cn("size-3.5 transition-transform", isOpen && "rotate-90")} strokeWidth={1.5} aria-hidden />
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
      <div role="none" className="mt-5 flex items-center gap-2 rounded-lg px-2 py-1 text-sm text-muted-foreground">
        <Trash2 className="size-4 shrink-0" strokeWidth={1.5} aria-hidden />
        <span className="min-w-0 truncate">Trash</span>
        <span className="ml-auto text-xs tabular-nums text-meta">{trashCount ?? 0}</span>
      </div>
    </div>
  );
}
