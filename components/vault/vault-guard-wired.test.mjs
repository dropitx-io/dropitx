// What closes the notes on screen: an account change, a lock and pagehide.
// The files are read as text — node --test has no DOM here. The behaviour of
// the parts is tested in lib/vault (account-watch, document-guard, client).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

const read = (relative) => readFileSync(fileURLToPath(new URL(relative, import.meta.url)), "utf8");

test("G1: another account: the keys and the client are dropped and the screen is not rendered", () => {
  const guard = read("./vault-guard.tsx");
  assert.match(guard, /watchAccount\(\{ uid, apiKey, target: window, onChanged: \(\) => setSeenChange\(true\) \}\)/);
  assert.match(guard, /if \(!changed\) return;\s*\/\/[^\n]*\n\s*notifyAccountKeyPageHidden\(\);\s*dropClient\(uid\);/);
  assert.match(guard, /if \(!changed\) return children;\s*return \(\s*<VaultBlockedBox/);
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
