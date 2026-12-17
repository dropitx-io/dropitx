// T3 + T4: how a decrypted item renders, and the name rules (design N7/N8).
// Run from dropitx-fe/: node --test lib/item-display.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { displayName, downloadFileName, renderMode } from "./item-display.ts";

const meta = (over) => ({ v: 1, name: "item", mime: "text/plain", kind: "text", ...over });

test("renderMode picks by kind, size and mime", () => {
  assert.equal(renderMode(meta({ mime: "text/markdown" }), 100), "markdown");
  assert.equal(renderMode(meta({ mime: "text/markdown" }), 1048577), "too-large-text");
  assert.equal(renderMode(meta({ mime: "text/html" }), 100), "source");
  assert.equal(renderMode(meta({ mime: "text/plain" }), 100), "text");
  assert.equal(renderMode(meta({ mime: "application/pdf", kind: "binary" }), 100), "download");
  // kind wins, whatever the mime says
  assert.equal(renderMode(meta({ mime: "text/markdown", kind: "binary" }), 100), "download");
  assert.equal(renderMode(meta({ mime: "text/xml" }), 100), "text");
  assert.equal(renderMode(meta({ mime: "text/markdown" }), 1048576), "markdown", "1 MiB exactly still shows");
});

test("displayName strips controls, bidi overrides and whitespace runs", () => {
  // The controls go first (newlines and tabs among them), then whitespace runs collapse.
  assert.equal(displayName(meta({ name: "a\nb\tc\u0085d\u202Ee" }), "s"), "abcde");
  assert.equal(displayName(meta({ name: "a b  c" }), "s"), "a b c", "a whitespace run becomes one space");
  assert.equal(displayName(meta({ name: "name\u202Eevac.exe" }), "s"), "nameevac.exe");
  assert.equal(displayName(meta({ name: "  spaced   out  " }), "s"), "spaced out");
  assert.equal(displayName(meta({ name: "" }), "s"), "Encrypted page");
  assert.equal(displayName(meta({ name: "\u0000\u202E" }), "s"), "Encrypted page", "a name of only control characters");
});

test("downloadFileName sanitises for the file system", () => {
  assert.equal(downloadFileName(meta({ name: "name\u202Eevac.exe" }), "s"), "nameevac.exe.txt", "plain text always gains its extension");
  assert.equal(downloadFileName(meta({ name: "a/b\\c.txt" }), "s"), "abc.txt");
  assert.equal(downloadFileName(meta({ name: ".." }), "testslug"), "testslug", "an empty result falls back to the slug");
  assert.equal(downloadFileName(meta({ name: "a/../../b" }), "testslug"), "ab.txt", "a text result with no extension gains one");
  assert.equal(downloadFileName(meta({ name: "name...", mime: "application/pdf", kind: "binary" }), "s"), "name", "trailing dots go");
  assert.equal(downloadFileName(meta({ name: "" }), "s"), "Encrypted page.txt", "the fallback name gains the text extension");
  const long = "x".repeat(1024);
  const cut = downloadFileName(meta({ name: long, mime: "application/pdf", kind: "binary" }), "s");
  assert.equal([...cut].length, 200);
  assert.equal(cut, "x".repeat(200));
  const cutText = downloadFileName(meta({ name: long }), "s");
  assert.equal(cutText, `${"x".repeat(200)}.txt`, "a cut text name still gains its extension");
});

test("downloadFileName adds an extension by mime for text kinds only", () => {
  assert.equal(downloadFileName(meta({ mime: "text/markdown", name: "readme" }), "s"), "readme.md");
  assert.equal(downloadFileName(meta({ mime: "text/html", name: "page" }), "s"), "page.html");
  assert.equal(downloadFileName(meta({ mime: "text/plain", name: "notes" }), "s"), "notes.txt");
  assert.equal(downloadFileName(meta({ mime: "application/json", name: "data" }), "s"), "data");
  assert.equal(downloadFileName(meta({ mime: "text/markdown", kind: "binary", name: "blob" }), "s"), "blob");
  assert.equal(downloadFileName(meta({ mime: "text/plain", name: "keep.txt" }), "s"), "keep.txt", "an existing extension stays");
});

test("displayName removes zero-width, isolate, tag and variation-selector characters", () => {
  assert.equal(displayName(meta({ name: "a\u200Bb\u200Cc\u200Dd\u2060e" }), "s"), "abcde", "zero-width characters go");
  assert.equal(displayName(meta({ name: "a\uFEFFb\u061Cc\u200Ed" }), "s"), "abcd", "the byte order mark, the Arabic letter mark and the bidi isolate go");
  assert.equal(displayName(meta({ name: "a\u{E0041}b\uFE0Fc" }), "s"), "abc", "a tag character and a variation selector go");
  assert.equal(displayName(meta({ name: "\u200B\uFE0F" }), "s"), "Encrypted page", "a name of only invisible characters");
});

test("a text item's download name always ends with its mime's extension", () => {
  assert.equal(downloadFileName(meta({ name: "invoice.pdf", mime: "text/html" }), "s"), "invoice.pdf.html", "HTML bytes never travel under a PDF name");
  assert.equal(downloadFileName(meta({ name: "x", mime: "text/html" }), "s"), "x.html");
  assert.equal(downloadFileName(meta({ name: "notes.md", mime: "text/markdown" }), "s"), "notes.md", "the right extension stays");
  assert.equal(downloadFileName(meta({ name: "x.exe", mime: "text/plain" }), "s"), "x.exe.txt");
  assert.equal(
    downloadFileName(meta({ name: "setup.exe", mime: "application/pdf", kind: "binary" }), "s"),
    "setup.exe",
    "a binary item keeps its name",
  );
});
