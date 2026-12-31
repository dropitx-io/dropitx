import assert from "node:assert/strict";
import { test } from "node:test";
import { mount, runHooksOf, settle, standIn } from "../../lib/test-support/component-harness.mjs";

let user = { uid: "uid-a" };
const auth = { currentUser: { uid: "uid-a" } };
const stores = [];
const clients = [];

standIn("@/lib/api-client", { authFetch: () => {} });
standIn("@/lib/firebase/client", { auth });
standIn("@/components/auth-provider", { useAuth: () => ({ user }) });
standIn("@/components/account-key-provider", { useOptionalAccountKey: () => ({ status: "unlocked" }) });
standIn("@/lib/vault/indexeddb-store", {
  // The second account's store never opens: what shows meanwhile is the point.
  openVaultStore: (id) => (stores.push(id), id === "uid-b" ? new Promise(() => {}) : Promise.resolve({ id })),
});
standIn("@/lib/vault/client", { openVaultClient: (options) => (clients.push(options), { account: options.uid }) });
runHooksOf("components/vault/vault-provider.tsx");
const { VaultProvider } = await import("./vault-provider.tsx");

const provider = mount(() => VaultProvider({ children: null }));
const value = () => provider.render().props.value;
const signIn = async (uid) => {
  user = { uid };
  auth.currentUser = { uid };
  const first = value();
  await settle();
  return first;
};

test("the client asks who is signed in now, never a remembered id", async () => {
  await settle();
  assert.equal(value().client.account, "uid-a");
  const { currentUid } = clients[0];
  assert.equal(currentUid(), "uid-a");
  auth.currentUser = { uid: "uid-z" };
  assert.equal(currentUid(), "uid-z");
  auth.currentUser = null;
  assert.equal(currentUid(), null);
  auth.currentUser = { uid: "uid-a" };
});

test("another account never gets the first account's client, and its entry is dropped", async () => {
  const meanwhile = await signIn("uid-b");
  assert.equal(meanwhile.state, "loading");
  assert.equal(meanwhile.client, null);
  assert.equal(value().client, null);

  await signIn("uid-a");
  assert.deepEqual(stores, ["uid-a", "uid-b", "uid-a"]);
});
