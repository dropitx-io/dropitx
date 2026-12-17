// The Auth instance's wiring: initializeAuth with browserLocalPersistence as
// the one persistence, so the stored user and the other-tab listener live on
// the same storage and an account change made in another tab reaches the open
// tab. getAuth's default list starts on IndexedDB, and a later setPersistence
// moves the user to local storage without moving the listener, which stays
// bound on IndexedDB. node --test has no DOM here, so the source files are
// read as text.
// Run from dropitx-fe/: node --test lib/firebase/auth-init.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const clientText = readFileSync(fileURLToPath(new URL("./client.ts", import.meta.url)), "utf8");
const authText = readFileSync(fileURLToPath(new URL("./auth.ts", import.meta.url)), "utf8");

test("(a) client.ts builds the Auth with initializeAuth on browserLocalPersistence and imports the three names", () => {
  // The three lines, in that order. The resolver line is guarded: the server
  // build of "firebase/auth" binds browserPopupRedirectResolver to an error
  // stub, not a class, and initializeAuth asserts the resolver is a class.
  let at = 0;
  for (const line of [
    "initializeAuth(app, {",
    'popupRedirectResolver: typeof browserPopupRedirectResolver === "function" ? browserPopupRedirectResolver : undefined,',
    "persistence: [browserLocalPersistence],",
  ]) {
    const found = clientText.indexOf(line, at);
    assert.notEqual(found, -1, `client.ts holds "${line}" after the previous one`);
    at = found + line.length;
  }
  // The three names imported from "firebase/auth".
  const importMatch = clientText.match(/import\s*\{[^}]*\}\s*from\s*"firebase\/auth"/);
  assert.notEqual(importMatch, null, 'client.ts has a named import from "firebase/auth"');
  for (const name of ["initializeAuth", "browserPopupRedirectResolver", "browserLocalPersistence"]) {
    assert.match(importMatch[0], new RegExp(`\\b${name}\\b`), `client.ts imports ${name} from "firebase/auth"`);
  }
});

test("(b) neither client.ts nor auth.ts holds getAuth( — server.ts's Admin SDK getAuth() is not scanned", () => {
  assert.doesNotMatch(clientText, /\bgetAuth\(/);
  assert.doesNotMatch(authText, /\bgetAuth\(/);
});

test("(c) no .ts/.tsx under lib/, components/ and app/ holds setPersistence( or indexedDBLocalPersistence", () => {
  const offenders = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules") continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (/\.(ts|tsx)$/.test(entry.name)) {
        const text = readFileSync(full, "utf8");
        for (const needle of ["setPersistence(", "indexedDBLocalPersistence"]) {
          if (text.includes(needle)) offenders.push(`${full} holds ${needle}`);
        }
      }
    }
  };
  for (const dir of ["../../lib/", "../../components/", "../../app/"]) {
    walk(fileURLToPath(new URL(dir, import.meta.url)));
  }
  assert.deepEqual(offenders, []);
});

test("(d) auth.ts imports neither setPersistence nor browserLocalPersistence", () => {
  assert.doesNotMatch(authText, /\bsetPersistence\b/);
  assert.doesNotMatch(authText, /\bbrowserLocalPersistence\b/);
});
