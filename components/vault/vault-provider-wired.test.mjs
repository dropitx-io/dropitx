// The vault provider wiring (brief section 7): the files are read as text,
// as components/account-key/uid-reader-wired.test.mjs does — node --test has
// no DOM here.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const providerPath = fileURLToPath(new URL("./vault-provider.tsx", import.meta.url));
const hookPath = fileURLToPath(new URL("../../hooks/use-vault-client.ts", import.meta.url));
const clientPath = fileURLToPath(new URL("../../lib/vault/client.ts", import.meta.url));

test("(P1) the provider opens the store with the uid of the signed-in user", () => {
  const text = readFileSync(providerPath, "utf8");
  assert.match(text, /openVaultStore\(\s*uid\s*\)/, "openVaultStore(uid)");
});

test("(P2) the provider passes authFetch from @/lib/api-client", () => {
  const text = readFileSync(providerPath, "utf8");
  assert.match(text, /import\s*\{\s*authFetch\s*\}\s*from\s*"@\/lib\/api-client"/, "the authFetch import");
  assert.match(text, /fetchFn:\s*authFetch/, "fetchFn: authFetch");
});

test("(P3) the provider reads the key status through the account key provider's hook", () => {
  const text = readFileSync(providerPath, "utf8");
  assert.match(text, /useOptionalAccountKey\(\)/, "useOptionalAccountKey()");
});

test("(P4) the provider, the hook and the client hold no storage calls and no console.log", () => {
  for (const [path, text] of [
    [providerPath, readFileSync(providerPath, "utf8")],
    [hookPath, readFileSync(hookPath, "utf8")],
    [clientPath, readFileSync(clientPath, "utf8")],
  ]) {
    assert.doesNotMatch(text, /localStorage/, `${path}: no localStorage`);
    assert.doesNotMatch(text, /sessionStorage/, `${path}: no sessionStorage`);
    assert.doesNotMatch(text, /console\.log/, `${path}: no console.log`);
  }
});
