/**
 * Front matter.
 * Spec: docs/vault-item-format.md sections 4 (YAML, reserved keys, how a
 * client writes the block) and 8 (what makes a block unreadable).
 *
 * Reading uses YAML 1.2 with the core schema only (the `yaml` package's
 * default), through parseDocument so an anchor or an alias is rejected at the
 * AST, before any value is built. A block is unreadable when it is not a
 * mapping, has a tag outside the core schema, a `%YAML` or `%TAG` directive,
 * a key twice or one that is not a string, an anchor or an alias, a value
 * more than 32 levels deep, or the parser throws.
 *
 * The model's entry order is canonical: `path`, `title`, `tags`, the `dx-`
 * keys, then the user properties in their stored order — and writing applies
 * the same order itself, so writing what was read and reading it again gives
 * the same model.
 */

import { parseDocument, isMap, isSeq, isScalar, isAlias } from "yaml";

const YAML_1_1 = { version: "1.1" as const, schema: "yaml-1.1" as const };

export type FrontMatterValue =
  | { kind: "string"; value: string }
  | { kind: "number"; value: number }
  | { kind: "boolean"; value: boolean }
  | { kind: "null" }
  | { kind: "list"; items: FrontMatterValue[] }
  | { kind: "map"; entries: FrontMatterEntry[] };

export interface FrontMatterEntry {
  key: string;
  value: FrontMatterValue;
}

export interface FrontMatterModel {
  entries: FrontMatterEntry[];
}

export type FrontMatterProblem =
  | "not-mapping"
  | "tag"
  | "directive"
  | "duplicate-key"
  | "anchor"
  | "alias"
  | "depth"
  | "key"
  | "parser";

/** The largest nesting depth of collections a readable block may hold (section 4). */
export const MAX_FRONT_MATTER_DEPTH = 32;

/** The tags of the YAML 1.2 core schema, in the forms the parser reports them. */
const CORE_TAGS = new Set([
  "tag:yaml.org,2002:str", "tag:yaml.org,2002:int", "tag:yaml.org,2002:float",
  "tag:yaml.org,2002:null", "tag:yaml.org,2002:bool", "tag:yaml.org,2002:seq",
  "tag:yaml.org,2002:map",
  "!!str", "!!int", "!!float", "!!null", "!!bool", "!!seq", "!!map",
]);

export type FrontMatterRead =
  | { ok: true; model: FrontMatterModel; rawScalars: Map<string, string> }
  | { ok: false; code: FrontMatterProblem; line?: number; column?: number };

interface AstNode {
  anchor?: string | null;
  tag?: string | undefined;
  items?: { key: AstNode; value: AstNode }[];
  value?: unknown;
  source?: string;
}

function positionOf(error: { linePos?: { line: number; col: number }[] }): { line?: number; column?: number } {
  const at = error.linePos?.[0];
  return at ? { line: at.line, column: at.col } : {};
}

/** Read a front matter block (the text between the two `---` lines). */
export function readFrontMatter(block: string): FrontMatterRead {
  if (hasDirective(block)) return { ok: false, code: "directive" };
  let doc: ReturnType<typeof parseDocument>;
  try {
    doc = parseDocument(block);
  } catch {
    return { ok: false, code: "parser" };
  }
  if (hasDirectiveHandle(doc)) return { ok: false, code: "directive" };
  if (doc.errors.length > 0) {
    const first = doc.errors[0] as { code?: string; linePos?: { line: number; col: number }[] };
    const code: FrontMatterProblem = first.code === "DUPLICATE_KEY" ? "duplicate-key" : "parser";
    return { ok: false, code, ...positionOf(first) };
  }
  const contents = doc.contents as unknown as AstNode | null;
  if (contents === null || !isMap(doc.contents)) return { ok: false, code: "not-mapping" };

  const failure = scanForProblems(contents);
  if (failure !== null) return failure;

  const model = buildModel(contents);
  return { ok: true, model, rawScalars: collectRawScalars(contents) };
}

