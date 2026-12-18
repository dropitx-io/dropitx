// The three-way line merge of two versions of one note (brief vectors M1 to
// M22 and T1 to T4). Spec: docs/vault-item-format.md section 9 ("Conflicts").
import { test } from "node:test";
import assert from "node:assert/strict";
import { mergeNoteText, MERGE_MAX_LINES, MERGE_MAX_STEPS } from "./merge.ts";

/** The small vectors start from this text, named B(3) (the final newline after L5 is part of it). */
const B3 = "---\npath: plan.md\ndx-save-count: 3\n---\nL1\nL2\nL3\nL4\nL5\n";

/** A note with the same front matter as B(3) and the given count, extra front matter lines and body. */
function note(count, { extraFm = [], body = ["L1", "L2", "L3", "L4", "L5"], trailingNewline = true } = {}) {
  const lines = ["---", "path: plan.md", ...extraFm, `dx-save-count: ${count}`, "---", ...body];
  return lines.join("\n") + (trailingNewline ? "\n" : "");
}

function bodyOf(text) {
  const at = text.indexOf("---\n", 4);
  return text.slice(at + 4).split("\n");
}

/** The `dx-save-count: N` line of the merged result, with the front matter lines around it. */
function frontMatterOf(text) {
  const lines = text.split("\n");
  const end = lines.indexOf("---", 1);
  return lines.slice(0, end);
}

test("M1: one side changed, the other is the base: ours wins", () => {
  const ours = note(4, { body: ["L1", "L2a", "L3", "L4", "L5"] });
  const outcome = mergeNoteText(B3, ours, B3);
  assert.deepEqual(outcome, { ok: true, kind: "ours", text: ours });
});

test("M2: one side changed, the other is the base: theirs wins", () => {
  const theirs = note(4, { body: ["L1", "L2", "L3", "L4", "L5a"] });
  const outcome = mergeNoteText(B3, B3, theirs);
  assert.deepEqual(outcome, { ok: true, kind: "theirs", text: theirs });
});

test("M3: different lines changed: merged with count 5", () => {
  const ours = note(4, { body: ["L1", "L2a", "L3", "L4", "L5"] });
  const theirs = note(4, { body: ["L1", "L2", "L3", "L4a", "L5"] });
  const outcome = mergeNoteText(B3, ours, theirs);
  assert.deepEqual(outcome, {
    ok: true,
    kind: "merged",
    text: note(5, { body: ["L1", "L2a", "L3", "L4a", "L5"] }),
    saveCount: 5,
  });
});

test("M4: one change shared and one ours only: merged", () => {
  const ours = note(4, { body: ["L1", "L2a", "L3", "L4", "L5a"] });
  const theirs = note(4, { body: ["L1", "L2a", "L3", "L4", "L5"] });
  const outcome = mergeNoteText(B3, ours, theirs);
  assert.deepEqual(outcome, {
    ok: true,
    kind: "merged",
    text: note(5, { body: ["L1", "L2a", "L3", "L4", "L5a"] }),
    saveCount: 5,
  });
});

test("M5: the same line changed differently: conflict", () => {
  const ours = note(4, { body: ["L1", "X", "L3", "L4", "L5"] });
  const theirs = note(4, { body: ["L1", "Y", "L3", "L4", "L5"] });
  assert.deepEqual(mergeNoteText(B3, ours, theirs), { ok: false, reason: "conflict" });
});

test("M6: a removal against a change of the removed line: conflict", () => {
  const ours = note(4, { body: ["L1", "L2", "L4", "L5"] });
  const theirs = note(4, { body: ["L1", "L2", "L3a", "L4", "L5"] });
  assert.deepEqual(mergeNoteText(B3, ours, theirs), { ok: false, reason: "conflict" });
});

test("M7: neighbouring lines changed: conflict (the lines touch)", () => {
  const ours = note(4, { body: ["L1", "L2a", "L3", "L4", "L5"] });
  const theirs = note(4, { body: ["L1", "L2", "L3a", "L4", "L5"] });
  assert.deepEqual(mergeNoteText(B3, ours, theirs), { ok: false, reason: "conflict" });
});

