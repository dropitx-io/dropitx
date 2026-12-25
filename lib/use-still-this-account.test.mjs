// The account-check hook, read as text: node --test has no DOM, router or auth
// SDK here, so the source is scanned, in the style of
// components/invite-notification-bell.test.mjs.
// Run from dropitx-fe/: node --test lib/use-still-this-account.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const hookText = readFileSync(
  fileURLToPath(new URL("./use-still-this-account.ts", import.meta.url)),
  "utf8",
);

/** How many times `needle` occurs in `text`. */
function count(text, needle) {
  return text.split(needle).length - 1;
}

test("(a) the hook is a client module", () => {
  assert.ok(hookText.startsWith('"use client"'), 'the file starts with "use client"');
});

test("(b) it draws from the auth context, the auth SDK and the pure rule", () => {
  assert.ok(
    hookText.includes('import { useAuth } from "@/components/auth-provider";'),
    "useAuth comes from the auth provider",
  );
  assert.ok(
    hookText.includes('import { auth } from "@/lib/firebase/client";'),
    "auth comes from the firebase client",
  );
  assert.ok(
    hookText.includes('import { isSameAccount } from "@/lib/same-account";'),
    "isSameAccount comes from the pure rule",
  );
});

test("(c) the SDK's current user is read inside the returned callback, and nowhere else", () => {
  const reads = count(hookText, "auth.currentUser?.uid");
  assert.equal(reads, 1, "exactly one read of auth.currentUser?.uid in the file");
  const callbackAt = hookText.indexOf("return useCallback(");
  const readAt = hookText.indexOf("auth.currentUser?.uid");
  assert.ok(callbackAt !== -1, "the hook returns a callback");
  assert.ok(readAt > callbackAt, "the read stands inside the returned callback, not in the render");
});

test("(d) shownFor is the auth context's user id, read in the render, and the callback's only dependency", () => {
  assert.ok(
    hookText.includes("const shownFor = user?.uid ?? null;"),
    "shownFor is the auth context's user id, read in the render",
  );
  assert.ok(hookText.includes(", [shownFor]);"), "the callback's dependency list is [shownFor] alone");
  assert.equal(hookText.includes("[user]"), false, "no dependency list holds the user object");
});

test("(e) the callback compares the SDK's account with the shown-for account", () => {
  assert.ok(
    hookText.includes("isSameAccount(auth.currentUser?.uid, shownFor)"),
    "the callback returns isSameAccount(auth.currentUser?.uid, shownFor)",
  );
});