const DIRECTIVE_LINE = /^%(?:YAML|TAG)(?:[ \t]|$)/;

/**
 * A `%YAML` or `%TAG` directive makes the block unreadable (section 4 and 8).
 * Directives may only stand at the top, so the first content line decides;
 * the parsed document is checked beside it for anything the line scan
 * cannot see.
 */
function hasDirective(block: string): boolean {
  for (const line of block.split("\n")) {
    if (line.trim() === "" || line.trimStart().startsWith("#")) continue;
    return DIRECTIVE_LINE.test(line);
  }
  return false;
}

function hasDirectiveHandle(doc: ReturnType<typeof parseDocument>): boolean {
  const yaml = (doc.directives as { yaml?: { explicit?: boolean } } | undefined)?.yaml;
  if (yaml?.explicit === true) return true;
  const tags = (doc.directives as { tags?: Record<string, string> } | undefined)?.tags;
  return tags !== undefined && Object.keys(tags).some((handle) => handle !== "!!");
}

/** One walk that rejects an alias at the token, then an anchor, then a tag outside the core schema. */
function scanForProblems(root: AstNode): FrontMatterRead | null {
  let foundAlias = false;
  let foundAnchor = false;
  let badTag: string | null = null;
  let deepest = 0;
  const visit = (node: AstNode | null, collectionLevel: number): void => {
    if (node === null || node === undefined) return;
    if (isAlias(node)) {
      foundAlias = true;
      return;
    }
    if (node.anchor) foundAnchor = true;
    if (node.tag && !CORE_TAGS.has(node.tag) && badTag === null) badTag = node.tag;
    if (isSeq(node)) {
      if (collectionLevel > deepest) deepest = collectionLevel;
      for (const item of node.items ?? []) visit(item as AstNode, collectionLevel + 1);
      return;
    }
    if (isMap(node)) {
      if (collectionLevel > deepest) deepest = collectionLevel;
      for (const pair of node.items ?? []) {
        visit(pair.key as AstNode, collectionLevel + 1);
        visit(pair.value as AstNode, collectionLevel + 1);
      }
    }
  };
  visit(root, 1);
  if (foundAlias) return { ok: false, code: "alias" };
  if (foundAnchor) return { ok: false, code: "anchor" };
  if (badTag !== null) return { ok: false, code: "tag" };
  if (deepest > MAX_FRONT_MATTER_DEPTH) return { ok: false, code: "depth" };

  for (const pair of root.items ?? []) {
    if (!isScalar(pair.key) || typeof keyName(pair.key) !== "string") {
      return { ok: false, code: "key" };
    }
  }
  return null;
}

function keyName(node: AstNode): string {
  const source = node.source;
  return source !== undefined ? source : String(node.value);
}

function collectRawScalars(root: AstNode): Map<string, string> {
  const raw = new Map<string, string>();
  for (const pair of root.items ?? []) {
    const value = pair.value as AstNode | null;
    if (value && isScalar(pair.value)) {
      raw.set(keyName(pair.key as AstNode), value.source ?? "");
    }
  }
  return raw;
}

/** The model in canonical order: path, title, tags, the dx- keys, then the properties. */
function buildModel(root: AstNode): FrontMatterModel {
  const entries = (root.items ?? []).map((pair) => ({
    key: keyName(pair.key as AstNode),
    value: valueOf(pair.value as AstNode),
  }));
  return { entries: canonicalOrder(entries) };
}

function valueOf(node: AstNode): FrontMatterValue {
  if (isScalar(node)) {
    const resolved = node.value;
    if (typeof resolved === "string") return { kind: "string", value: resolved };
    if (typeof resolved === "number") return { kind: "number", value: resolved };
    if (typeof resolved === "boolean") return { kind: "boolean", value: resolved };
    return { kind: "null" };
  }
  if (isSeq(node)) {
    const items = (node as { items?: AstNode[] }).items ?? [];
    return { kind: "list", items: items.map((item) => valueOf(item)) };
  }
  const items = node.items ?? [];
  return { kind: "map", entries: items.map((pair) => ({ key: keyName(pair.key), value: valueOf(pair.value) })) };
}