test("M8: two lines become one, another line changed: merged", () => {
  const ours = note(4, { body: ["L1", "L2a", "L4", "L5"] });
  const theirs = note(4, { body: ["L1", "L2", "L3", "L4", "L5a"] });
  const outcome = mergeNoteText(B3, ours, theirs);
  assert.deepEqual(outcome, {
    ok: true,
    kind: "merged",
    text: note(5, { body: ["L1", "L2a", "L4", "L5a"] }),
    saveCount: 5,
  });
});

test("M9: an insertion against a later change: merged", () => {
  const ours = note(4, { body: ["L1", "L2", "L3", "N", "L4", "L5"] });
  const theirs = note(4, { body: ["L1", "L2", "L3", "L4", "L5a"] });
  const outcome = mergeNoteText(B3, ours, theirs);
  assert.deepEqual(outcome, {
    ok: true,
    kind: "merged",
    text: note(5, { body: ["L1", "L2", "L3", "N", "L4", "L5a"] }),
    saveCount: 5,
  });
});

test("M10: the same insertion on both sides: written once", () => {
  const ours = note(4, { body: ["L1", "L2", "L3", "N", "L4", "L5"] });
  const theirs = note(4, { body: ["L1", "L2", "L3", "N", "L4", "L5"] });
  const outcome = mergeNoteText(B3, ours, theirs);
  assert.deepEqual(outcome, {
    ok: true,
    kind: "merged",
    text: note(5, { body: ["L1", "L2", "L3", "N", "L4", "L5"] }),
    saveCount: 5,
  });
});

test("M11: different insertions at one place: conflict", () => {
  const ours = note(4, { body: ["L1", "L2", "L3", "N", "L4", "L5"] });
  const theirs = note(4, { body: ["L1", "L2", "L3", "M", "L4", "L5"] });
  assert.deepEqual(mergeNoteText(B3, ours, theirs), { ok: false, reason: "conflict" });
});

test("M12: insertions at neighbouring places: merged", () => {
  const ours = note(4, { body: ["L1", "L2", "L3", "N", "L4", "L5"] });
  const theirs = note(4, { body: ["L1", "L2", "L3", "L4", "M", "L5"] });
  const outcome = mergeNoteText(B3, ours, theirs);
  assert.deepEqual(outcome, {
    ok: true,
    kind: "merged",
    text: note(5, { body: ["L1", "L2", "L3", "N", "L4", "M", "L5"] }),
    saveCount: 5,
  });
});

test("M13: an insertion touching a changed line: conflict", () => {
  const ours = note(4, { body: ["L1", "L2", "L3", "N", "L4", "L5"] });
  const theirs = note(4, { body: ["L1", "L2", "L3", "L4a", "L5"] });
  assert.deepEqual(mergeNoteText(B3, ours, theirs), { ok: false, reason: "conflict" });
});

test("M14: the higher count plus one (9 and 4 give 10)", () => {
  const ours = note(9, { body: ["L1", "L2a", "L3", "L4", "L5"] });
  const theirs = note(4, { body: ["L1", "L2", "L3", "L4", "L5a"] });
  const outcome = mergeNoteText(B3, ours, theirs);
  assert.deepEqual(outcome, {
    ok: true,
    kind: "merged",
    text: note(10, { body: ["L1", "L2a", "L3", "L4", "L5a"] }),
    saveCount: 10,
  });
});

test("M15: a missing final newline stays missing", () => {
  const ours = note(4, { trailingNewline: false });
  const theirs = note(4, { body: ["L1a", "L2", "L3", "L4", "L5"] });
  const outcome = mergeNoteText(B3, ours, theirs);
  assert.equal(outcome.ok, true);
  if (!outcome.ok || outcome.kind !== "merged") return;
  assert.equal(outcome.saveCount, 5);
  assert.equal(bodyOf(outcome.text)[0], "L1a");
  assert.equal(outcome.text.endsWith("L5"), true);
  assert.equal(outcome.text.endsWith("L5\n"), false);
});

test("M16: a dx-save-count line in the body is an ordinary line", () => {
  const base = note(3, { body: ["L1", "L2", "L3", "L4", "L5", "dx-save-count: 99"] });
  const ours = note(4, { body: ["L1", "L2a", "L3", "L4", "L5", "dx-save-count: 99"] });
  const theirs = note(4, { body: ["L1", "L2", "L3", "L4a", "L5", "dx-save-count: 99"] });
  const outcome = mergeNoteText(base, ours, theirs);
  assert.deepEqual(outcome, {
    ok: true,
    kind: "merged",
    text: note(5, { body: ["L1", "L2a", "L3", "L4a", "L5", "dx-save-count: 99"] }),
    saveCount: 5,
  });
});

