// The Markdown guard (brief 1.3): G1 to G7.
import { test } from "node:test";
import assert from "node:assert/strict";
import { MARKDOWN_MAX_BYTES, MARKDOWN_MAX_NESTING, MARKDOWN_MAX_TRIGGERS, canRenderMarkdown } from "./markdown-guard.ts";

test("G1: 64 KiB of plain text renders", () => {
  const body = "a".repeat(MARKDOWN_MAX_BYTES);
  assert.equal(canRenderMarkdown(body), true);
  const words = "word ".repeat(MARKDOWN_MAX_BYTES / 5 - 1) + "word";
  assert.equal(canRenderMarkdown(words), true);
});

test("G2: 64 KiB and one byte does not render", () => {
  const body = "a".repeat(MARKDOWN_MAX_BYTES + 1);
  assert.equal(canRenderMarkdown(body), false);
});

test("G3: 6,000 trigger characters render, 6,001 do not", () => {
  assert.equal(MARKDOWN_MAX_TRIGGERS, 6000);
  assert.equal(canRenderMarkdown("|".repeat(MARKDOWN_MAX_TRIGGERS)), true);
  assert.equal(canRenderMarkdown("*".repeat(MARKDOWN_MAX_TRIGGERS)), true);
  assert.equal(canRenderMarkdown(">".repeat(MARKDOWN_MAX_TRIGGERS)), true);
  assert.equal(canRenderMarkdown("[".repeat(MARKDOWN_MAX_TRIGGERS)), true);
  assert.equal(canRenderMarkdown("|".repeat(MARKDOWN_MAX_TRIGGERS + 1)), false);
  assert.equal(canRenderMarkdown("[".repeat(MARKDOWN_MAX_TRIGGERS + 1)), false);
});

test("G4: the limit counts UTF-8 bytes, not code units", () => {
  // 30,000 two-unit characters (emoji): 60,000 UTF-16 units and 30,000 code
  // points are both under the limits, but 120,000 UTF-8 bytes are not.
  const emoji = "\u{1F600}";
  const body = emoji.repeat(30_000);
  assert.equal([...body].length, 30_000);
  assert.equal(body.length, 60_000);
  assert.equal(canRenderMarkdown(body), false);
});

test("G5: `]`, `_` and `~` count too, in one budget with the others", () => {
  for (const trigger of ["]", "_", "~"]) {
    assert.equal(canRenderMarkdown(trigger.repeat(MARKDOWN_MAX_TRIGGERS)), true, trigger);
    assert.equal(canRenderMarkdown(trigger.repeat(MARKDOWN_MAX_TRIGGERS + 1)), false, trigger);
  }
  assert.equal(canRenderMarkdown("]".repeat(MARKDOWN_MAX_TRIGGERS) + "_"), false);
});

test("G6: more than 100 list markers in front of one line do not render", () => {
  assert.equal(MARKDOWN_MAX_NESTING, 100);
  for (const marker of ["- ", "+ ", "* ", "1. ", "1) ", "-\t", "> - "]) {
    assert.equal(canRenderMarkdown(`${marker.repeat(MARKDOWN_MAX_NESTING)}a`), true, marker);
    assert.equal(canRenderMarkdown(`${marker.repeat(MARKDOWN_MAX_NESTING + 1)}a`), false, marker);
    assert.equal(canRenderMarkdown(`# Title\r\ntext\r${marker.repeat(MARKDOWN_MAX_NESTING + 1)}a`), false, marker);
  }
});

test("G7: ordinary lists, quotes and many lines of them still render", () => {
  const note = "- one\n  - two\n    1. three\n> - [ ] task\n\n---\n\n- - -\n\nx - y - z, v1. 2. 3.\n";
  assert.equal(canRenderMarkdown(note), true);
  assert.equal(canRenderMarkdown(`${"- ".repeat(MARKDOWN_MAX_NESTING)}a\n`.repeat(20)), true);
});