/** Model entries looked up by key (keys are unique in a readable block). */
export function modelValue(model: FrontMatterModel, key: string): FrontMatterValue | undefined {
  return model.entries.find((entry) => entry.key === key)?.value;
}

/** The value's form for a flow list or map element. */
function inlineValue(value: FrontMatterValue): string {
  switch (value.kind) {
    case "string": return scalarText(value.value);
    case "number": return numberText(value.value);
    case "boolean": return value.value ? "true" : "false";
    case "null": return "null";
    case "list": return `[${value.items.map(inlineValue).join(", ")}]`;
    case "map": return `{${value.entries.map((entry) => `${scalarText(entry.key)}: ${inlineValue(entry.value)}`).join(", ")}}`;
  }
}

function numberText(value: number): string {
  if (Number.isNaN(value)) return ".nan";
  if (value === Number.POSITIVE_INFINITY) return ".inf";
  if (value === Number.NEGATIVE_INFINITY) return "-.inf";
  return String(value);
}

/**
 * A string is written plain only when YAML 1.2 and YAML 1.1 both read it back
 * as that same string, and double-quoted otherwise (section 4). So `3`,
 * `true`, `yes`, `2026-12-17`, `12:30`, `0x10`, `1_000`, `.inf`, `.nan` and
 * `null` are written in double quotes.
 */
export function scalarText(value: string): string {
  if (value.length === 0 || value.includes("\n") || value.includes("\r")) return JSON.stringify(value);
  if (!readsBackAsSameString(value)) return JSON.stringify(value);
  return value;
}

function readsBackAsSameString(value: string): boolean {
  return readsBackAsSameStringWith(value, {}) && readsBackAsSameStringWith(value, YAML_1_1);
}

function readsBackAsSameStringWith(value: string, options: Record<string, unknown>): boolean {
  const probe = parseDocument(`k: ${value}`, options);
  if (probe.errors.length > 0) return false;
  const contents = probe.contents;
  if (!isMap(contents)) return false;
  const item = (contents as { items: { value: unknown }[] }).items[0];
  if (!item || !isScalar(item.value as unknown)) return false;
  const read = (item.value as { value: unknown }).value;
  return typeof read === "string" && read === value;
}

/**
 * Write a front matter block, delimiters included: block mapping, one key per
 * line, `tags` in flow style, never an anchor, in the canonical order of
 * section 4 whatever order the model's entries came in. The caller prepends
 * the body.
 */
export function writeFrontMatter(model: FrontMatterModel): string {
  const lines = canonicalOrder(model.entries).map((entry) => {
    const value = entry.value;
    const text = value.kind === "list" ? `[${value.items.map(inlineValue).join(", ")}]` : inlineValue(value);
    return `${scalarText(entry.key)}: ${text}`;
  });
  return `---\n${lines.join("\n")}\n---\n`;
}

function keyWeight(key: string): number {
  if (key === "path") return 0;
  if (key === "title") return 1;
  if (key === "tags") return 2;
  if (key.startsWith("dx-")) return 3;
  return 4;
}

/** path, title, tags, the dx- keys, then the properties in their stored order. */
function canonicalOrder(entries: readonly FrontMatterEntry[]): FrontMatterEntry[] {
  const withIndex = entries.map((entry, index) => ({ entry, index }));
  withIndex.sort((a, b) => {
    const byWeight = keyWeight(a.entry.key) - keyWeight(b.entry.key);
    return byWeight !== 0 ? byWeight : a.index - b.index;
  });
  return withIndex.map((item) => item.entry);
}