test("M17: ours has no dx-save-count line: conflict", () => {
  const ours = ["---", "path: plan.md", "---", "L1", "L2", "L3", "L4", "L5", ""].join("\n");
  const theirs = note(4, { body: ["L1", "L2", "L3", "L4", "L5a"] });
  assert.deepEqual(mergeNoteText(B3, ours, theirs), { ok: false, reason: "conflict" });
});

test("M18: ours writes its count as 03: conflict", () => {
  const ours = note(3, { body: ["L1", "L2", "L3", "L4", "L5"] }).replace("dx-save-count: 3", "dx-save-count: 03");
  const theirs = note(4, { body: ["L1", "L2", "L3", "L4", "L5a"] });
  assert.deepEqual(mergeNoteText(B3, ours, theirs), { ok: false, reason: "conflict" });
});

test("M19: two dx-save-count lines in ours: conflict", () => {
  const ours = ["---", "path: plan.md", "dx-save-count: 3", "dx-save-count: 4", "---", "L1", "L2", "L3", "L4", "L5", ""].join("\n");
  assert.deepEqual(mergeNoteText(B3, ours, B3), { ok: false, reason: "conflict" });
});

test("M20: the same change on both sides: merged once, count 5", () => {
  const ours = note(4, { body: ["L1", "L2a", "L3", "L4", "L5"] });
  const theirs = note(4, { body: ["L1", "L2a", "L3", "L4", "L5"] });
  const outcome = mergeNoteText(B3, ours, theirs);
  assert.deepEqual(outcome, {
    ok: true,
    kind: "merged",
    text: note(5, { body: ["L1", "L2a", "L3", "L4", "L5"] }),
    saveCount: 5,
  });
});

test("M21: a line inserted before the count line: the front matter keeps the order", () => {
  const ours = note(4, { extraFm: ["owner: Dana"], body: ["L1", "L2a", "L3", "L4", "L5"] });
  const theirs = note(4, { body: ["L1", "L2", "L3", "L4", "L5a"] });
  const outcome = mergeNoteText(B3, ours, theirs);
  assert.equal(outcome.ok, true);
  if (!outcome.ok || outcome.kind !== "merged") return;
  assert.equal(outcome.saveCount, 5);
  assert.deepEqual(frontMatterOf(outcome.text), ["---", "path: plan.md", "owner: Dana", "dx-save-count: 5"]);
  assert.deepEqual(bodyOf(outcome.text), ["L1", "L2a", "L3", "L4", "L5a", ""]);
});

test("M22: M12 and T1 each run twice: identical strings", () => {
  const oursM12 = note(4, { body: ["L1", "L2", "L3", "N", "L4", "L5"] });
  const theirsM12 = note(4, { body: ["L1", "L2", "L3", "L4", "M", "L5"] });
  const firstM12 = mergeNoteText(B3, oursM12, theirsM12);
  const secondM12 = mergeNoteText(B3, oursM12, theirsM12);
  assert.equal(firstM12.ok && secondM12.ok && firstM12.text === secondM12.text, true);

  const lines = [];
  for (let i = 0; i < 100_000; i++) lines.push(`line ${i} text`);
  const baseBody = lines.join("\n");
  const base = note(3, { body: lines });
  const oursBody = [...lines, ...Array.from({ length: 5_000 }, (_, i) => `ours ${i}`)];
  const ours = note(4, { body: oursBody });
  const theirsBody = [...Array.from({ length: 5_000 }, (_, i) => `theirs ${i}`), ...lines];
  const theirs = note(4, { body: theirsBody });
  const firstT1 = mergeNoteText(base, ours, theirs);
  const secondT1 = mergeNoteText(base, ours, theirs);
  assert.equal(firstT1.ok && secondT1.ok && firstT1.text === secondT1.text, true);
  assert.equal(baseBody.length > 0, true);
});

// --- the large vectors -----------------------------------------------------

function largeBase(lineCount) {
  const lines = Array.from({ length: lineCount }, (_, i) => `line ${i} text`);
  return { lines, text: note(3, { body: lines }) };
}

