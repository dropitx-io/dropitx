// The auth provider's cross-tab account follow, read as text: node --test has
// no DOM or router here, so the source is scanned in order, in the style of
// lib/firebase/auth-init.test.mjs. Scans (e) to (i). Round 3: (j) to (r), where (j) to (q)
// are the builder's (the brief's (i) to (p), shifted past the existing (i)) and (r) is the
// review's; (s) is round 4's. Scan (g)'s mint needle was adjusted in round 3: the follow's mint line now takes
// the timeout and reads the response.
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
  const loginAt = body.indexOf("await postSessionLogin(idToken, AbortSignal.timeout(MINT_TIMEOUT_MS));");
  const setUidAt = body.indexOf("lastSyncUid.current = uid;");
  const secondRefresh = body.indexOf("router.refresh();", firstRefresh + 1);
  assert.notEqual(loginAt, -1, "the arrival branch mints the cookie, with the timeout");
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

test("(j) postSessionLogin returns the response, and the fetch receives the signal", () => {
  const start = providerText.indexOf("async function postSessionLogin(");
  const end = providerText.indexOf("async function postSessionLogout");
  assert.notEqual(start, -1, "postSessionLogin is there");
  assert.notEqual(end, -1, "postSessionLogout follows it");
  const body = providerText.slice(start, end);
  assert.match(
    body,
    /async function postSessionLogin\(idToken: string, signal\?: AbortSignal\): Promise<Response>/,
    "postSessionLogin takes a signal and returns the Response",
  );
  assert.ok(body.includes("return fetch("), "the response of the fetch is returned");
  assert.ok(body.includes("signal,"), "the fetch receives the signal");
});

test("(k) the follow's mint carries an 8 s timeout", () => {
  assert.ok(providerText.includes("const MINT_TIMEOUT_MS = 8000;"), "the mint's budget is 8 s");
  const body = followCallbackText();
  assert.ok(
    body.includes("postSessionLogin(idToken, AbortSignal.timeout(MINT_TIMEOUT_MS))"),
    "the mint carries AbortSignal.timeout",
  );
});

test("(l) a non-2xx mint returns before the uid is recorded", () => {
  const body = followCallbackText();
  const mintAt = body.indexOf("AbortSignal.timeout(");
  assert.notEqual(mintAt, -1, "the mint is there");
  const notOkAt = body.indexOf("if (!res.ok) return;", mintAt);
  const setUidAt = body.indexOf("lastSyncUid.current = uid;");
  assert.notEqual(notOkAt, -1, "the follow reads the mint's response");
  assert.ok(notOkAt < setUidAt, "if (!res.ok) return; stands before lastSyncUid.current = uid");
});

test("(m) the account is re-checked after the mint, before the uid is recorded", () => {
  const body = followCallbackText();
  const mintAt = body.indexOf("AbortSignal.timeout(");
  const recheckAt = body.indexOf("if (auth.currentUser?.uid !== uid) return;", mintAt);
  const setUidAt = body.indexOf("lastSyncUid.current = uid;");
  assert.notEqual(recheckAt, -1, "a re-check of auth.currentUser?.uid stands after the mint");
  assert.ok(recheckAt < setUidAt, "the re-check stands before lastSyncUid.current = uid");
});

test("(n) nothing stands between lastSyncUid.current = uid and router.refresh()", () => {
  const body = followCallbackText();
  const setUidAt = body.indexOf("lastSyncUid.current = uid;");
  assert.notEqual(setUidAt, -1, "the arrival branch records the minted uid");
  const refreshAt = body.indexOf("router.refresh();", setUidAt);
  assert.notEqual(refreshAt, -1, "the arrival branch refreshes");
  const between = body.slice(setUidAt + "lastSyncUid.current = uid;".length, refreshAt);
  assert.equal(between.trim(), "", "the two lines are adjacent");
});

test("(o) the callback resets the profile when the settled account differs, before settleAccount is called again", () => {
  const cb = providerText.indexOf("const unsub = onAuthStateChanged((u) => {");
  assert.notEqual(cb, -1, "the subscription callback is there");
  const condAt = providerText.indexOf(
    "settledAccount.current !== null && settledAccount.current.uid !== uid",
    cb,
  );
  const resetAt = providerText.indexOf("lastProfileUid.current = null;", cb);
  const clearAt = providerText.indexOf("setProfile(null);", cb);
  const settleAt = providerText.indexOf("const next = settleAccount(", cb);
  assert.notEqual(condAt, -1, "the reset asks the settled account");
  assert.notEqual(resetAt, -1, "lastProfileUid is reset");
  assert.notEqual(clearAt, -1, "the profile is cleared");
  assert.ok(condAt < resetAt, "the reset stands behind the settled-uid check");
  assert.ok(resetAt < clearAt, "lastProfileUid is reset before the profile is cleared");
  assert.ok(clearAt < settleAt, "the reset stands before settleAccount is called again");
});

