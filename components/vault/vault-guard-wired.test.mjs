// What closes the notes on screen: an account change, a lock and pagehide.
// The files are read as text — node --test has no DOM here. The behaviour of
// the parts is tested in lib/vault (account-left, account-watch, document-guard, client).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

const read = (relative) => readFileSync(fileURLToPath(new URL(relative, import.meta.url)), "utf8");

test("G1: another account or a sign-out: the keys and the client are dropped and the screen is not rendered", () => {
  const guard = read("./vault-guard.tsx");
  assert.match(guard, /const now = accountLeft\(uid, loading, user\?\.uid \?\? null\);/);
  // The SDK's missing user can be another tab that is loading: it never decides a sign-out.
  assert.match(guard, /if \(now === "other-account" && now !== left\) setLeft\(now\);/);
  assert.doesNotMatch(guard, /if \(now !== null/);
  assert.match(guard, /if \(!changed\) return;\s*\/\/[^\n]*\n\s*clearBackSave\(\);\s*notifyAccountKeyPageHidden\(\);\s*dropClient\(uid\);/);
  assert.match(guard, /if \(left === null\) return loading \? <VaultSkeleton [^\n]*\/> : children;/);
});

test("G2: the notes are held only under the ready screen, which a lock or pagehide unmounts", () => {
  assert.match(read("./vault-screen.tsx"), /\{ready && client !== null && uid !== null \? \(\s*<VaultReady/);
  const provider = read("./vault-provider.tsx");
  assert.match(provider, /keyStatus === "locked"\) return \{ state: "locked", uid, client: null, retry \}/);
  const holders = readdirSync(new URL(".", import.meta.url))
    .filter((name) => name.endsWith(".tsx") && /useVaultData\(client/.test(read(`./${name}`)));
  assert.deepEqual(holders, ["vault-ready.tsx"]);
  assert.match(read("../account-key-provider.tsx"), /const onPageHidden = \(\) => notifyAccountKeyPageHidden\(\);[\s\S]*?addEventListener\("pagehide", onPageHidden\)/);
});

test("G3: a vault page reached without its own document is loaded again, and so is the page left for", () => {
  const guard = read("./vault-guard.tsx");
  assert.match(guard, /if \(!ownDocument\(\)\) \{\s*window\.location\.reload\(\);/);
  assert.match(guard, /if \(!isVaultPath\(window\.location\.pathname\)\) window\.location\.reload\(\);/);
  assert.match(guard, /return own \? children : <VaultSkeleton/);
});

// A new or recovered key turns the screen to ready while its dialog still holds
// the recovery code, shown once. A dialog mounted under a gate box would go with it.
test("G4: the key dialogs are mounted beside the screen in every state, not under a gate box", () => {
  const screen = read("./vault-screen.tsx");
  assert.match(screen, /return \(\s*<>\s*\{body\}\s*<VaultKeyDialogs dialog=\{keyDialog\} onChange=\{setKeyDialog\} uid=\{uid\} \/>\s*<\/>\s*\);/);
  // The render is the one JSX return at the end; the only other "return (" is
  // the popstate effect's cleanup, never a render path that skips the dialogs.
  assert.equal((screen.match(/return \(/g) ?? []).length, 2, "one render return, one effect cleanup");
  assert.doesNotMatch(screen, /<SetupDialog|<UnlockDialog/);
});

test("G5: recovering with a code opens the Recover dialog", () => {
  const dialogs = read("./vault-key-dialogs.tsx");
  assert.match(dialogs, /onRecover=\{\(\) => onChange\("recover"\)\}/);
  assert.match(dialogs, /<RecoverDialog[\s\S]*?open=\{dialog === "recover"\}/);
});

// The SDK's own listener stays on the store it started with, not on the one the
// user is moved to, so another tab is watched in localStorage as well.
test("G6: another tab's sign-out or switch closes the screen through the stored user as well", () => {
  const guard = read("./vault-guard.tsx");
  assert.match(guard, /return watchAccount\(\{\s*uid,\s*apiKey,\s*target: window,\s*onChanged: \(stored\) => setLeft\(accountLeft\(uid, false, stored\)\),?\s*\}\);/);
});

// The armed Back save must not outlive the branch that closed the editor:
// the account guard's changed effect and the screen's not-ready gate clear it.
test("G7 (Low-1): the closed branches clear the editor's armed Back save", () => {
  const backSave = read("./back-save.ts");
  assert.match(backSave, /export function clearBackSave\(\): void \{\s*backSave = null;\s*\}/);
  const guard = read("./vault-guard.tsx");
  assert.match(guard, /import \{ clearBackSave \} from "@\/components\/vault\/back-save";/);
  assert.match(guard, /if \(!changed\) return;\s*\/\/[^\n]*\n\s*clearBackSave\(\);\s*notifyAccountKeyPageHidden\(\);\s*dropClient\(uid\);/);
  const screen = read("./vault-screen.tsx");
  assert.match(screen, /import \{ clearBackSave \} from "@\/components\/vault\/back-save";/);
  assert.match(screen, /if \(wasReady\.current\) clearBackSave\(\);/);
  const editor = read("./vault-note-editor.tsx");
  assert.match(editor, /import \{ armBackSave, clearBackSave \} from "@\/components\/vault\/back-save";/);
  assert.match(editor, /armBackSave\(\(\) => saveIfDirtyRef\.current\(\)\);/);
  assert.match(editor, /export \{ clearBackSave \};/);
});
