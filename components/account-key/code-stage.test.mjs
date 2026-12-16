// The pure close rule of the code stage, on its eight outcomes: while a
// recovery code is on screen or is being made, only the dialog's own button
// closes it; with neither, every close attempt goes through.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mayCloseCodeDialog } from "./code-stage.ts";

test("mayCloseCodeDialog on its eight outcomes, as one table", () => {
  const outcomes = [];
  for (const codeShown of [true, false]) {
    for (const makingCode of [true, false]) {
      for (const source of ["button", "dialog"]) {
        outcomes.push({ codeShown, makingCode, source, mayClose: mayCloseCodeDialog(codeShown, makingCode, source) });
      }
    }
  }
  assert.deepEqual(outcomes, [
    { codeShown: true, makingCode: true, source: "button", mayClose: true },
    { codeShown: true, makingCode: true, source: "dialog", mayClose: false },
    { codeShown: true, makingCode: false, source: "button", mayClose: true },
    { codeShown: true, makingCode: false, source: "dialog", mayClose: false },
    { codeShown: false, makingCode: true, source: "button", mayClose: true },
    { codeShown: false, makingCode: true, source: "dialog", mayClose: false },
    { codeShown: false, makingCode: false, source: "button", mayClose: true },
    { codeShown: false, makingCode: false, source: "dialog", mayClose: true },
  ]);
});
