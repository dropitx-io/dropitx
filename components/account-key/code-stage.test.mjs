// The pure close rule of the code stage, on its four outcomes: while a
// recovery code is on screen only the dialog's own button closes it, and
// without a code on screen every close attempt goes through.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mayCloseCodeDialog } from "./code-stage.ts";

test("a code on screen and a dialog-sourced attempt (Escape, overlay, close control) may not close", () => {
  assert.equal(mayCloseCodeDialog(true, "dialog"), false);
});

test("a code on screen and the button's own attempt closes", () => {
  assert.equal(mayCloseCodeDialog(true, "button"), true);
});

test("no code on screen: a dialog-sourced attempt closes (the form stage keeps its Cancel)", () => {
  assert.equal(mayCloseCodeDialog(false, "dialog"), true);
});

test("no code on screen: a button-sourced attempt closes", () => {
  assert.equal(mayCloseCodeDialog(false, "button"), true);
});
