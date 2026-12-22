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
  prepareLivePaths,
  prepareRule7Index,
  prepareTakenPaths,
  pathMeetsRule7,
  isLivePath,
  nextFreePath,
  conflictCopyPath,
  isValidTag,
} from "./index.ts";
import { isForbiddenPathChar } from "./unicode.ts";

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
  const links = findLinks(body).links;
  assert.equal(links.length, 1);
  assert.equal(body.slice(links[0].start, links[0].end), "[[plan|label]]");
});

test("raw HTML is text: links inside comments and tags count", () => {
  const body = "<!-- [[comment]] --> and <span>[[span]]</span> and <http://a/[[autolink]]>";
  const targets = findLinks(body).links.map((link) => link.target);
  assert.deepEqual(targets, ["comment", "span", "autolink"]);
});

test("the scan never throws and reports no code", () => {
  // > 2,000 brackets: the linear scan runs even on a small body.
  const bracketHeavy = "[[a]] ".repeat(999) + "[[plan]]";
  const links = findLinks(bracketHeavy);
  assert.equal(links.code, null);
  assert.equal(links.links.length, 1000);
  assert.equal(links.links[0].target, "a");
  assert.equal(links.links[999].target, "plan");

  // > 128 KiB: the linear scan runs on a body with almost nothing in it.
  const big = "x".repeat(131073) + "see [[plan]] now";
  const onBig = findLinks(big);
  assert.equal(onBig.code, null);
  assert.equal(onBig.links.length, 1);
  assert.equal(onBig.links[0].target, "plan");
  assert.equal(big.slice(onBig.links[0].start, onBig.links[0].end), "[[plan]]");

  const tagsOnBig = bodyTags(big.replace("[[plan]]", " #plan ") + " #other");
  assert.equal(tagsOnBig.code, null);
  assert.deepEqual(tagsOnBig.tags, ["plan", "other"]);
});

test("code spans and fences do not hide links that follow them", () => {
  const body = "`[[a]]` then [[b]]\n\n```\n[[c]]\n```\n\n[[d]]";
  const targets = findLinks(body).links.map((link) => link.target);
  assert.deepEqual(targets, ["b", "d"]);
});

test("prepared live paths and taken paths give the same answers, fast", () => {
  const live = ["a.md", "B/C.md", "d.md", "d-2.md"];
  const prepared = prepareLivePaths(live);
  // An ordinary vault: the note's own path flags nothing (r5 rule 7).
  const own = new TextEncoder().encode("---\npath: a.md\ndx-save-count: 1\n---\nbody\n");
  const ownRead = readNote(Uint8Array.from(own), "id-1", { livePaths: prepared });
  assert.deepEqual(ownRead.problems, []);
  // A path whose folder is a live note flags rule 7, from the array and from
  // the prepared object alike.
  const bytes = new TextEncoder().encode("---\npath: b/c.md/x.md\ndx-save-count: 1\n---\nbody\n");
  const fromArray = readNote(bytes, "id-1", { livePaths: live });
  const fromPrepared = readNote(bytes, "id-1", { livePaths: prepared });
  assert.deepEqual(fromArray.problems, fromPrepared.problems);
  assert.deepEqual(fromArray.problems, ["path-rule7"]);

  const taken = prepareTakenPaths(["plan.md", "plan 2.md"]);
  assert.equal(nextFreePath("plan.md", taken), "plan 3.md");
  assert.equal(nextFreePath("plan.md", ["plan.md", "plan 2.md"]), "plan 3.md");
  assert.equal(conflictCopyPath("plan.md", new Date("2026-12-17T14:30:05Z"), taken).includes("(conflict copy 2026-12-17 143005 UTC)"), true);
});

