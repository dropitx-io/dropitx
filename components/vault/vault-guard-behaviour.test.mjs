import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { findAll, mount, part, runHooksOf, standIn, textOf } from "../../lib/test-support/component-harness.mjs";

let session = { user: null, loading: false };
const VaultBlockedBox = part("VaultBlockedBox");

standIn("@/components/auth-provider", { useAuth: () => session });
standIn("@/lib/firebase/client", { auth: { app: { options: { apiKey: "key" } } } });
standIn("@/lib/account-key-session", { notifyAccountKeyPageHidden: () => {} });
standIn("@/lib/vault/client-cache", { dropClient: () => {} });
standIn("@/components/vault/vault-gate-boxes", { VaultBlockedBox, VaultSkeleton: part("VaultSkeleton") });
runHooksOf("components/vault/vault-guard.tsx");
const { VaultGuard } = await import("./vault-guard.tsx");

// Nothing is stored: a browser that kept the session cookie and lost the user.
globalThis.window = { addEventListener: () => {}, removeEventListener: () => {} };
globalThis.localStorage = { getItem: () => null };

function guard() {
  const account = VaultGuard({ uid: "uid-a", children: "the notes" }).props.children;
  return mount(() => account.type(account.props));
}

test("a browser with no user is offered sign-in, after the time a loading tab needs", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  session = { user: null, loading: false };
  const screen = guard();
  t.mock.timers.tick(2999);
  assert.equal(findAll(screen.render(), VaultBlockedBox).length, 0);
  t.mock.timers.tick(1);
  const [box] = findAll(screen.render(), VaultBlockedBox);
  assert.match(box.props.message, /signed out/);
  assert.equal(box.props.action.props.href, "/auth/login?next=%2Fvault");
  assert.equal(textOf(box.props.action), "Sign in");
});

test("a user that is back in time keeps the screen open", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  session = { user: null, loading: false };
  const screen = guard();
  t.mock.timers.tick(1000);
  session = { user: { uid: "uid-a" }, loading: false };
  screen.render();
  t.mock.timers.tick(5000);
  assert.equal(screen.render(), "the notes");
  mock.timers.reset();
});

test("another account closes the screen at once", () => {
  session = { user: { uid: "uid-b" }, loading: false };
  assert.equal(findAll(guard().output, VaultBlockedBox).length, 1);
});
