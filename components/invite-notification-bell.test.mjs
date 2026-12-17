// The invite bell, read as text: node --test has no DOM or router here, so the
// source is scanned, in the style of components/auth-provider.test.mjs.
// Scans (a) to (d) are the list's own; (e) to (h) are round 6's (an action is this
// account's own only: checked against the auth SDK at the click and again at the answer).
// Run from dropitx-fe/: node --test components/invite-notification-bell.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const bellText = readFileSync(
  fileURLToPath(new URL("./invite-notification-bell.tsx", import.meta.url)),
  "utf8",
);

/** How many times `needle` occurs in `text`. */
function count(text, needle) {
  return text.split(needle).length - 1;
}

test("(a) the exported bell renders the inner component, keyed on the user id", () => {
  const start = bellText.indexOf("export function InviteNotificationBell()");
  assert.notEqual(start, -1, "the exported bell is there");
  const end = bellText.indexOf("function InviteList(", start);
  assert.notEqual(end, -1, "the inner component follows the exported one");
  const exported = bellText.slice(start, end);
  assert.ok(exported.includes("if (!user) return null;"), "nothing renders without a user");
  assert.ok(
    exported.includes("return <InviteList key={user.id} user={user} />;"),
    "the inner component is rendered with key={user.id}, so the list drops at once on an account change",
  );
});

test("(b) the effect depends on the uid's string, taken from the user's id", () => {
  assert.ok(bellText.includes("const uid = user?.id ?? null;"), "the uid is the signed-in user's id");
  assert.ok(bellText.includes("}, [uid]);"), "the effect's dependency list is [uid]");
});

test("(c) no dependency list holds the user object", () => {
  assert.equal(bellText.includes("}, [user]);"), false, "no [user] dependency list");
  assert.equal(bellText.includes(", user]);"), false, "no dependency list ends in user");
  assert.equal(bellText.includes("[user,"), false, "no dependency list starts with user");
});

test("(d) if (!uid) return; is the effect's first statement", () => {
  const at = bellText.indexOf("useEffect(() => {");
  assert.notEqual(at, -1, "the effect is there");
  const after = bellText.slice(at + "useEffect(() => {".length, at + 200).trimStart();
  assert.ok(
    after.startsWith("if (!uid) return;"),
    "the effect drops out at once without a uid",
  );
});

/** One action handler's source: from its signature to the next handler, or to the return. */
function handlerText(name, nextNeedle) {
  const start = bellText.indexOf(`async function ${name}(`);
  assert.notEqual(start, -1, `${name} is there`);
  const end = bellText.indexOf(nextNeedle, start);
  assert.notEqual(end, -1, `${name} ends before ${JSON.stringify(nextNeedle)}`);
  return bellText.slice(start, end);
}

const handlers = [
  ["handleAccept", "\n  async function handleDecline("],
  ["handleDecline", "\n  return ("],
];

test("(e) an action is this account's own at the click, read from the auth SDK at that moment", () => {
  assert.ok(bellText.includes('import { auth } from "@/lib/firebase/client";'), "the bell reads the auth SDK");
  const flat = bellText.replace(/\s+/g, " ");
  assert.ok(
    flat.includes("function stillThisAccount() { return auth.currentUser?.uid === uid; }"),
    "the check compares the SDK's current user with the uid this list was loaded for, at the moment it is asked",
  );
  const uidAt = bellText.indexOf("const uid = user?.id ?? null;");
  const checkAt = bellText.indexOf("function stillThisAccount()");
  const firstHandlerAt = bellText.indexOf("async function handleAccept(");
  assert.ok(
    uidAt !== -1 && checkAt !== -1 && firstHandlerAt !== -1 && uidAt < checkAt && checkAt < firstHandlerAt,
    "the check is defined after the uid and before the handlers",
  );
  for (const [name, next] of handlers) {
    const body = handlerText(name, next);
    const afterSignature = body.slice(body.indexOf("{") + 1).trimStart();
    assert.ok(
      afterSignature.startsWith("if (!stillThisAccount()) return;"),
      `${name} checks the account before anything else, so no request leaves as another account`,
    );
    const firstCheck = body.indexOf("if (!stillThisAccount()) return;");
    const request = body.indexOf("await authFetch(");
    assert.ok(firstCheck !== -1 && request !== -1 && firstCheck < request, `${name}: the check comes before the request`);
  }
});

test("(f) the ending waits for the account: checked again after the answer, before any toast, list change or page change", () => {
  for (const [name, next] of handlers) {
    const body = handlerText(name, next);
    const request = body.indexOf("await authFetch(");
    const answered = body.indexOf("if (!stillThisAccount()) return;", request);
    assert.notEqual(answered, -1, `${name}: the account is checked again after the answer`);
    assert.equal(
      body.slice(request, answered).includes("toast."),
      false,
      `${name}: nothing is shown between the answer and the check`,
    );
    for (const needle of ["toast.success(", "setInvites(", "router.push("]) {
      const at = body.indexOf(needle);
      if (at === -1) continue;
      assert.ok(answered < at, `${name}: ${needle} comes after the check`);
    }
    assert.equal(count(body, "toast."), 2, `${name}: one success toast and one error toast`);
    assert.equal(count(body, "router.push("), name === "handleAccept" ? 1 : 0, `${name}: only Join changes the page`);
    assert.equal(
      count(body, "if (!stillThisAccount()) return;"),
      3,
      `${name}: at the click, after the answer, and after the error's words are read`,
    );
  }
});

test("(g) the error's words are read first, then the account is checked again, then they are shown", () => {
  for (const [name, next] of handlers) {
    const body = handlerText(name, next);
    const detail = body.indexOf("const detail = await apiErrorDetail(res,");
    const check = body.indexOf("if (!stillThisAccount()) return;", detail);
    const shown = body.indexOf("toast.error(detail);");
    assert.ok(
      detail !== -1 && check !== -1 && shown !== -1,
      `${name}: the error's words are read, then the account is checked, then they are shown`,
    );
    assert.ok(detail < check && check < shown, `${name}: in that order`);
    assert.equal(body.includes("toast.error(await "), false, `${name}: the error toast never awaits inside itself`);
  }
});

test("(h) the check is the one place the bell reads the SDK's current user", () => {
  assert.equal(count(bellText, "auth.currentUser"), 1, "one read of the SDK's current user, inside the check");
  assert.equal(count(bellText, "stillThisAccount()"), 7, "the definition and six checks: three in each handler");
});