test("rule 7 of r5: a note is never a file and a folder at once", () => {
  assert.equal(pathMeetsRule7("a.md/b.md", ["a.md"]), false);
  assert.equal(pathMeetsRule7("a.md", ["a.md/b.md"]), false);
  assert.equal(pathMeetsRule7("x/a.md/b.md", ["x/a.md"]), false);
  assert.equal(pathMeetsRule7("A.MD/b.md", ["a.md"]), false);
  assert.equal(pathMeetsRule7("a.md/b.md", ["b.md"]), true);
  assert.equal(pathMeetsRule7("notes/plan.md", ["plan.md"]), true);
  assert.equal(pathMeetsRule7("x/y/z.md", ["x/a.md"]), true);
  assert.equal(pathMeetsRule7("Projects/plan.md", ["projects/plan.md"]), true);
  assert.equal(pathMeetsRule7("d.md", ["z.md"]), true);
  assert.equal(isLivePath("d.md", ["z.md"]), false);
  assert.equal(isLivePath("Projects/plan.md", ["projects/plan.md"]), true);
});

test("round 4 pass fix (a): a lazy continuation that looks like a block stays text", () => {
  const body = "> quoted\n    - looks like a list item [[x]]";
  const targets = findLinks(body).links.map((link) => link.target);
  assert.deepEqual(targets, ["x"]);
});

test("round 4 pass fix (b): a span never pairs across a new item or quote", () => {
  const items = "- a `open [[s1]]\n- b end` [[s2]]";
  assert.deepEqual(findLinks(items).links.map((link) => link.target), ["s1", "s2"]);
  const quotes = "> a `open [[q1]]\n> > b `close [[q2]]";
  assert.deepEqual(findLinks(quotes).links.map((link) => link.target), ["q1", "q2"]);
  // One quote, no new block: the span pairs across the lines as before.
  const oneQuote = "> a `open\n> close` [[q]]";
  assert.deepEqual(findLinks(oneQuote).links.map((link) => link.target), ["q"]);
});

test("round 4 pass fix (c): an item that cannot interrupt a paragraph is text", () => {
  // The empty marker is paragraph text, so the backticks pair and the link
  // between them is inside code.
  const emptyMarker = "x `y\n1.\nend [[s4]] z` done";
  assert.deepEqual(findLinks(emptyMarker).links.map((link) => link.target), []);
  // With content after the marker the item interrupts, the span cannot pair,
  // and the link is text.
  const interrupting = "x `y\n1. one\ntwo [[s4]] z` done";
  assert.deepEqual(findLinks(interrupting).links.map((link) => link.target), ["s4"]);
});

test("round 4 pass fix (d): a blank line ends a quote and its code block", () => {
  const body = "> ```\n> [[q1]]\n\n> second quote with [[q2]]";
  assert.deepEqual(findLinks(body).links.map((link) => link.target), ["q2"]);
});

