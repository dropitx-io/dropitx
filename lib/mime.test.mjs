// Run from the repo root: node --test lib/mime.test.mjs
// G3: a share stored as "text/markdown; charset=utf-8" must still render as markdown.
import { test } from "node:test";
import assert from "node:assert/strict";
import { baseMime, isHtmlMime, isMarkdownMime } from "./mime.ts";

test("baseMime drops parameters, whitespace and case", () => {
  assert.equal(baseMime("text/markdown; charset=utf-8"), "text/markdown");
  assert.equal(baseMime(" Text/Markdown ;charset=UTF-8"), "text/markdown");
  assert.equal(baseMime("text/html"), "text/html");
  assert.equal(baseMime(""), "");
  assert.equal(baseMime(null), "");
  assert.equal(baseMime(undefined), "");
});

test("markdown is recognised with or without a charset", () => {
  for (const mime of ["text/markdown", "text/markdown; charset=utf-8", "TEXT/MARKDOWN;charset=utf-8"]) {
    assert.equal(isMarkdownMime(mime), true, mime);
  }
  for (const mime of ["text/html", "text/plain; charset=utf-8", "text/markdownx", "", null, undefined]) {
    assert.equal(isMarkdownMime(mime), false, String(mime));
  }
});

test("html is recognised with or without a charset", () => {
  assert.equal(isHtmlMime("text/html; charset=utf-8"), true);
  assert.equal(isHtmlMime("text/html"), true);
  assert.equal(isHtmlMime("text/markdown"), false);
  assert.equal(isHtmlMime(undefined), false);
});
