// The vault pages' Content-Security-Policy.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { vaultCsp } from "./vault-csp.ts";

const base = { nonce: "abc123", apiUrl: "https://api.example.test/", authDomain: "demo.firebaseapp.com", development: false };
const directives = (csp) => Object.fromEntries(csp.split("; ").map((d) => [d.split(" ")[0], d.split(" ").slice(1)]));

test("scripts need this request's nonce; no inline and no eval", () => {
  const scripts = directives(vaultCsp(base))["script-src"];
  assert.ok(scripts.includes("'nonce-abc123'") && scripts.includes("'strict-dynamic'"));
  assert.ok(!scripts.includes("'unsafe-inline'") && !scripts.includes("'unsafe-eval'"));
  assert.ok(directives(vaultCsp({ ...base, development: true }))["script-src"].includes("'unsafe-eval'"));
});

test("images load only from the app, and connections only reach the API and sign-in", () => {
  const d = directives(vaultCsp(base));
  assert.deepEqual(d["img-src"], ["'self'", "data:"]);
  assert.deepEqual(d["connect-src"], [
    "'self'",
    "https://api.example.test",
    "https://identitytoolkit.googleapis.com",
    "https://securetoken.googleapis.com",
    "https://www.googleapis.com",
  ]);
  assert.deepEqual(d["frame-src"], ["https://demo.firebaseapp.com"]);
  assert.deepEqual(d["frame-ancestors"], ["'none'"]);
  assert.deepEqual(d["object-src"], ["'none'"]);
  assert.deepEqual(d["default-src"], ["'self'"]);
});

test("workers load only from the app itself: no blob and no data address", () => {
  for (const development of [false, true]) {
    assert.deepEqual(directives(vaultCsp({ ...base, development }))["worker-src"], ["'self'"]);
  }
});

test("a missing or odd setting opens nothing", () => {
  const d = directives(vaultCsp({ ...base, apiUrl: "javascript:1", authDomain: "a.com; script-src *" }));
  assert.equal(d["connect-src"].length, 4);
  assert.deepEqual(d["frame-src"], ["'none'"]);
  assert.equal(directives(vaultCsp({ ...base, apiUrl: undefined, authDomain: undefined }))["connect-src"][0], "'self'");
});

test("middleware sends it on vault pages, to Next.js (for the nonce) and to the browser", () => {
  const text = readFileSync(fileURLToPath(new URL("../middleware.ts", import.meta.url)), "utf8");
  assert.match(text, /isVaultPath\(pathname\)/);
  assert.match(text, /requestHeaders\.set\("content-security-policy",\s*csp\)/);
  assert.match(text, /response\.headers\.set\("content-security-policy",\s*csp\)/);
  assert.match(text, /nonce:\s*btoa\(crypto\.randomUUID\(\)\)/, "a new nonce each request");
});