test("(p) refreshProfile drops an answer that is not the asking account's", () => {
  const start = providerText.indexOf("const refreshProfile = useCallback(");
  const end = providerText.indexOf("}, [profile]);", start);
  assert.notEqual(start, -1, "refreshProfile is there");
  assert.notEqual(end, -1, "refreshProfile ends with [profile]");
  const body = providerText.slice(start, end);
  const capturedAt = body.indexOf("const uid = current.uid;");
  assert.notEqual(capturedAt, -1, "the asking account's uid is captured");
  const fetchAt = body.indexOf('await authFetch("/api/auth/session")');
  assert.notEqual(fetchAt, -1, "the request is there");
  const ifOkAt = body.indexOf("if (res.ok)", fetchAt);
  const checkAt = body.indexOf("auth.currentUser?.uid !== uid", fetchAt);
  const firstSetAt = body.indexOf("setProfile(", fetchAt);
  assert.notEqual(ifOkAt, -1, "the account branch follows the request");
  assert.notEqual(checkAt, -1, "a check of the current account stands after the request");
  assert.notEqual(firstSetAt, -1, "the profile is set after the request");
  assert.ok(checkAt < ifOkAt, "the check stands between the request and the account branch");
  assert.ok(checkAt < firstSetAt, "the check stands before the first setProfile after the request");
  const bodyReadAt = body.indexOf("await res.json()");
  const secondCheckAt = body.indexOf("auth.currentUser?.uid !== uid", bodyReadAt);
  const profileSetAt = body.indexOf("setProfile(readSessionProfile(", fetchAt);
  assert.notEqual(bodyReadAt, -1, "the body is read");
  assert.ok(
    bodyReadAt < secondCheckAt && secondCheckAt < profileSetAt,
    "a check stands again after the body is read, before the profile is set",
  );
});

test("(q) ensureSession still mints with no signal", () => {
  const start = providerText.indexOf("const ensureSession = useCallback(");
  const end = providerText.indexOf("}, [refreshProfile]);", start);
  assert.notEqual(start, -1, "ensureSession is there");
  assert.notEqual(end, -1, "ensureSession ends with [refreshProfile]");
  const body = providerText.slice(start, end);
  assert.ok(body.includes("await postSessionLogin(idToken);"), "ensureSession keeps its line");
  assert.equal(body.includes("signal"), false, "no signal in ensureSession's mint");
});

test("(r) a failed profile request speaks only to the account that asked", () => {
  const start = providerText.indexOf("const refreshProfile = useCallback(");
  const end = providerText.indexOf("}, [profile]);", start);
  assert.notEqual(start, -1, "refreshProfile is there");
  assert.notEqual(end, -1, "refreshProfile ends with [profile]");
  const body = providerText.slice(start, end);
  // The failed-status branch: after its second await (the detail read), the check, then the toast.
  const detailAt = body.indexOf("await res.text()");
  const elseCheckAt = body.indexOf("auth.currentUser?.uid !== uid", detailAt);
  const elseToastAt = body.indexOf("toast.error(", detailAt);
  assert.notEqual(detailAt, -1, "the failed-status branch reads the detail");
  assert.notEqual(elseCheckAt, -1, "a check follows the detail read");
  assert.notEqual(elseToastAt, -1, "the failed-status toast is there");
  assert.ok(elseCheckAt < elseToastAt, "the check stands between the detail read and the failed-status toast");
  // The rejected-request branch: its first statement is the check, before the profile is cleared and the toast speaks.
  const catchAt = body.indexOf("} catch (error) {");
  const catchCheckAt = body.indexOf("auth.currentUser?.uid !== uid", catchAt);
  const catchClearAt = body.indexOf("setProfile(null);", catchAt);
  const catchToastAt = body.indexOf("toast.error(", catchAt);
  assert.notEqual(catchAt, -1, "the rejected-request branch is there");
  assert.notEqual(catchCheckAt, -1, "the rejected-request branch checks the account");
  assert.notEqual(catchClearAt, -1, "the rejected-request branch clears the profile");
  assert.notEqual(catchToastAt, -1, "the rejected-request toast is there");
  assert.ok(
    catchAt < catchCheckAt && catchCheckAt < catchClearAt && catchClearAt < catchToastAt,
    "in the rejected-request branch: the check, then the cleared profile, then the toast",
  );
});

test("(s) a mint of ensureSession that failed is not recorded, so the next call tries it again", () => {
  const start = providerText.indexOf("const ensureSession = useCallback(");
  const end = providerText.indexOf("}, [refreshProfile]);", start);
  assert.notEqual(start, -1, "ensureSession is there");
  assert.notEqual(end, -1, "ensureSession ends with [refreshProfile]");
  const body = providerText.slice(start, end);
  const mintAt = body.indexOf("await postSessionLogin(idToken);");
  const recordAt = body.indexOf("lastSyncUid.current = current.uid;");
  assert.notEqual(mintAt, -1, "ensureSession mints");
  assert.equal(count(providerText.slice(0, start) + providerText.slice(end), "lastSyncUid.current = current.uid;"), 0, "the record is in ensureSession only");
  assert.equal(count(body, "lastSyncUid.current = "), 1, "ensureSession records the account once");
  assert.ok(mintAt < recordAt, "the account is recorded after the mint, not before it");
  assert.ok(
    body.includes("if (res.ok && auth.currentUser?.uid === current.uid) lastSyncUid.current = current.uid;"),
    "recorded only for a mint that answered, and only while this is still the account",
  );
});
