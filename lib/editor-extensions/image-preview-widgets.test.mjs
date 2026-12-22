// Run from the repo root: node --test lib/editor-extensions/image-preview-widgets.test.mjs
// The widget decorations the image preview extension hands to the view: one
// inline widget per image off the cursor line, none inside code, none for an
// address isRenderableImageUrl refuses, none for an uploading- placeholder.
// Every widget must be an inline widget: @codemirror/view refuses a block
// widget that a view plugin provides (RangeError "Block decorations may not be
// specified via plugins"), so a block widget here stops the editor from
// opening any document that has an image.
import { test } from "node:test";
import assert from "node:assert/strict";
import { EditorState, EditorSelection } from "@codemirror/state";
import { ensureSyntaxTree } from "@codemirror/language";
import { markdown } from "@codemirror/lang-markdown";
import {
  buildImagePreviewDecorations,
  imagePreviewExtension,
} from "./image-preview.ts";

const page = "https://dropitx.example/editor";

const doc = [
  "# Notes",
  "",
  "![a](https://cdn.example.com/a.png)",
  "![x](https://cdn.example.com/x.png) text ![y](https://cdn.example.com/y.png)",
  "",
  "```md",
  "![fenced](https://cdn.example.com/fenced.png)",
  "```",
  "",
  "![data](data:image/png;base64,AAAA)",
  "![js](javascript:alert(1))",
  "![upload](uploading-V1StGXR8_Z5jdHi6B)",
  "",
  "cursor line ![cursor](https://cdn.example.com/cursor.png) more text",
  "",
  "tail",
].join("\n");

const state = EditorState.create({
  doc,
  selection: EditorSelection.cursor(doc.indexOf("cursor line") + 4),
  extensions: [markdown(), imagePreviewExtension()],
});

function widgetDecorations(stateArg) {
  // The parser must have finished before the decorations are read, the same
  // finished tree the editor has once its idle-time parsing is done.
  ensureSyntaxTree(stateArg, stateArg.doc.length, 5000);
  const decorations = buildImagePreviewDecorations(stateArg, page, [
    { from: 0, to: stateArg.doc.length },
  ]);
  const found = [];
  decorations.between(0, stateArg.doc.length, (from, to, deco) => {
    if (deco.widget) found.push({ from, to, block: deco.block, url: deco.widget.url });
  });
  return found;
}

test("every widget decoration the extension provides is an inline widget", () => {
  const found = widgetDecorations(state);
  assert.ok(found.length > 0, "the extension provides no widgets at all");
  for (const w of found) {
    assert.equal(
      w.block,
      false,
      `the widget for ${w.url} must not be a block widget`
    );
  }
});

test("exactly one widget per image off the cursor line", () => {
  const found = widgetDecorations(state);
  assert.deepEqual(
    found.map((w) => w.from).sort((a, b) => a - b),
    ["![a]", "![x]", "![y]"]
      .map((needle) => doc.indexOf(needle))
      .sort((a, b) => a - b),
    "the widgets are exactly one per off-cursor-line image"
  );
  for (const url of [
    "https://cdn.example.com/a.png",
    "https://cdn.example.com/x.png",
    "https://cdn.example.com/y.png",
  ]) {
    assert.equal(
      found.filter((w) => w.url === url).length,
      1,
      `${url} must have exactly one widget`
    );
  }
});

test("no widget on the cursor line, and it returns when the cursor moves away", () => {
  const cursorLine = state.doc.lineAt(state.selection.main.head);
  for (const w of widgetDecorations(state)) {
    assert.ok(
      w.from < cursorLine.from || w.from > cursorLine.to,
      `a widget at ${w.from} sits on the cursor line ${cursorLine.from}-${cursorLine.to}`
    );
  }
  const moved = state.update({ selection: { anchor: 0 } }).state;
  const movedFound = widgetDecorations(moved);
  assert.ok(
    movedFound.some((w) => w.from === doc.indexOf("![cursor]")),
    "the cursor-line image has no widget once the cursor moved away"
  );
  assert.equal(movedFound.length, 4, "a, x, y and the former cursor-line image");
});

test("no widget for an address isRenderableImageUrl refuses", () => {
  const found = widgetDecorations(state);
  for (const needle of ["![data]", "![js]"]) {
    assert.ok(
      !found.some((w) => w.from === doc.indexOf(needle)),
      `${needle} must not get a widget`
    );
  }
});

test("no widget for an uploading- placeholder", () => {
  const found = widgetDecorations(state);
  assert.ok(
    !found.some((w) => w.from === doc.indexOf("![upload]")),
    "an uploading- placeholder must not get a widget"
  );
  assert.ok(!found.some((w) => w.url.startsWith("uploading-")));
});

test("no widget for an image inside a fenced code block", () => {
  const found = widgetDecorations(state);
  assert.ok(
    !found.some((w) => w.from === doc.indexOf("![fenced]")),
    "an image inside a fenced code block must not get a widget"
  );
});
