// The dialogs' wiring, read as text as node --test has no DOM here (the same
// way components/account-key/uid-reader-wired.test.mjs reads its file): the
// "I have saved it" button must not share the Dialog's close path, a dialog
// must not close while its write is in flight (Escape, Cancel, or the lock),
// an answer must enter only the dialog instance that asked for it, and the
// manager and the Copy link button must close their dialogs whenever the
// signed-in uid changes, a sign-out included — the lock rule lives in the
// dialogs, not here any more. Round 4: every dialog is keyed on its own name
// and the uid, and no two dialogs of one mount share a key.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const setupPath = fileURLToPath(new URL("./setup-dialog.tsx", import.meta.url));
const newCodePath = fileURLToPath(new URL("./new-recovery-code-dialog.tsx", import.meta.url));
const managerPath = fileURLToPath(new URL("./manager.tsx", import.meta.url));
const copyLinkPath = fileURLToPath(new URL("../links/copy-link-button.tsx", import.meta.url));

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

  test(`(${name}) the Dialog's handler passes busy to the rule, and cannot close a shown code or a flight`, () => {
    const text = readFileSync(path, "utf8");
    const start = text.indexOf("function change(");
    assert.ok(start >= 0, "the Dialog's handler exists");
    const body = block(text, start);
    assert.match(
      body,
      /mayCloseCodeDialog\(Boolean\(recoveryCode\), busy, "dialog"\)/,
      'the Dialog handler passes (recoveryCode, busy, "dialog")',
    );
    assert.match(body, /if \(!next && !mayCloseCodeDialog\(/, "a dialog close attempt is checked");
  });

  test(`(${name}) the Cancel button is disabled while the write is in flight and keeps change(false)`, () => {
    const text = readFileSync(path, "utf8");
    const label = text.indexOf("Cancel");
    assert.ok(label >= 0, "the Cancel button exists");
    const start = text.lastIndexOf("<Button", label);
    const end = text.indexOf("</Button>", label);
    assert.ok(start >= 0 && end > start, "the Cancel button's JSX is bounded");
    const button = text.slice(start, end);
    assert.match(button, /disabled=\{busy\}/, "the Cancel button is disabled while busy");
    assert.match(button, /onClick=\{\(\) => change\(false\)\}/, "the Cancel button keeps calling change(false)");
  });

  test(`(${name}) an effect clears the code whenever open is false, and raises the instance`, () => {
    const text = readFileSync(path, "utf8");
    const start = text.indexOf("useEffect(() => {");
    assert.ok(start >= 0, "the file has an effect on open");
    const body = block(text, start);
    assert.match(body, /if \(open\) return;/, "the effect runs for a closed dialog");
    assert.match(body, /instance\.current \+= 1;/, "the effect raises the dialog instance");
    assert.match(body, /clearDialog\(\)/, "the effect clears through clearDialog");
  });

  test(`(${name}) the lock effect closes only when locked and open, and a flight in flight is exempt`, () => {
    const text = readFileSync(path, "utf8");
    const idx = text.indexOf('status !== "locked"');
    assert.ok(idx >= 0, "the lock effect exists");
    const start = text.lastIndexOf("useEffect(() => {", idx);
    const depMatch = text.slice(start).match(/\}, \[([a-zA-Z, ]+)\]\);/);
    assert.ok(depMatch, "the lock effect has a dependency list");
    const body = block(text, start);
    assert.match(body, /if \(status !== "locked"\) return;/, "the effect returns unless the status is locked");
    assert.match(body, /if \(!open\) return;/, "the effect returns unless the dialog is open");
    assert.match(body, /if \(inFlight\.current\) return;/, "the effect returns while a flow is in flight");
    assert.match(body, /onOpenChangeRef\.current\(false\)/, "the effect closes through onOpenChange(false)");
    assert.equal(depMatch[1], "status, open", "the dependency list is [status, open]");
    assert.doesNotMatch(depMatch[1], /busy/, "busy is not in the dependency list");
  });

  test(`(${name}) the flow handler captures the instance before its first await and guards every adoption after an await`, () => {
    const text = readFileSync(path, "utf8");
    const handlerName = text.includes("async function handleSetup(") ? "handleSetup" : "handleGenerate";
    const start = text.indexOf(`async function ${handlerName}(`);
    assert.ok(start >= 0, "the flow handler exists");
    const body = block(text, start);
    const lines = body.split("\n");
    const firstAwait = lines.findIndex((line) => line.includes("await "));
    assert.ok(firstAwait >= 0, "the handler awaits");
    const capture = lines.findIndex((line) => line.includes("const askedBy = instance.current;"));
    assert.ok(capture >= 0 && capture < firstAwait, "the instance is captured before the first await");
    let lastAwait = -1;
    for (const [i, line] of lines.entries()) {
      if (line.includes("await ")) {
        lastAwait = i;
        continue;
      }
      if (lastAwait >= 0 && /setRecoveryCode\(|setError\(/.test(line)) {
        // Between the closest await before this adoption and the adoption
        // itself, the guard must stand, with no await between guard and adoption.
        let guarded = false;
        for (let j = i - 1; j > lastAwait; j--) {
          if (lines[j].includes("instance.current !== askedBy")) {
            guarded = true;
            break;
          }
        }
        assert.ok(guarded, `the adoption on "${line.trim()}" stands behind the instance guard`);
      }
    }
    const fin = body.indexOf("} finally {");
    assert.ok(fin >= 0, "the handler has a finally");
    const finBody = body.slice(fin);
    assert.match(finBody, /setBusy\(false\)/, "the finally sets busy false");
    assert.doesNotMatch(finBody, /inFlight\.current = false/, "the finally does not clear the in-flight ref: the lock render and the answer can land in one pass, and the lock effect must still see the flight there");
  });

  test(`(${name}) the in-flight ref falls when busy has reached a commit, after the lock effect`, () => {
    const text = readFileSync(path, "utf8");
    const lockIdx = text.indexOf('status !== "locked"');
    assert.ok(lockIdx >= 0, "the lock effect exists");
    const fall = text.indexOf("if (!busy) inFlight.current = false;");
    assert.ok(fall >= 0, "an effect clears the in-flight ref when not busy");
    assert.ok(fall > lockIdx, "the clearing effect is declared after the lock effect");
    const start = text.lastIndexOf("useEffect(() => {", fall);
    const depMatch = text.slice(start).match(/\}, \[([a-zA-Z, ]+)\]\);/);
    assert.ok(depMatch, "the clearing effect has a dependency list");
    assert.equal(depMatch[1], "busy", "the clearing effect runs on busy");
  });

  test(`(${name}) mayCloseCodeDialog is used with both sources`, () => {
    const text = readFileSync(path, "utf8");
    assert.ok(text.includes("mayCloseCodeDialog("), "the rule is used");
    assert.match(text, /mayCloseCodeDialog\([^;]*"dialog"\)/);
    assert.match(text, /mayCloseCodeDialog\([^;]*"button"\)/);
  });
}

