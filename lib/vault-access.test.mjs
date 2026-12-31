// The vault switch: off by default, on only for the listed account ids.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isVaultPath, vaultEnabledFor } from "./vault-access.ts";

test("off when the list is unset or empty", () => {
  for (const list of [undefined, "", " ", ",", " , "]) assert.equal(vaultEnabledFor("uid-a", list), false, JSON.stringify(list));
});

test("on only for an id that is in the list, whole and exact", () => {
  assert.equal(vaultEnabledFor("uid-a", "uid-a"), true);
  assert.equal(vaultEnabledFor("uid-b", "uid-a, uid-b ,uid-c"), true);
  for (const uid of ["uid", "uid-a1", "UID-A", "*", "", null, undefined]) {
    assert.equal(vaultEnabledFor(uid, "uid-a,uid-b"), false, String(uid));
  }
  assert.equal(vaultEnabledFor("uid-a", "*"), false, "no wildcard");
  assert.equal(vaultEnabledFor("uid-a", "true"), false, "not a boolean switch");
});

test("vault paths are /vault and everything under it", () => {
  assert.equal(isVaultPath("/vault"), true);
  assert.equal(isVaultPath("/vault/abc/def"), true);
  for (const path of ["/", "/vaults", "/dashboard", "/s/vault"]) assert.equal(isVaultPath(path), false, path);
});

test("the switch is read at run time on the server, never built into the browser code", () => {
  const read = (relative) => readFileSync(fileURLToPath(new URL(relative, import.meta.url)), "utf8");
  for (const file of ["../app/(public)/vault/_ui/vault-page.tsx", "../components/app-shell/load-shell-props.ts"]) {
    const text = read(file);
    assert.match(text, /vaultEnabledFor\(\s*session\.uid\s*,\s*process\.env\.VAULT_ACCOUNT_IDS\s*\)/, file);
    assert.doesNotMatch(text, /NEXT_PUBLIC_VAULT/, file);
    assert.doesNotMatch(text, /^["']use client["']/m, `${file}: server only`);
  }
  assert.match(read("../app/(public)/vault/_ui/vault-page.tsx"), /notFound\(\)/, "an account not listed gets a 404");
});
