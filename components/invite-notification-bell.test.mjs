// The invite bell, read as text: node --test has no DOM or router here, so the
// source is scanned, in the style of components/auth-provider.test.mjs.
// Scans (a) to (d).
// Run from dropitx-fe/: node --test components/invite-notification-bell.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const bellText = readFileSync(
  fileURLToPath(new URL("./invite-notification-bell.tsx", import.meta.url)),
  "utf8",
);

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
