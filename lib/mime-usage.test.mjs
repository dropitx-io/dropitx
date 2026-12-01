// Run from the repo root: node --test lib/mime-usage.test.mjs
// G3: rows written by the API carried "; charset=utf-8", so an exact comparison with
// "text/markdown" rendered agent-written markdown as raw text. Compare through lib/mime.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { extname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("..", import.meta.url));
const SOURCE_EXT = new Set([".ts", ".tsx"]);

function sourceFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...sourceFiles(path));
    else if (SOURCE_EXT.has(extname(name))) out.push(path);
  }
  return out;
}

test("no render decision compares a media type to text/markdown or text/html exactly", () => {
  const strict = /[=!]==\s*["']text\/(markdown|html)["']/;
  const offenders = ["app", "components", "lib"]
    .flatMap((dir) => sourceFiles(join(repo, dir)))
    .filter((file) => strict.test(readFileSync(file, "utf8")))
    .map((file) => relative(repo, file))
    .filter((file) => file !== join("lib", "mime.ts"));
  assert.deepEqual(offenders, []);
});
