// The reader's worker: stopped on every way out of a note, and it stays in the worker.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { mount, runHooksOf, standIn } from "../../lib/test-support/component-harness.mjs";

const workers = [];
standIn("@/components/vault/note-worker", {
  createNoteWorker: () => {
    const worker = { posted: [], stopped: false, postMessage: (body) => worker.posted.push(body), terminate: () => (worker.stopped = true) };
    workers.push(worker);
    return worker;
  },
});
runHooksOf("components/vault/use-note-tree.ts");
const { useNoteTree } = await import("./use-note-tree.ts");

const listeners = new Map();
globalThis.window = {
  addEventListener: (type, listener) => listeners.set(type, listener),
  removeEventListener: (type, listener) => listeners.get(type) === listener && listeners.delete(type),
};

const tree = { type: "root", children: [{ type: "text", value: "secret-words" }] };
const deliver = (worker) => {
  worker.onmessage({ data: { ready: true } });
  worker.onmessage({ data: { tree } });
};
const open = (body) => {
  workers.length = 0;
  const note = { body };
  return { note, mounted: mount(() => useNoteTree(note.body)) };
};

test("the reader leaving the screen (lock, account switch, sign-out) stops the worker", () => {
  const { mounted } = open("first");
  assert.equal(mounted.output, undefined);
  workers[0].onmessage({ data: { ready: true } });
  mounted.unmount();
  assert.equal(workers[0].stopped, true);
  assert.equal(listeners.size, 0);
  workers[0].onmessage({ data: { tree } });
  assert.equal(mounted.output, undefined, "a late answer is dropped");
});

test("opening another note stops the worker, and the old answer is never shown", () => {
  const { note, mounted } = open("first");
  note.body = "second";
  mounted.render();
  assert.equal(workers[0].stopped, true);
  deliver(workers[0]);
  assert.equal(mounted.render(), undefined);
  deliver(workers[1]);
  assert.equal(mounted.render(), tree);
  note.body = "third";
  assert.equal(mounted.render(), undefined, "the last note's tree is not shown for the next");
  mounted.unmount();
});

test("hiding the page stops the worker and drops the tree; a page kept for Back starts again", () => {
  const { mounted } = open("first");
  listeners.get("pagehide")();
  assert.equal(workers[0].stopped, true);
  deliver(workers[0]);
  assert.equal(mounted.render(), undefined);
  listeners.get("pageshow")({ persisted: false });
  assert.equal(workers.length, 1);
  listeners.get("pageshow")({ persisted: true });
  assert.equal(workers.length, 2);
  deliver(workers[1]);
  assert.equal(mounted.render(), tree);
  listeners.get("pagehide")();
  assert.equal(mounted.render(), undefined);
  mounted.unmount();
});

test("a note that is not to be parsed gets no worker", () => {
  const { mounted } = open(null);
  assert.equal(workers.length, 0);
  mounted.unmount();
});

test("the worker script has no request, storage, cache or log, and the page never parses a note", () => {
  const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
  for (const path of ["./note-parse.worker.ts", "../../lib/vault/note-tree.ts"]) {
    assert.doesNotMatch(read(path), /\b(fetch|XMLHttpRequest|WebSocket|EventSource|importScripts|indexedDB|localStorage|sessionStorage|caches|console|BroadcastChannel|sendBeacon)\b/, path);
  }
  for (const path of ["./note-reader.tsx", "./use-note-tree.ts", "./note-worker.ts", "../../lib/vault/note-prepare.ts"]) {
    assert.doesNotMatch(read(path), /\bnoteTree\b|remark-parse|remarkGfm|remark-gfm/, path);
  }
});
