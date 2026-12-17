/**
 * Full case folding for paths and tags.
 * Spec: docs/vault-item-format.md section 5, "Case and normalization" —
 * Unicode CaseFolding.txt statuses C and F, as Python's str.casefold().
 * The generated table (scripts/generate-vault-fold-table.py, made from a
 * named Unicode version) is the reference for both code bases: every code
 * point whose fold or lower differs from itself is listed, and every code
 * point not listed folds to itself — no engine-specific lower casing here.
 */

import { FOLD_TABLE } from "./fold-table.generated.ts";

const FOLDS = new Map(Object.entries(FOLD_TABLE));

/** Fold a string code point by code point with full case folding. */
export function foldCase(value: string): string {
  let out = "";
  for (const ch of value) {
    const folded = FOLDS.get(ch);
    out += folded !== undefined ? folded : ch;
  }
  return out;
}

/** Equality after full case folding. */
export function foldEqual(a: string, b: string): boolean {
  return foldCase(a) === foldCase(b);
}
