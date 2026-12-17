// The auth provider's cross-tab account follow, read as text: node --test has
// no DOM or router here, so the source is scanned in order, in the style of
// lib/firebase/auth-init.test.mjs. Scans (e) to (i).
// Run from dropitx-fe/: node --test components/auth-provider.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const providerText = readFileSync(
  fileURLToPath(new URL("./auth-provider.tsx", import.meta.url)),
  "utf8",
);

/** Occurrences of `needle` in `text`. */
function count(text, needle) {
  let at = 0;
  let seen = 0;
  for (;;) {
    const found = text.indexOf(needle, at);
    if (found === -1) return seen;
    seen += 1;
    at = found + needle.length;
  }
}

/** The slice of the source inside followAccountChangedElsewhere. */
function followCallbackText() {
  const start = providerText.indexOf("const followAccountChangedElsewhere = useCallback(");
  assert.notEqual(start, -1, "auth-provider.tsx defines followAccountChangedElsewhere");
  const end = providerText.indexOf("}, [router]);", start);
  assert.notEqual(end, -1, "followAccountChangedElsewhere ends with [router]");
  return providerText.slice(start, end);
}

test("(e) the subscription settles the account, then notifies the key, then follows", () => {
  let at = providerText.indexOf("const unsub = onAuthStateChanged((u) => {");
  assert.notEqual(at, -1, "the subscription callback is there");
  for (const line of [
    "const own = ownChange.current;",
    "if (own) ownChange.current = false;",
    "const next = settleAccount(settledAccount.current, { uid, own });",
    "settledAccount.current = next.settled;",
    "notifyAccountKeyUserChanged(u);",
    "if (next.follow) void followAccountChangedElsewhere(uid);",
  ]) {
    const found = providerText.indexOf(line, at);
    assert.notEqual(found, -1, `holds \"${line}\" after the previous one`);
    at = found + line.length;
  }
});

test("(f) each of the five own flows wraps its SDK call, and the calls appear nowhere else", () => {
  const wrappers = [
    "ownChangeMade(ownChange, () => fbGoogle())",
    "ownChangeMade(ownChange, () => fbGitHub())",
    "ownChangeMade(ownChange, () => fbEmail(email, password))",
    "ownChangeMade(ownChange, () => fbSignUp(email, password, displayName))",
    "ownChangeMade(ownChange, () => fbSignOut())",
  ];
  for (const line of wrappers) {
    assert.equal(count(providerText, line), 1, `holds \"${line}\" exactly once`);
  }
  // Each SDK call appears exactly once in the file — inside its own wrapper —
  // so no bare call is left anywhere else.
  const calls = ["fbGoogle()", "fbGitHub()", "fbEmail(", "fbSignUp(", "fbSignOut()"];
  for (const name of calls) {
    assert.equal(count(providerText, name), 1, `${name} appears only inside its wrapper`);
  }
});

test("(g) followAccountChangedElsewhere mints the cookie before it asks the server", () => {
  const body = followCallbackText();
  const clearAt = body.indexOf("lastSyncUid.current = null;");
  const firstRefresh = body.indexOf("router.refresh();");
  assert.notEqual(clearAt, -1, "the sign-out branch clears lastSyncUid");
  assert.notEqual(firstRefresh, -1, "the sign-out branch refreshes");
  assert.ok(clearAt < firstRefresh, "lastSyncUid.current = null comes before the first router.refresh()");
  const loginAt = body.indexOf("await postSessionLogin(idToken);");
  const setUidAt = body.indexOf("lastSyncUid.current = uid;");
  const secondRefresh = body.indexOf("router.refresh();", firstRefresh + 1);
  assert.notEqual(loginAt, -1, "the arrival branch mints the cookie");
  assert.notEqual(setUidAt, -1, "the arrival branch records the minted uid");
  assert.notEqual(secondRefresh, -1, "the arrival branch refreshes");
  assert.ok(loginAt < setUidAt, "postSessionLogin comes before lastSyncUid.current = uid");
  assert.ok(setUidAt < secondRefresh, "lastSyncUid.current = uid comes before the second router.refresh()");
  assert.equal(count(providerText, "router.refresh();"), 2, "router.refresh() appears exactly twice");
});

test("(h) no reload, no replace, no push, no redirect", () => {
  for (const needle of ["window.location", ".reload(", "router.replace(", "router.push(", "redirect("]) {
    assert.equal(count(providerText, needle), 0, `holds no ${needle}`);
  }
});

test("(i) the subscription's dependencies and the two imports are in place", () => {
  assert.ok(
    providerText.includes("}, [ensureSession, refreshProfile, followAccountChangedElsewhere]);"),
    "the subscription effect's dependency list is [ensureSession, refreshProfile, followAccountChangedElsewhere]",
  );
  assert.match(
    providerText,
    /import \{ useRouter \} from "next\/navigation";/,
    'useRouter is imported from "next/navigation"',
  );
  const settledImport = providerText.match(/import \{([^}]*)\} from "@\/lib\/account-settled";/);
  assert.notEqual(settledImport, null, 'there is a named import from "@/lib/account-settled"');
  assert.match(settledImport[1], /\bsettleAccount\b/, "settleAccount is imported");
  assert.match(settledImport[1], /\bownChangeMade\b/, "ownChangeMade is imported");
});
