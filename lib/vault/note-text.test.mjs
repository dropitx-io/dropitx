// The note text helpers of the sync engine (brief cases N1 to N7).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  normalizeLineEnds,
  newNoteText,
  findKeyLine,
  setSaveCountLine,
  setPathLine,
  makeConflictCopyText,
  repairForFirstSave,
} from "./note-text.ts";
import { readFrontMatter, scalarText } from "./frontmatter.ts";
import { splitNoteText } from "./text.ts";

const NOTE = [
  "---",
  "path: plan.md",
  "title: Alpha plan",
  "tags: [work, project]",
  "owner: Dana",
  "dx-save-count: 3",
  "---",
  "# Alpha",
  "",
  "Body line.",
  "",
].join("\n");

test("N1: CR LF and a lone CR become LF, nothing else changes", () => {
  assert.equal(normalizeLineEnds("a\r\nb\rc\n"), "a\nb\nc\n");
  assert.equal(normalizeLineEnds("one\r\rtwo"), "one\n\ntwo");
  const nfc = "é"; // U+00E9, NFC
  const nfd = "e\u0301"; // NFD
  assert.equal(normalizeLineEnds(`${nfc}\n`), `${nfc}\n`);
  assert.equal(normalizeLineEnds(`${nfd}\n`), `${nfd}\n`);
  assert.equal(normalizeLineEnds(""), "");
});

test("N2: a new note is front matter with the path and count 1 and an empty body", () => {
  assert.equal(newNoteText("projects/plan.md"), "---\npath: projects/plan.md\ndx-save-count: 1\n---\n");
  assert.equal(newNoteText("bad?.md"), null);
  assert.equal(newNoteText("/leading.md"), null);
});

test("N3: the key line finder takes the block only, plain or quoted, and skips indents", () => {
  const found = findKeyLine(NOTE, "dx-save-count");
  assert.equal(found.line, 5);
  assert.equal(found.raw, "dx-save-count: 3");

  const quoted = findKeyLine(NOTE.replace("dx-save-count: 3", '"dx-save-count": 3'), "dx-save-count");
  assert.equal(quoted.line, 5);

  const spaced = findKeyLine(NOTE.replace("dx-save-count: 3", "dx-save-count : 3"), "dx-save-count");
  assert.equal(spaced.line, 5); // spaces before the colon still match

  const indented = findKeyLine(NOTE.replace("owner: Dana", "  owner: Dana"), "owner");
  assert.equal(indented, null); // an indented line is not the key line

  assert.equal(findKeyLine(`${NOTE}dx-save-count: 9\n`, "dx-save-count").line, 5); // the body line is ignored
  assert.equal(findKeyLine("just text\ndx-save-count: 3\n", "dx-save-count"), null);
});

test("N4: the count line is replaced at the same line, the rest byte for byte", () => {
  const changed = setSaveCountLine(NOTE, 9);
  const lines = changed.split("\n");
  assert.equal(lines[5], "dx-save-count: 9");
  lines[5] = "dx-save-count: 3";
  assert.equal(lines.join("\n"), NOTE);
  // Trailing spaces on the line may go.
  const spaced = setSaveCountLine(NOTE.replace("dx-save-count: 3", "dx-save-count: 3  "), 4);
  assert.equal(spaced.split("\n")[5], "dx-save-count: 4");
  assert.equal(setSaveCountLine("---\npath: plan.md\n---\nbody", 4), null);
  assert.equal(setSaveCountLine("no block at all", 4), null);
});

test("N5: the path line is written as scalarText writes it", () => {
  const changed = setPathLine(NOTE, "projects/alpha plan.md");
  assert.equal(changed.split("\n")[1], `path: ${scalarText("projects/alpha plan.md")}`);
  assert.equal(changed.split("\n")[1], "path: projects/alpha plan.md"); // spaces and parentheses stay plain
  const lines = changed.split("\n");
  lines[1] = "path: plan.md";
  assert.equal(lines.join("\n"), NOTE);
  assert.equal(setPathLine("---\ntitle: x\n---\n", "a.md"), null);
});

test("N6: a conflict copy keeps everything but path, count, copy-of and title", () => {
  const now = Date.UTC(2026, 11, 18, 9, 30, 5);
  const copy = makeConflictCopyText(NOTE, "11111111-1111-4111-8111-111111111111", now, []);
  assert.equal(copy.path, "plan (conflict copy 2026-12-18 093005 UTC).md");
  const lines = copy.text.split("\n");
  assert.equal(lines[1], `path: ${copy.path}`);
  assert.equal(lines[2], "title: Alpha plan (conflict copy)");
  assert.equal(lines[3], "tags: [work, project]");
  assert.equal(lines[4], "owner: Dana");
  assert.equal(lines[5], "dx-save-count: 1");
  assert.equal(lines[6], "dx-conflict-copy-of: 11111111-1111-4111-8111-111111111111");
  assert.equal(lines[7], "---");
  assert.equal(copy.text.endsWith("---\n# Alpha\n\nBody line.\n"), true);
  // A note without a title line gets none.
  const noTitle = makeConflictCopyText(NOTE.replace("title: Alpha plan\n", ""), "22222222-2222-4222-8222-222222222222", now, []);
  assert.equal(noTitle.text.includes("title:"), false);
  assert.equal(noTitle.text.split("\n")[4], "dx-save-count: 1");
  assert.equal(noTitle.text.split("\n")[5], "dx-conflict-copy-of: 22222222-2222-4222-8222-222222222222");
  // An older copy-of line is replaced, not doubled.
  const recopied = makeConflictCopyText(noTitle.text, "33333333-3333-4333-8333-333333333333", now, []);
  assert.equal(recopied.text.split("\n").filter((line) => line.startsWith("dx-conflict-copy-of:")).length, 1);
  assert.equal(recopied.text.includes("33333333-3333-4333-8333-333333333333"), true);
  assert.equal(recopied.text.includes("22222222-2222-4222-8222-222222222222"), false);
});

