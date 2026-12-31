// The worker's parse: what it refuses, so the page only draws what it can.
import { test } from "node:test";
import assert from "node:assert/strict";
import { NOTE_MAX_TABLE_CELLS, estimateTableCells, noteTree } from "./note-tree.ts";

const table = (columns, rows) => `${"|a".repeat(columns)}\n${"|-".repeat(columns)}\n${"b\n".repeat(rows)}`;

test("a small table file with a huge number of cells is refused before the parse", () => {
  for (const body of [table(200, 500), table(200, 1500), table(200, 8000), table(1000, 4000)]) {
    assert.ok(estimateTableCells(body) > NOTE_MAX_TABLE_CELLS);
    const before = performance.now();
    assert.ok(noteTree(body) === null);
    assert.ok(performance.now() - before < 200, "no parse");
  }
});

test("the estimate follows quotes, markers, other line ends and tables without outer pipes", () => {
  const rows = "b\n".repeat(400);
  assert.ok(estimateTableCells(`> a|a|a\n> -|-|-\n${"> b\n".repeat(400)}`) >= 1200);
  assert.ok(estimateTableCells(`- |a|a|\n  |:-|-:|\n${rows}`) >= 800);
  assert.ok(estimateTableCells("|a|a|\r|-|-|\r" + "b\r".repeat(400)) >= 800);
  assert.ok(estimateTableCells("|a|a|\r\n|-|-|\r\n" + "b\r\n".repeat(400)) >= 800);
  // A blank line ends the table: the lines after it make no cells.
  assert.ok(estimateTableCells(`|a|a|\n|-|-|\n|b|b|\n\n${rows}`) < 10);
  assert.equal(estimateTableCells(`# Title\n\ntext - with | pipes\n${rows}`), 0);
});

test("an ordinary note and a 12 x 400 table give a tree, without source positions", () => {
  for (const body of ["# Title\n\ntext\n\n- a\n- b\n", table(12, 400)]) {
    const tree = noteTree(body);
    assert.equal(tree.type, "root");
    assert.doesNotMatch(JSON.stringify(tree), /"position"/);
    assert.deepEqual(structuredClone(tree), tree);
  }
});

test("a result past the node, depth or text limit is refused", () => {
  assert.ok(noteTree("a\n\n".repeat(12_000)) === null, "nodes");
  assert.ok(noteTree(`${"> ".repeat(260)}a`) === null, "depth");
  assert.ok(noteTree(`[x]: https://example.test/${"a".repeat(2000)}\n\n${"[x] ".repeat(300)}`) === null, "text");
  // Just inside each limit, the same shapes pass.
  assert.ok(noteTree("a\n\n".repeat(2000)));
  assert.ok(noteTree(`${"> ".repeat(100)}a`));
  assert.ok(noteTree(`[x]: https://example.test/${"a".repeat(2000)}\n\n${"[x] ".repeat(30)}`));
});

test("a parser error gives null, and nothing is thrown or logged", (t) => {
  const logged = ["log", "warn", "error"].map((level) => t.mock.method(console, level));
  assert.equal(noteTree(null), null);
  assert.deepEqual(logged.map((method) => method.mock.callCount()), [0, 0, 0]);
});
