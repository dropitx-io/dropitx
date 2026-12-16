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

test("NETWORK speaks by its flag: the lost-write sentence only when the write may have landed", () => {
  const text = readFileSync(sharedPath, "utf8");
  const start = text.indexOf('case "NETWORK":');
  assert.ok(start >= 0, "the NETWORK case exists in accountKeyErrorWords");
  const end = text.indexOf("default:", start);
  assert.ok(end > start, "the NETWORK case is bounded by the switch's default");
  const block = text.slice(start, end);
  // With the flag — a PUT whose answer was lost — today's may-or-may-not sentence.
  assert.match(block, /error\.mayHaveLanded\s*\n\s*\?\s*MAY_HAVE_LANDED_WORDS/);
  // Without it — a GET lost in transport, nothing was ever sent — the plain sentence.
  assert.match(block, /Could not reach the server\. Nothing was changed\./);
});

test("a changed account during an operation has its own INVALID_STATE sentence", () => {
  const text = readFileSync(sharedPath, "utf8");
  const start = text.indexOf('case "INVALID_STATE":');
  assert.ok(start >= 0, "the INVALID_STATE case exists in accountKeyErrorWords");
  const end = text.indexOf('case "EXISTS":', start);
  assert.ok(end > start, "the INVALID_STATE case is bounded by the next case");
  const block = text.slice(start, end);
  // The second user's words: what happened, what the page keeps, and the way back.
  assert.match(block, /error\.userChanged/);
  assert.match(block, /The signed-in account changed during the operation/);
  assert.match(block, /sign back in as that account to continue\./);
  // A plain INVALID_STATE keeps its sentence.
  assert.match(block, /The key locked during the operation\. Nothing was changed\./);
});