test("round 4 pass fix (e): an empty item ends at the next blank line", () => {
  const body = "- \n\n   ```\n   [[e1]]\n   ```\n\n[[after]]";
  assert.deepEqual(findLinks(body).links.map((link) => link.target), ["after"]);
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
  assert.equal(pathMeetsRule7("B/C.md", index), true);
  assert.equal(isLivePath("B/C.md", index), true);
  assert.equal(pathMeetsRule7("d.md/e.md", index), true);
  assert.equal(pathMeetsRule7("d.md", index), true);
  for (const [path, meets] of [["A.md/b.md", false], ["d.md/e.md", true], ["d.md", true]]) {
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

test("rule 3 refuses what the document names: Khmer vowels, the blank braille, U+FFF0..U+FFFB, U+180F", () => {
  for (const cp of [0x17b4, 0x17b5, 0x2800, 0xfff0, 0xfff8, 0xfffb, 0x180f]) {
    const ch = String.fromCodePoint(cp);
    assert.equal(isForbiddenPathChar(ch), true, "U+" + cp.toString(16));
  }
  for (const cp of [0x17b4, 0x17b5, 0x2800, 0xfff0, 0x180f]) {
    const ch = String.fromCodePoint(cp);
    assert.equal(isValidPath("notes/a" + ch + "b.md").valid, false, "U+" + cp.toString(16));
  }
  // The neighbors that were never allowed stay refused, and plain text stays fine.
  assert.equal(isForbiddenPathChar("\u180e"), true);
  assert.equal(isForbiddenPathChar("a"), false);
});

test("a tag has no character that rule 3 forbids, and keeps the marks a reader sees", () => {
  assert.deepEqual(isValidTag("a\u034fb"), { valid: false, code: "forbidden" });
  assert.deepEqual(isValidTag("a\u17b4b"), { valid: false, code: "forbidden" });
  assert.deepEqual(isValidTag("a\u180fb"), { valid: false, code: "forbidden" });
  assert.equal(isValidTag("a\u2800b").valid, false); // outside the tag charset anyway
  assert.deepEqual(isValidTag("\u05d0\u05b7x"), { valid: true }); // a combining mark NFC keeps (Hebrew patach)
  assert.deepEqual(isValidTag("d\u1ee5-\u00e9x"), { valid: true }); // precomposed letters
  assert.deepEqual(isValidTag("a\u0301b"), { valid: false, code: "not-nfc" }); // decomposed á is not NFC
});

test("a property key over 200 code points marks the note and keeps the value", () => {
  const bytes = (key) =>
    new TextEncoder().encode("---\npath: \"plan.md\"\ndx-save-count: 1\n" + key + ": hello\n---\n\nbody");
  const long = readNote(bytes("k".repeat(201)), "id-1");
  assert.equal(long.problems.includes("property-key-too-long"), true);
  assert.equal(long.marked, true);
  assert.deepEqual(modelValue(long.frontMatter, "k".repeat(201)), { kind: "string", value: "hello" });
  assert.equal(long.body, "\nbody");
  const exact = readNote(bytes("k".repeat(200)), "id-2");
  assert.deepEqual(exact.problems, []);
  const reserved = readNote(bytes("dx-future".repeat(30)), "id-3"); // a format key, not a user property
  assert.deepEqual(reserved.problems, []);
});

test("rule 3 holds at the end of a tag, after the 50th code point, and before the all-digits rule", () => {
  const marks = [0x034f, 0x115f, 0x1160, 0x17b4, 0x17b5, 0x180b, 0x180f, 0x3164, 0xfe0f, 0xe01ef, 0xffa0];
  for (const cp of marks) {
    const ch = String.fromCodePoint(cp);
    const name = "U+" + cp.toString(16);
    assert.deepEqual(isValidTag(ch + "work"), { valid: false, code: "forbidden" }, name + " first");
    assert.deepEqual(isValidTag("work" + ch), { valid: false, code: "forbidden" }, name + " last");
    assert.deepEqual(isValidTag("k".repeat(50) + ch + "k"), { valid: false, code: "forbidden" }, name + " after 50");
    assert.deepEqual(isValidTag("k".repeat(99) + ch), { valid: false, code: "forbidden" }, name + " 100th");
  }
  // A mark a reader cannot see is named before the digits are counted.
  assert.deepEqual(isValidTag("\u0661\u0662\u17b4"), { valid: false, code: "forbidden" });
  assert.deepEqual(isValidTag("\u0661\u0662\u0663"), { valid: false, code: "all-digits" });
});

test("the property key cap counts code points, exempts exactly dx-, and reads every entry", () => {
  const A = "\u{1d400}"; // one code point, two UTF-16 units
  const note = (lines) => new TextEncoder().encode("---\npath: \"plan.md\"\ndx-save-count: 1\n" + lines + "\n---\n\nbody");
  const problems = (lines, id) => {
    const result = readNote(note(lines), id);
    assert.equal(result.ok, true, id);
    return result.problems;
  };
  assert.deepEqual(problems(A.repeat(200) + ": 1", "a"), []); // 400 UTF-16 units are 200 code points
  assert.deepEqual(problems(A.repeat(201) + ": 1", "b"), ["property-key-too-long"]);
  assert.deepEqual(problems("dx" + "k".repeat(300) + ": 1", "c"), ["property-key-too-long"]); // no dash: a property
  assert.deepEqual(problems("DX-" + "k".repeat(300) + ": 1", "d"), ["property-key-too-long"]); // upper case: a property
  assert.deepEqual(problems("dx-" + "k".repeat(300) + ": 1", "e"), []); // a key of the format
  // The long key is the last of six entries, after other properties.
  assert.deepEqual(problems("owner: Dana\nestimate: 3\nstatus: wip\ntags: [wip]\n" + "k".repeat(201) + ": 1", "f"), ["property-key-too-long"]);
});