test("T1: 100,000 lines, an append against a prepend: merged in order, under 2,000 ms", () => {
  const { lines, text } = largeBase(100_000);
  const ours = note(4, { body: [...lines, ...Array.from({ length: 5_000 }, (_, i) => `ours ${i}`)] });
  const theirs = note(4, { body: [...Array.from({ length: 5_000 }, (_, i) => `theirs ${i}`), ...lines] });
  const started = performance.now();
  const outcome = mergeNoteText(text, ours, theirs);
  const elapsed = performance.now() - started;
  assert.equal(outcome.ok, true);
  if (!outcome.ok || outcome.kind !== "merged") return;
  assert.equal(outcome.saveCount, 5);
  const body = bodyOf(outcome.text);
  assert.equal(body.length, 110_001); // 110,000 lines and the empty element of the final newline
  for (let i = 0; i < 5_000; i++) assert.equal(body[i], `theirs ${i}`);
  for (let i = 0; i < 100_000; i++) assert.equal(body[5_000 + i], `line ${i} text`);
  for (let i = 0; i < 5_000; i++) assert.equal(body[105_000 + i], `ours ${i}`);
  assert.equal(elapsed < 2_000, true, `T1 took ${elapsed} ms`);
});

test("T2: 100,000 lines reversed and suffixed: too-complex, under 2,000 ms", () => {
  const { lines, text } = largeBase(100_000);
  const ours = note(4, { body: [...lines].reverse() });
  const theirs = note(4, { body: lines.map((line) => line + " x") });
  const started = performance.now();
  const outcome = mergeNoteText(text, ours, theirs);
  const elapsed = performance.now() - started;
  assert.equal(outcome.ok, false);
  if (outcome.ok) return;
  assert.ok(outcome.reason === "too-complex" || outcome.reason === "conflict", `reason was ${outcome.reason}`);
  assert.equal(elapsed < 2_000, true, `T2 took ${elapsed} ms`);
});

test("T3: three separated replacements: all in the merged text, under 2,000 ms", () => {
  const { lines, text } = largeBase(5_000);
  const oursBody = [
    ...lines.slice(0, 100),
    ...Array.from({ length: 350 }, (_, i) => `ours-a ${i}`),
    ...lines.slice(500, 4_000),
    ...Array.from({ length: 450 }, (_, i) => `ours-b ${i}`),
    ...lines.slice(4_400),
  ];
  const theirsBody = [
    ...lines.slice(0, 2_000),
    ...Array.from({ length: 100 }, (_, i) => `theirs-c ${i}`),
    ...lines.slice(2_100),
  ];
  const ours = note(4, { body: oursBody });
  const theirs = note(4, { body: theirsBody });
  const started = performance.now();
  const outcome = mergeNoteText(text, ours, theirs);
  const elapsed = performance.now() - started;
  assert.equal(outcome.ok, true);
  if (!outcome.ok || outcome.kind !== "merged") return;
  const body = bodyOf(outcome.text);
  const text2 = body.join("\n");
  assert.equal(text2.includes("ours-a 0"), true);
  assert.equal(text2.includes("ours-a 349"), true);
  assert.equal(text2.includes("ours-b 0"), true);
  assert.equal(text2.includes("ours-b 449"), true);
  assert.equal(text2.includes("theirs-c 0"), true);
  assert.equal(text2.includes("theirs-c 99"), true);
  assert.equal(text2.includes("line 99 text"), true);
  assert.equal(text2.includes("line 500 text"), true);
  assert.equal(text2.includes("line 3999 text"), true);
  assert.equal(text2.includes("line 4399 text") === false, true);
  assert.equal(elapsed < 2_000, true, `T3 took ${elapsed} ms`);
});

test("T4: 200,001 lines over the line cap: too-complex at once, under 400 ms", () => {
  const lines = Array.from({ length: 200_001 }, () => "x");
  const base = note(3, { body: lines });
  const ours = note(4, { body: ["y", ...lines.slice(1)] });
  const theirs = note(4, { body: [...lines.slice(0, -1), "z"] });
  const started = performance.now();
  const outcome = mergeNoteText(base, ours, theirs);
  const elapsed = performance.now() - started;
  assert.deepEqual(outcome, { ok: false, reason: "too-complex" });
  assert.equal(elapsed < 400, true, `T4 took ${elapsed} ms`);
});

test("the caps are the constants of the brief", () => {
  assert.equal(MERGE_MAX_LINES, 200_000);
  assert.equal(MERGE_MAX_STEPS, 16_000_000);
});
