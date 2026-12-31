// The note worker has no `document`, but the bundler gives it a package's "browser" build.
// A build that needs the DOM stops the worker at start, and every note turns into plain text.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import nextConfig from "../../next.config.ts";

const project = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
/** Looked at by hand: its browser build reads `window` and `document` only after a `typeof` check. */
const WORKS_WITHOUT_DOM = new Set(["debug"]);

const folderOf = (name, from) => {
  for (let folder = from; ; folder = dirname(folder)) {
    const found = join(folder, "node_modules", name);
    if (existsSync(join(found, "package.json"))) return found;
    if (folder === project) return null;
  }
};

test("every package of the parser that has its own browser build is replaced by one that needs no DOM", () => {
  const open = ["unified", "remark-parse", "remark-gfm", "remark-rehype"].map((name) => [name, project]);
  const seen = new Set();
  const found = [];
  for (let next = open.pop(); next !== undefined; next = open.pop()) {
    const [name, from] = next;
    const folder = folderOf(name, from);
    if (!folder || seen.has(folder)) continue;
    seen.add(folder);
    const manifest = JSON.parse(readFileSync(join(folder, "package.json"), "utf8"));
    for (const dependency of Object.keys(manifest.dependencies ?? {})) open.push([dependency, folder]);
    const entry = manifest.exports?.["."] ?? manifest.exports;
    if ((manifest.browser ?? entry?.browser) !== undefined && !WORKS_WITHOUT_DOM.has(name)) found.push(name);
  }
  assert.deepEqual(found, ["decode-named-character-reference"]);
  for (const name of found) {
    const alias = nextConfig.turbopack?.resolveAlias?.[name];
    assert.equal(typeof alias, "string", `${name} needs an alias in next.config.ts`);
    assert.doesNotMatch(readFileSync(join(project, alias), "utf8"), /\bdocument\s*\./);
  }
});
