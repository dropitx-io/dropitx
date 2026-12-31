import assert from "node:assert/strict";
import { test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { findAll, mount, runHooksOf } from "../../lib/test-support/component-harness.mjs";

runHooksOf("components/vault/note-reader.tsx");
const { default: ReactMarkdown } = await import("react-markdown");
const { NoteReader } = await import("./note-reader.tsx");

const view = (text, more = {}) => ({
  id: "i1", text, marks: [], problems: [], unreadable: false, conflictCopy: false, pending: false, neverPush: false, ...more,
});
const html = (note) => renderToStaticMarkup(mount(() => NoteReader({ view: note })).output);

test("an image gets no address to load, and a link no href", () => {
  const out = html(view("![chart](https://tracker.test/a.png)\n\n[site](https://example.test/x)"));
  assert.match(out, /Image not shown: chart/);
  assert.doesNotMatch(out, /<img|<a |src=|href=|tracker\.test/);
});

test("an unreadable note shows none of its text", () => {
  assert.doesNotMatch(html(view("secret-words", { unreadable: true })), /secret-words/);
});

test("a link opens only with http or https, and only after a confirm", () => {
  const [markdown] = findAll(mount(() => NoteReader({ view: view("x") })).output, ReactMarkdown);
  const asked = [];
  const opened = [];
  let answer = true;
  globalThis.window = { confirm: (text) => (asked.push(text), answer), open: (...args) => opened.push(args) };
  const click = (href) => markdown.props.components.a({ node: { properties: { href } }, children: "l" }).props.onClick();

  for (const href of ["javascript:alert(1)", "data:text/html,x", "file:///etc/hosts", "mailto:a@b.test", "/relative", ""]) click(href);
  assert.deepEqual([asked, opened], [[], []]);

  answer = false;
  click("https://example.test/a");
  assert.equal(opened.length, 0);
  answer = true;
  click("https://example.test/a");
  assert.deepEqual(opened, [["https://example.test/a", "_blank", "noopener,noreferrer"]]);
});
