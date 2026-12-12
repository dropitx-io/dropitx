import { test } from "node:test";
import assert from "node:assert/strict";
import {
  getShareViewerMode,
  isHtmlArtifactShare,
  isHtmlFilename,
} from "./share-viewer-mode.ts";

test("isHtmlFilename recognises .html and .htm case-insensitively", () => {
  for (const name of ["index.html", "report.htm", "REPORT.HTML", "  page.HTM  "]) {
    assert.equal(isHtmlFilename(name), true, name);
  }
  for (const name of ["notes.md", "readme.txt", "file.pdf", "page.html.bak", "", "   ", null, undefined]) {
    assert.equal(isHtmlFilename(name), false, String(name));
  }
});

test("single HTML shares select html-artifact mode across MIME variants", () => {
  const cases = [
    { filename: "report.html", mimeType: "text/html", groupFileCount: 1 },
    { filename: "report.html", mimeType: "text/html; charset=utf-8", groupFileCount: 1 },
    { filename: "untitled", mimeType: "TEXT/HTML", groupFileCount: 0 },
    { filename: null, mimeType: " Text/Html ; charset=UTF-8 ", groupFileCount: 1 },
  ];
  for (const input of cases) {
    assert.equal(isHtmlArtifactShare(input), true, JSON.stringify(input));
    assert.equal(getShareViewerMode(input), "html-artifact", JSON.stringify(input));
  }
});

test("single .html and .htm shares with missing or octet-stream MIME select html-artifact mode", () => {
  const cases = [
    { filename: "dashboard.html", mimeType: null, groupFileCount: 1 },
    { filename: "dashboard.htm", mimeType: undefined, groupFileCount: 1 },
    { filename: "dashboard.html", mimeType: "", groupFileCount: 1 },
    { filename: "dashboard.html", mimeType: "application/octet-stream", groupFileCount: 1 },
    { filename: "dashboard.HTM", mimeType: "application/octet-stream; charset=binary", groupFileCount: 1 },
  ];
  for (const input of cases) {
    assert.equal(isHtmlArtifactShare(input), true, JSON.stringify(input));
    assert.equal(getShareViewerMode(input), "html-artifact", JSON.stringify(input));
  }
});

test("non-HTML shares stay in document mode", () => {
  const cases = [
    { filename: "notes.md", mimeType: "text/markdown", groupFileCount: 1 },
    { filename: "notes.md", mimeType: "text/markdown; charset=utf-8", groupFileCount: 1 },
    { filename: "misnamed.html", mimeType: "text/markdown", groupFileCount: 1 },
    { filename: "raw.html", mimeType: "text/plain", groupFileCount: 1 },
    { filename: "photo.png", mimeType: "image/png", groupFileCount: 1 },
    { filename: "deck.pdf", mimeType: "application/pdf", groupFileCount: 1 },
    { filename: "data.bin", mimeType: "application/octet-stream", groupFileCount: 1 },
    { filename: null, mimeType: null, groupFileCount: 1 },
  ];
  for (const input of cases) {
    assert.equal(isHtmlArtifactShare(input), false, JSON.stringify(input));
    assert.equal(getShareViewerMode(input), "document", JSON.stringify(input));
  }
});

test("multi-file group shares stay in document mode even for HTML files", () => {
  const input = { filename: "index.html", mimeType: "text/html", groupFileCount: 2 };
  assert.equal(isHtmlArtifactShare(input), false);
  assert.equal(getShareViewerMode(input), "document");
});