test("manager does not close code dialogs on locked: the lock rule lives in the dialogs alone", () => {
  const text = readFileSync(managerPath, "utf8");
  const starts = [];
  for (let i = text.indexOf("Effect(() => {"); i >= 0; i = text.indexOf("Effect(() => {", i + 1)) {
    starts.push(i);
  }
  assert.ok(starts.length > 0, "the manager has effects");
  for (const start of starts) {
    const body = block(text, start);
    const closesOnLock = body.includes('status !== "locked"') && body.includes("closeCodeDialogs(");
    assert.ok(!closesOnLock, "no effect both checks the locked status and closes the code dialogs");
  }
  assert.ok(!text.includes('status !== "locked"'), "the manager no longer compares the status to locked");
});

test("(a) the manager closes every dialog when the signed-in uid changes, a sign-out included", () => {
  const text = readFileSync(managerPath, "utf8");
  assert.match(text, /const \{ user \} = useAuth\(\);/, "the account comes from useAuth()");
  assert.match(text, /const uid = user\?\.uid \?\? null;/, "the uid is read as user?.uid ?? null");
  const refIdx = text.indexOf("= useRef(uid);");
  assert.ok(refIdx >= 0, "the previous uid is held in a ref, seeded with the uid");
  const start = text.indexOf("Effect(() => {", refIdx);
  assert.ok(start >= 0, "a uid effect follows the ref");
  const body = block(text, start);
  assert.match(body, /if \(lastUid\.current === uid\) return;/, "the same uid closes nothing");
  assert.match(body, /lastUid\.current = uid;/, "the previous uid is recorded");
  assert.match(body, /setDialog\(null\);/, "a change of the uid closes the dialog");
  const pinned = body
    .slice(body.indexOf("{") + 1) // drop the `Effect(() => {` header the block helper keeps
    .replace(/\/\*[\s\S]*?\*\//g, "") // no comment may stand in for a statement
    .replace(/\/\/[^\n]*/g, "")
    .replace(/\s/g, "");
  assert.equal(
    pinned,
    "if(lastUid.current===uid)return;lastUid.current=uid;setDialog(null);",
    "the effect body is exactly those three statements and nothing else: nothing else guards the close, so a sign-out (uid null) closes too",
  );
  const depMatch = text.slice(start).match(/\}, \[([a-zA-Z, ]+)\]\);/);
  assert.ok(depMatch, "the uid effect has a dependency list");
  assert.equal(depMatch[1], "uid", "the effect depends on the uid alone");
  assert.doesNotMatch(text, /userChanged/, "userChanged has left the file");
  assert.doesNotMatch(text, /lastNonNullUid/, "the last-non-null ref has left the file");
});

