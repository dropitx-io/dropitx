// A source scan over the account-key words: the "unchecked" verdict of the
// passphrase policy must speak the policy's own words, never a server sentence.
// node --test has no DOM here, so the file is read as text, as
// lib/route-structure.test.mjs reads the route files.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const sharedPath = fileURLToPath(new URL("./shared.tsx", import.meta.url));

test("the unchecked verdict renders the policy's hint, never the server sentence", () => {
  const text = readFileSync(sharedPath, "utf8");
  const start = text.indexOf('case "unchecked":');
  assert.ok(start >= 0, "the unchecked case exists in policyAssessmentWords");
  const end = text.indexOf("default:", start);
  assert.ok(end > start, "the unchecked case is bounded by the switch's default");
  const block = text.slice(start, end);
  // The policy's own words: the hint the assessment carried, or the unchecked hint.
  assert.match(block, /policy\?\.hint \?\? PASSPHRASE_UNCHECKED_HINT/);
  // Never a server sentence: the list failing to load says nothing about the server.
  assert.doesNotMatch(block, /server refused/i);
  assert.doesNotMatch(block, /Could not reach the server/);
  assert.doesNotMatch(block, /may or may not have gone through/);
});
