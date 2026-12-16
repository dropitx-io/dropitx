// The dialogs' wiring, read as text as node --test has no DOM here (the same
// way components/account-key/uid-reader-wired.test.mjs reads its file): the
// "I have saved it" button must not share the Dialog's close path, a closed
// dialog must hold nothing, and the manager must close both code dialogs on a
// lock and on a different account.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const setupPath = fileURLToPath(new URL("./setup-dialog.tsx", import.meta.url));
const newCodePath = fileURLToPath(new URL("./new-recovery-code-dialog.tsx", import.meta.url));
const managerPath = fileURLToPath(new URL("./manager.tsx", import.meta.url));

/** The body of a function or effect declared at `start`, to its closing brace line. */
function block(text, start) {
  const end = text.indexOf("\n  }", start);
  assert.ok(end > start, "the block is bounded");
  return text.slice(start, end);
}

for (const [name, path] of [
  ["setup dialog", setupPath],
  ["new recovery code dialog", newCodePath],
]) {
  test(`(${name}) the "I have saved it" button does not share the Dialog's onOpenChange expression`, () => {
    const text = readFileSync(path, "utf8");
    // The label appears in a comment too; the button's own text is the last one.
    const label = text.lastIndexOf("I have saved it");
    assert.ok(label >= 0, "the button exists");
    const start = text.lastIndexOf("<Button", label);
    const end = text.indexOf("</Button>", label);
    assert.ok(start >= 0 && end > start, "the button's JSX is bounded");
    const button = text.slice(start, end);
    assert.doesNotMatch(button, /onClick=\{[^}]*change\(false\)[^}]*\}/, "the button's onClick is not change(false)");
    assert.match(button, /onClick=\{saveCode\}/, "the button calls its own handler");
  });

  test(`(${name}) the button's own handler clears the state and calls onOpenChange(false)`, () => {
    const text = readFileSync(path, "utf8");
    const start = text.indexOf("function saveCode()");
    assert.ok(start >= 0, "the button has its own handler");
    const body = block(text, start);
    assert.match(body, /mayCloseCodeDialog\([^;]*"button"\)/, "the handler closes through the button source");
    assert.match(body, /setRecoveryCode\(null\)/, "the handler clears the code");
    assert.match(body, /onOpenChange\(false\)/, "the handler calls onOpenChange(false)");
  });

  test(`(${name}) the Dialog's handler closes through the "dialog" source and cannot close a shown code`, () => {
    const text = readFileSync(path, "utf8");
    const start = text.indexOf("function change(");
    assert.ok(start >= 0, "the Dialog's handler exists");
    const body = block(text, start);
    assert.match(body, /mayCloseCodeDialog\([^;]*"dialog"\)/, 'the Dialog handler passes "dialog"');
    assert.match(body, /if \(!next && !mayCloseCodeDialog\(/, "a dialog close attempt is checked");
  });

  test(`(${name}) an effect clears the code whenever open is false`, () => {
    const text = readFileSync(path, "utf8");
    const start = text.indexOf("useEffect(() => {");
    assert.ok(start >= 0, "the file has an effect on open");
    const body = block(text, start);
    assert.match(body, /if \(open\) return;/, "the effect runs for a closed dialog");
    assert.match(body, /clearDialog\(\)/, "the effect clears through clearDialog");
  });

  test(`(${name}) mayCloseCodeDialog is used with both sources`, () => {
    const text = readFileSync(path, "utf8");
    assert.ok(text.includes("mayCloseCodeDialog("), "the rule is used");
    assert.match(text, /mayCloseCodeDialog\([^;]*"dialog"\)/);
    assert.match(text, /mayCloseCodeDialog\([^;]*"button"\)/);
  });
}

test("manager imports userChanged from lib/editor-encrypt", () => {
  const text = readFileSync(managerPath, "utf8");
  assert.match(text, /import \{ userChanged \} from "@\/lib\/editor-encrypt"/);
});

test("manager closes both code dialogs when the status becomes locked", () => {
  const text = readFileSync(managerPath, "utf8");
  const start = text.indexOf('if (status !== "locked") return;');
  assert.ok(start >= 0, "the locked effect exists");
  const body = block(text, start);
  assert.match(body, /closeCodeDialogs\(\)/, "a lock closes the code dialogs");
});

test("manager closes both code dialogs when a different account signs in", () => {
  const text = readFileSync(managerPath, "utf8");
  const start = text.indexOf("userChanged(lastNonNullUid.current, uid)");
  assert.ok(start >= 0, "the account-change check exists");
  const body = block(text, start);
  assert.match(body, /if \(!changed\) return;/, "a sign-out alone changes nothing");
  assert.match(body, /closeCodeDialogs\(\)/, "a changed account closes the code dialogs");
});

test("manager's closeCodeDialogs touches only setup and new-code", () => {
  const text = readFileSync(managerPath, "utf8");
  const start = text.indexOf("const closeCodeDialogs = useCallback(");
  assert.ok(start >= 0, "closeCodeDialogs exists");
  const body = block(text, start);
  assert.match(body, /current === "setup" \|\| current === "new-code" \? null : current/);
  assert.doesNotMatch(body, /"unlock"/);
  assert.doesNotMatch(body, /"recover"/);
  assert.doesNotMatch(body, /"change"/);
});
