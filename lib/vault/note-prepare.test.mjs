// One worker per note: time limit, failures, late answers and stop.
import { test } from "node:test";
import assert from "node:assert/strict";
import { NOTE_PARSE_MS, NOTE_WORKER_LOAD_MS, prepareNote } from "./note-prepare.ts";

function fakeWorker() {
  const worker = {
    posted: [],
    stopped: false,
    postMessage: (body) => worker.posted.push(body),
    terminate: () => (worker.stopped = true),
  };
  return worker;
}

function start(t, make) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const worker = fakeWorker();
  const answers = [];
  const cancel = prepareNote("the body", make ?? (() => worker), (tree) => answers.push(tree));
  return { worker, answers, cancel };
}

const ready = (worker) => worker.onmessage({ data: { ready: true } });
const answer = (worker, tree) => worker.onmessage({ data: { tree } });
const tree = { type: "root", children: [] };

test("the body goes to a loaded worker, which answers once and is stopped", (t) => {
  const { worker, answers } = start(t);
  assert.deepEqual(worker.posted, []);
  ready(worker);
  assert.deepEqual(worker.posted, ["the body"]);
  answer(worker, tree);
  answer(worker, tree);
  assert.deepEqual(answers, [tree]);
  assert.equal(worker.stopped, true);
});

test("a parse past the time limit stops the worker and gives plain text", (t) => {
  const { worker, answers } = start(t);
  ready(worker);
  t.mock.timers.tick(NOTE_PARSE_MS - 1);
  assert.deepEqual([answers, worker.stopped], [[], false]);
  t.mock.timers.tick(1);
  assert.deepEqual([answers, worker.stopped], [[null], true]);
  answer(worker, tree);
  assert.deepEqual(answers, [null], "a late answer is dropped");
});

test("the time limit starts when the worker has the body, not while its script loads", (t) => {
  const { worker, answers } = start(t);
  t.mock.timers.tick(NOTE_PARSE_MS + 1000);
  ready(worker);
  t.mock.timers.tick(NOTE_PARSE_MS - 1);
  assert.deepEqual(answers, []);
});

test("a worker that never loads is given up", (t) => {
  const { worker, answers } = start(t);
  t.mock.timers.tick(NOTE_WORKER_LOAD_MS);
  assert.deepEqual([answers, worker.stopped], [[null], true]);
});

test("a worker that cannot start gives plain text", (t) => {
  const { answers } = start(t, () => {
    throw new Error("blocked");
  });
  assert.deepEqual(answers, [null]);
});

test("a worker that fails gives plain text, and the error is not reported to the console", (t) => {
  const { worker, answers } = start(t);
  let prevented = false;
  worker.onerror({ preventDefault: () => (prevented = true) });
  assert.deepEqual([answers, worker.stopped, prevented], [[null], true, true]);
});

test("an unreadable answer or a refused body gives plain text", (t) => {
  const { worker, answers } = start(t);
  worker.onmessageerror({});
  assert.deepEqual([answers, worker.stopped], [[null], true]);
  const second = fakeWorker();
  second.postMessage = () => {
    throw new Error("cannot copy");
  };
  const others = [];
  prepareNote("b", () => second, (result) => others.push(result));
  ready(second);
  assert.deepEqual([others, second.stopped], [[null], true]);
});

test("a cancelled parse stops the worker and reports nothing, whatever arrives later", (t) => {
  const { worker, answers, cancel } = start(t);
  ready(worker);
  cancel();
  assert.equal(worker.stopped, true);
  answer(worker, tree);
  worker.onerror({});
  t.mock.timers.tick(NOTE_PARSE_MS + NOTE_WORKER_LOAD_MS);
  assert.deepEqual(answers, []);
});
