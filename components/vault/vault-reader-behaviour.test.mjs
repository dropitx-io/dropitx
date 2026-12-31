import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { findAll, mount, runHooksOf, standIn } from "../../lib/test-support/component-harness.mjs";

// The worker, run by hand: it gets the body and answers when the test says so.
let started = null;
standIn("@/components/vault/note-worker", {
  createNoteWorker: () => (started = { postMessage: (body) => (started.body = body), terminate: () => {} }),
});
runHooksOf("components/vault/note-reader.tsx", "components/vault/use-note-tree.ts");
const { default: ReactMarkdown } = await import("react-markdown");
const { default: remarkGfm } = await import("remark-gfm");
const { noteTree } = await import("../../lib/vault/note-tree.ts");
const { NoteReader } = await import("./note-reader.tsx");
globalThis.window = { addEventListener: () => {}, removeEventListener: () => {} };

const view = (text, more = {}) => ({
  id: "i1", text, marks: [], problems: [], unreadable: false, conflictCopy: false, pending: false, neverPush: false, ...more,
});
/** The mounted reader, after its worker (if it started one) has answered. */
function read(note) {
  started = null;
  const mounted = mount(() => NoteReader({ view: note }));
  if (started) {
    started.onmessage({ data: { ready: true } });
    started.onmessage({ data: structuredClone({ tree: noteTree(started.body) }) });
    mounted.render();
  }
  return mounted;
}
const html = (note) => renderToStaticMarkup(read(note).output);

test("until the worker answers, a status line stands where the note will be", () => {
  started = null;
  const out = renderToStaticMarkup(mount(() => NoteReader({ view: view("secret-words") })).output);
  assert.match(out, /role="status"[^>]*>Preparing this note…</);
  assert.doesNotMatch(out, /secret-words|shown as plain text/);
  assert.equal(started !== null, true);
});

test("the worker's tree draws the same page as react-markdown's own parse did", () => {
  const body = [
    "# One", "## Two", "text **bold** *em* ~~gone~~ `code` &amp; <b>raw</b> <script>x()</script>", "<div>\nblock\n</div>",
    "![pic](https://t.test/a.png) [ok](https://e.test/a?b=1&c=2) [bad](javascript:alert(1)) <https://e.test> www.e.test a@b.test",
    "[ref][r] and a note[^1].  \nhard break", '[r]: https://e.test/ref "Title"', "[^1]: The footnote.",
    "- [x] done\n- [ ] open\n  1. inner\n\n3) three", "> quote\n> > deeper", "```js\nconst a = 1;\n```", "---",
    "| l | c | r |\n|:--|:-:|--:|\n| 1 | 2 |\n| 4 | 5 | 6 | 7 |",
  ].join("\n\n");
  const shown = read(view(body)).output;
  const [markdown] = findAll(shown, ReactMarkdown);
  const before = renderToStaticMarkup(createElement(ReactMarkdown, { remarkPlugins: [remarkGfm], components: markdown.props.components }, body));
  assert.equal(renderToStaticMarkup(markdown), before);
  assert.match(before, /<table>/);
});

test("when the worker gives no tree, the note is plain text, with a notice true for every reason", () => {
  started = null;
  const mounted = mount(() => NoteReader({ view: view("**words**") }));
  started.onerror({});
  const out = renderToStaticMarkup(mounted.render());
  assert.match(out, /shown as plain text because it could not be formatted here\./);
  assert.match(out, /<pre [^>]*>\*\*words\*\*<\/pre>/);
  assert.doesNotMatch(out, /<article|large/);
});

test("an image gets no address to load, and a link no href", () => {
  const out = html(view("![chart](https://tracker.test/a.png)\n\n[site](https://example.test/x)"));
  assert.match(out, /Image not shown: chart/);
  assert.doesNotMatch(out, /<img|<a |src=|href=|tracker\.test/);
});

test("an unreadable note shows none of its text", () => {
  assert.doesNotMatch(html(view("secret-words", { unreadable: true })), /secret-words/);
});

test("a link opens only with http or https, and only after a confirm", () => {
  const [markdown] = findAll(read(view("x")).output, ReactMarkdown);
  const asked = [];
  const opened = [];
  let answer = true;
  Object.assign(globalThis.window, { confirm: (text) => (asked.push(text), answer), open: (...args) => opened.push(args) });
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