test("N7: the taken paths are passed on: ` 2` after UTC", () => {
  const now = Date.UTC(2026, 11, 18, 9, 30, 5);
  const taken = ["plan (conflict copy 2026-12-18 093005 UTC).md"];
  const copy = makeConflictCopyText(NOTE, "11111111-1111-4111-8111-111111111111", now, taken);
  assert.equal(copy.path, "plan (conflict copy 2026-12-18 093005 UTC 2).md");
});

test("N6b: a note whose path is not valid makes no copy", () => {
  const bad = NOTE.replace("path: plan.md", "path: bad?.md");
  assert.equal(makeConflictCopyText(bad, "11111111-1111-4111-8111-111111111111", Date.now(), []), null);
  assert.equal(makeConflictCopyText("---\ndx-save-count: 2\n---\nbody", "11111111-1111-4111-8111-111111111111", Date.now(), []), null);
});

// --- section 8's first save through an editor (repairForFirstSave) ---------

const REPAIR_ID = "44444444-4444-4444-8444-444444444444";
const REPAIR_PATH = `Unsorted/${REPAIR_ID}.md`;

test("N8: a first save of a note without front matter writes the Unsorted block, the body unchanged", () => {
  const body = "just text\n\nmore\n";
  const saved = repairForFirstSave(body, REPAIR_ID);
  assert.equal(saved, `---\npath: ${REPAIR_PATH}\ndx-save-count: 1\n---\n${body}`);
  const split = splitNoteText(saved);
  assert.notEqual(split.block, null);
  assert.equal(split.body, body);
  const read = readFrontMatter(split.block ?? "");
  assert.equal(read.ok, true); // the written block parses
});

test("N9: a first save of an unreadable block keeps the old block and the body, after the marker line", () => {
  const broken = "---\n&anchor\n---\nbody line\n";
  const saved = repairForFirstSave(broken, REPAIR_ID);
  const lines = saved.split("\n");
  assert.equal(lines[0], "---");
  assert.equal(lines[1], `path: ${REPAIR_PATH}`);
  assert.equal(lines[2], "dx-save-count: 1");
  assert.equal(lines[3], "---");
  assert.equal(lines[4].startsWith("# the lines below could not be read"), true); // the marker line, outside the block (section 8's order)
  assert.equal(lines[5], "---");
  assert.equal(saved.endsWith("---\n&anchor\n---\nbody line\n"), true); // the old block, unchanged
  const split = splitNoteText(saved);
  assert.equal(readFrontMatter(split.block ?? "").ok, true); // the new block parses
  assert.equal(
    split.body.startsWith("# the lines below could not be read as front matter and are kept unchanged\n---\n&anchor\n"),
    true,
  );
});

test("N10: a block with no end makes the whole text the body; the first save opens it with the Unsorted block", () => {
  const open = "---\npath: plan.md\nno end anywhere";
  const saved = repairForFirstSave(open, REPAIR_ID);
  assert.equal(
    saved,
    `---\npath: ${REPAIR_PATH}\ndx-save-count: 1\n---\n# the lines below could not be read as front matter and are kept unchanged\n${open}`,
  );
  const split = splitNoteText(saved);
  assert.equal(split.problem, null);
  assert.equal(split.body, `# the lines below could not be read as front matter and are kept unchanged\n${open}`);
});

test("N11: a block that reads with a bad or missing path gets the Unsorted path; a good path is untouched", () => {
  const bad = repairForFirstSave(NOTE.replace("path: plan.md", "path: bad?.md"), REPAIR_ID);
  assert.equal(bad.split("\n")[1], `path: ${REPAIR_PATH}`);
  assert.equal(bad.split("\n")[2], "title: Alpha plan"); // the other keys stay properties
  assert.equal(bad.split("\n")[5], "dx-save-count: 3"); // the count line is not touched

  const missing = repairForFirstSave("---\ntitle: T\ndx-save-count: 2\n---\nbody", REPAIR_ID);
  assert.equal(missing.split("\n").slice(0, 4).join("\n"), `---\npath: ${REPAIR_PATH}\ntitle: T\ndx-save-count: 2`);

  assert.equal(repairForFirstSave(NOTE, REPAIR_ID), NOTE); // nothing to repair: byte for byte
  assert.equal(repairForFirstSave(newNoteText("plan.md") ?? "", REPAIR_ID), newNoteText("plan.md") ?? "");
});
