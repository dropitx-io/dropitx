// Run from the repo root: node --test lib/editor-extensions/image-preview.test.mjs
// Code scanning alert 3: an image address is rendered only when it is http, https or
// relative to the page; data:, javascript: and every other scheme is refused.
import { test } from "node:test";
import assert from "node:assert/strict";
import { isRenderableImageUrl } from "./image-url.ts";

const page = "https://dropitx.example/editor";

test("http, https and page-relative addresses are rendered", () => {
  for (const url of [
    "https://cdn.example.com/a.png",
    "http://localhost:3000/a.png",
    "/static/a.png",
    "a.png",
    "//cdn.example.com/a.png",
    "HTTPS://EXAMPLE.COM/a.png",
    "not a url",
  ]) {
    assert.equal(isRenderableImageUrl(url, page), true, url);
  }
});

test("data:, javascript: and every other scheme or unparsable address is refused", () => {
  for (const url of [
    "data:image/png;base64,AAAA",
    "DATA:image/png;base64,AAAA",
    " javascript:alert(1)",
    "java\tscript:alert(1)",
    "javascript:alert(1)",
    "vbscript:msgbox(1)",
    "blob:https://example.com/1",
    "file:///etc/passwd",
    "ftp://example.com/a.png",
    "c:\\x",
    "",
  ]) {
    assert.equal(isRenderableImageUrl(url, page), false, url);
  }
});