/** Each dialog element's key, as written between `key={` and the closing backtick brace: `{ name: body }`. */
function dialogKeys(text, names) {
  const keys = {};
  for (const name of names) {
    const start = text.indexOf(`<${name}`);
    assert.ok(start >= 0, `${name} is rendered`);
    const end = text.indexOf("/>", start);
    assert.ok(end > start, `${name}'s JSX is bounded`);
    const match = text.slice(start, end).match(/key=\{`([^`]*)`\}/);
    assert.ok(match, `${name} carries a template-literal key`);
    keys[name] = match[1];
  }
  return keys;
}

const MANAGER_KEYS = {
  SetupDialog: "setup",
  UnlockDialog: "unlock",
  RecoverDialog: "recover",
  ChangePassphraseDialog: "change",
  NewRecoveryCodeDialog: "new-code",
};
const COPY_LINK_KEYS = { UnlockDialog: "unlock", RecoverDialog: "recover" };

test("(b) each dialog of the manager is keyed on its own name and the signed-in uid", () => {
  const keys = dialogKeys(readFileSync(managerPath, "utf8"), Object.keys(MANAGER_KEYS));
  for (const [name, prefix] of Object.entries(MANAGER_KEYS)) {
    assert.equal(keys[name], `${prefix}:\${uid ?? "signed-out"}`, `${name} carries key={\`${prefix}:\${uid ?? "signed-out"}\`}`);
  }
});

test("(c) the Copy link button closes its dialogs when the signed-in uid changes, a sign-out included", () => {
  const text = readFileSync(copyLinkPath, "utf8");
  assert.match(text, /const \{ user \} = useAuth\(\);/, "the account comes from useAuth()");
  assert.match(text, /const uid = user\?\.uid \?\? null;/, "the uid is read as user?.uid ?? null");
  const refIdx = text.indexOf("= useRef(uid);");
  assert.ok(refIdx >= 0, "the previous uid is held in a ref, seeded with the uid");
  const start = text.indexOf("Effect(() => {", refIdx);
  assert.ok(start >= 0, "a uid effect follows the ref");
  const body = block(text, start);
  assert.match(body, /if \(lastUid\.current === uid\) return;/, "the same uid closes nothing");
  assert.match(body, /lastUid\.current = uid;/, "the previous uid is recorded");
  assert.match(body, /setDialog\(null\);/, "a change of the uid closes the dialog");
  const pinned = body
    .slice(body.indexOf("{") + 1) // drop the `Effect(() => {` header the block helper keeps
    .replace(/\/\*[\s\S]*?\*\//g, "") // no comment may stand in for a statement
    .replace(/\/\/[^\n]*/g, "")
    .replace(/\s/g, "");
  assert.equal(
    pinned,
    "if(lastUid.current===uid)return;lastUid.current=uid;setDialog(null);",
    "the effect body is exactly those three statements and nothing else: nothing else guards the close, so a sign-out (uid null) closes too",
  );
  const depMatch = text.slice(start).match(/\}, \[([a-zA-Z, ]+)\]\);/);
  assert.ok(depMatch, "the uid effect has a dependency list");
  assert.equal(depMatch[1], "uid", "the effect depends on the uid alone");
  assert.doesNotMatch(text, /userChanged/, "userChanged has left the file");
  assert.doesNotMatch(text, /lastNonNullUid/, "the last-non-null ref has left the file");
});

test("(d) each dialog of the Copy link button is keyed on its own name and the signed-in uid", () => {
  const keys = dialogKeys(readFileSync(copyLinkPath, "utf8"), Object.keys(COPY_LINK_KEYS));
  for (const [name, prefix] of Object.entries(COPY_LINK_KEYS)) {
    assert.equal(keys[name], `${prefix}:\${uid ?? "signed-out"}`, `${name} carries key={\`${prefix}:\${uid ?? "signed-out"}\`}`);
  }
});

// Measured 17 Dec on React 19.2.4: siblings that share a key are duplicated on
// the parent's next re-render (a second copy mounts and the first stays in the
// DOM), which doubled the open dialog in a real browser at c64bfb7.
test("(f) no two dialogs of one mount share a key, and every key changes with the uid", () => {
  const mounts = [
    ["the manager", managerPath, MANAGER_KEYS],
    ["the Copy link button", copyLinkPath, COPY_LINK_KEYS],
  ];
  for (const [label, path, table] of mounts) {
    const keys = dialogKeys(readFileSync(path, "utf8"), Object.keys(table));
    const bodies = Object.values(keys);
    assert.equal(new Set(bodies).size, bodies.length, `${label}: every dialog has a key of its own`);
    for (const body of bodies) {
      assert.match(body, /\$\{uid \?\? "signed-out"\}/, `${label}: the key changes with the uid (${body})`);
    }
  }
});

test("(e) no frame shows a dialog of the first account under the new account: the uid close runs before paint (useLayoutEffect, never useEffect) in the manager and the Copy link button", () => {
  for (const [name, path] of [
    ["manager", managerPath],
    ["Copy link button", copyLinkPath],
  ]) {
    const text = readFileSync(path, "utf8");
    assert.match(text, /useLayoutEffect\(\(\) => \{/, `${name} closes the dialog in a layout effect, before the browser paints`);
    assert.doesNotMatch(text, /useEffect\(/, `${name} has no effect that closes only after paint`);
  }
});
