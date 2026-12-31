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

test("an ordinary technical note still renders: snake_case words, a long task list and a table", () => {
  const words = Array.from({ length: 400 }, (_, i) => `user_account_${i}`).join(" ");
  const tasks = Array.from({ length: 300 }, (_, i) => `- [${i % 2 ? "x" : " "}] task ${i}`).join("\n");
  const rows = Array.from({ length: 100 }, (_, i) => `| row_${i} | ${i} |`).join("\n");
  const out = html(view(`${words}\n\n${tasks}\n\n| name | value |\n| --- | --- |\n${rows}\n`));
  assert.doesNotMatch(out, /shown as plain text/);
  assert.match(out, /user_account_399/);
  assert.equal(out.match(/type="checkbox"/g).length, 300);
  assert.equal(out.match(/<tr>/g).length, 101);
});

test("a note past a limit is shown as plain text, never as an error", () => {
  for (const body of ["a".repeat(65537), "]".repeat(65000), "1. ".repeat(20000), "_".repeat(6001), `${"- ".repeat(101)}a`]) {
    const out = html(view(body));
    assert.match(out, /shown as plain text/, body.slice(0, 8));
    assert.match(out, /<pre /);
    assert.doesNotMatch(out, /<article|<li>/);
  }
});
