// Unit tests beside the vectors: a full note end to end, link positions, and
// the pieces the vector file references but does not drive directly.
// Run from the repo root: node --test lib/vault/note.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  decodeNoteText,
  splitNoteText,
  readFrontMatter,
  writeFrontMatter,
  readNote,
  findLinks,
  foldCase,
  foldEqual,
  isValidPath,
  frontMatterTags,
  bodyTags,
  modelValue,
  prepareRule7Index,
  pathMeetsRule7,
} from "./index.ts";

const EXAMPLE = [
  "---",
  "path: projects/alpha/plan.md",
  "title: Alpha plan",
  "tags: [work, project/alpha]",
  "dx-save-count: 4",
  "owner: Dana",
  "estimate-days: 3",
  "---",
  "# Alpha plan",
  "",
  "First line of the body.",
  "",
  "See [[projects/alpha/risks|the risks]] and [[Standup#Monday]].",
  "",
  "Status: #project/alpha #wip",
  "",
].join("\n");

test("the section 4 example reads clean end to end", () => {
  const result = readNote(new TextEncoder().encode(EXAMPLE), "3f2a9c1e-7b4d-4e8a-9c21-5d6f0a1b2c3e");
  assert.equal(result.ok, true);
  assert.deepEqual(result.problems, []);
  assert.equal(result.marked, false);
  assert.equal(result.shownPath, "projects/alpha/plan.md");
  assert.equal(result.title, "Alpha plan");
  assert.deepEqual(result.saveCount, { ok: true, value: 4 });
  assert.deepEqual(frontMatterTags(modelValue(result.frontMatter, "tags")), ["work", "project/alpha"]);
  assert.equal(result.body.startsWith("# Alpha plan"), true);
});

test("the example note keeps its model through a write", () => {
  const split = splitNoteText(EXAMPLE);
  const read = readFrontMatter(split.block);
  assert.equal(read.ok, true);
  const written = writeFrontMatter(read.model);
  assert.equal(written + split.body, EXAMPLE);
  const again = readFrontMatter(splitNoteText(written).block);
  assert.deepEqual(again.model, read.model);
});

test("a CRLF note with a BOM reads like the LF note", () => {
  const crlf = "\uFEFF" + EXAMPLE.replace(/\n/g, "\r\n");
  const fromLf = readNote(new TextEncoder().encode(EXAMPLE), "id-1");
  const fromCrlf = readNote(new TextEncoder().encode(crlf), "id-1");
  assert.equal(fromLf.ok && fromCrlf.ok, true);
  assert.equal(fromCrlf.body, fromLf.body);
  assert.deepEqual(fromCrlf.frontMatter.entries, fromLf.frontMatter.entries);
});

test("links carry their position in the body", () => {
  const body = "before [[plan|label]] after";
  const links = findLinks(body);
  assert.equal(links.length, 1);
  assert.equal(body.slice(links[0].start, links[0].end), "[[plan|label]]");
});

test("the scanner path takes over when the tree is not feasible", () => {
  // > 2,000 brackets: the linear scan runs even on a small body.
  const bracketHeavy = "[[a]] ".repeat(999) + "[[plan]]";
  const links = findLinks(bracketHeavy);
  assert.equal(links.length, 1000);
  assert.equal(links[0].target, "a");
  assert.equal(links[999].target, "plan");

  // > 128 KiB: the linear scan runs on a body with almost nothing in it.
  const big = "x".repeat(131073) + "see [[plan]] now";
  const onBig = findLinks(big);
  assert.equal(onBig.length, 1);
  assert.equal(onBig[0].target, "plan");
  assert.equal(big.slice(onBig[0].start, onBig[0].end), "[[plan]]");

  const tagsOnBig = bodyTags(big.replace("[[plan]]", " #plan ") + " #other");
  assert.deepEqual(tagsOnBig, ["plan", "other"]);
});

test("code spans and fences do not hide links that follow them", () => {
  const body = "`[[a]]` then [[b]]\n\n```\n[[c]]\n```\n\n[[d]]";
  const targets = findLinks(body).map((link) => link.target);
  assert.deepEqual(targets, ["b", "d"]);
});

test("foldCase folds from the table only", () => {
  assert.equal(foldCase("ABC"), "abc");
  assert.equal(foldCase("\u0130"), "i\u0307");
  assert.equal(foldEqual("\u00c5NGSTR\u00d6M.md", "\u00e5ngstr\u00f6m.md"), true);
});

test("rule 7 answers the same through a prepared index", () => {
  const live = ["a.md", "b/c.md"];
  const index = prepareRule7Index(live);
  assert.equal(pathMeetsRule7("A.md/b.md", index), false);
  assert.equal(pathMeetsRule7("B/C.md", index), false);
  assert.equal(pathMeetsRule7("d.md/e.md", index), true);
  assert.equal(pathMeetsRule7("d.md", index), true);
  for (const [path, meets] of [["A.md/b.md", false], ["B/C.md", false], ["d.md/e.md", true], ["d.md", true]]) {
    assert.equal(pathMeetsRule7(path, live), meets, path);
  }
});

test("the writer canonicalizes an out-of-order model", () => {
  const written = writeFrontMatter({ entries: [
    { key: "zprop", value: { kind: "number", value: 9 } },
    { key: "path", value: { kind: "string", value: "a.md" } },
  ] });
  assert.equal(written, "---\npath: a.md\nzprop: 9\n---\n");
});

test("a directive makes the block unreadable, by name", () => {
  assert.equal(readFrontMatter("%YAML 1.1\n---\na: 1\n").code, "directive");
  assert.equal(readFrontMatter("a: 50%\n").ok, true);
});

test("the validator answers with the rule that failed", () => {
  assert.deepEqual(isValidPath("a?.md"), { valid: false, rule: 4, code: "windows-char" });
  assert.deepEqual(isValidPath("plan.md"), { valid: true });
});

test("decode failures carry a code and no text", () => {
  const result = decodeNoteText(Uint8Array.from([0x68, 0xff, 0x69]));
  assert.deepEqual(result, { ok: false, code: "utf8" });
});
