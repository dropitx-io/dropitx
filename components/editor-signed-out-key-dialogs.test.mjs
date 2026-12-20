// A source scan over the editor's account-key dialogs and the page without a
// provider: the dialogs that read useAccountKey() must never mount where no
// AccountKeyProvider is above them (a signed-out visitor's editor mounts
// none), and the locked state reached without a provider — the page framed
// without the app shell, or a session that changed between the page and the
// API call — offers sign-in instead of an unlock. node --test has no DOM
// here, so the component files are read as text, as
// components/account-key/policy-words.test.mjs reads shared.tsx.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const barPath = fileURLToPath(new URL("./editor-publish-bar.tsx", import.meta.url));
const shellPath = fileURLToPath(new URL("./editor-shell.tsx", import.meta.url));

/** The span of the bracketed expression that opens at `openIdx`, balanced over (), {} and []. */
function balancedSpan(text, openIdx) {
  const close = text[openIdx] === "{" ? "}" : text[openIdx] === "(" ? ")" : "]";
  let depth = 0;
  for (let i = openIdx; i < text.length; i++) {
    const c = text[i];
    if (c === "(" || c === "{" || c === "[") depth += 1;
    else if (c === ")" || c === "}" || c === "]") {
      depth -= 1;
      if (depth === 0 && c === close) return { start: openIdx, end: i };
    }
  }
  return null;
}

test("the publish bar mounts the two key dialogs only where a provider is mounted", () => {
  const text = readFileSync(barPath, "utf8");
  const setup = text.indexOf("<SetupDialog open=");
  assert.ok(setup >= 0, "the SetupDialog render exists");
  const unlock = text.indexOf('open={keyDialog === "unlock"}');
  assert.ok(unlock >= 0, "the UnlockDialog render exists");
  const guard = text.indexOf("{accountKey && (");
  assert.ok(guard >= 0, "the dialogs render under a guard on the provider");
  assert.equal(text.split("{accountKey && (").length - 1, 1, "exactly one such guard");
  const span = balancedSpan(text, guard);
  assert.ok(span !== null, "the guard's expression is balanced");
  assert.ok(setup > guard && unlock > guard, "both dialogs sit inside the guard");
  assert.ok(span.end > unlock, "the guard closes after the UnlockDialog");
});

test("the shell's unlock dialog element is null without a provider", () => {
  const text = readFileSync(shellPath, "utf8");
  const assign = text.indexOf("const unlockDialog = accountKey ? (");
  assert.ok(assign >= 0, "the element is built only when a provider is mounted");
  assert.equal(text.split("const unlockDialog = accountKey ? (").length - 1, 1, "exactly one such assignment");
  const nullArm = text.indexOf(") : null;", assign);
  assert.ok(nullArm > assign, "the element's no-provider arm is null");
  const tag = text.indexOf("<UnlockDialog", assign);
  assert.ok(tag > assign && tag < nullArm, "the UnlockDialog sits in the provider arm");
});

test("an encrypted page opened without a provider stops at the locked state, before the open is attempted", () => {
  const text = readFileSync(shellPath, "utf8");
  const dispatch = text.indexOf("if (meta.encrypted) {");
  assert.ok(dispatch >= 0, "the encrypted dispatch exists");
  const branch = text.indexOf('if (!accountKey) return { status: "locked-encrypted" };');
  assert.ok(branch >= 0, "the no-provider branch exists");
  assert.equal(text.split('if (!accountKey) return { status: "locked-encrypted" };').length - 1, 1, "exactly one no-provider branch");
  const open = text.indexOf("return loadEncryptedPage(path, meta, editSlug);");
  assert.ok(open >= 0, "the encrypted open call exists");
  assert.ok(dispatch < branch && branch < open, "the branch sits between the dispatch and the open call");
});

test("the locked state reached without a provider offers sign-in, with this page in next", () => {
  const text = readFileSync(shellPath, "utf8");
  const message = text.indexOf('message={accountKey ? "Unlock your account key to edit it." : "Sign in to edit it."}');
  assert.ok(message >= 0, "the locked state's words name sign-in when there is no provider");
  assert.equal(
    text.split('message={accountKey ? "Unlock your account key to edit it." : "Sign in to edit it."}').length - 1,
    1,
    "exactly one such message",
  );
  const link = text.indexOf('/auth/login?next=${encodeURIComponent(editSlug ? `/editor?slug=${editSlug}` : "/editor")}');
  assert.ok(link >= 0, "the sign-in link carries this page in next, as the publish bar's link does");
  assert.equal(
    text.split('/auth/login?next=${encodeURIComponent(editSlug ? `/editor?slug=${editSlug}` : "/editor")}').length - 1,
    1,
    "exactly one such link",
  );
  const aOpen = text.lastIndexOf("<a", link);
  assert.ok(aOpen >= 0 && aOpen < link, "the sign-in way is an anchor");
  const linkEnd = text.indexOf("</a>", link);
  assert.ok(linkEnd > link, "the sign-in link closes");
  const labelWords = text
    .slice(aOpen, linkEnd)
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  assert.equal(labelWords, "Sign in", "the link's label is Sign in");
  assert.ok(message < link && link < linkEnd, "message and link sit in the same action block");
  // The provider's own way stays: both locked states keep the Unlock button.
  assert.equal(text.split("onClick={() => setLockDialogOpen(true)}").length - 1, 2, "both locked states keep the Unlock button for a provider");
});
