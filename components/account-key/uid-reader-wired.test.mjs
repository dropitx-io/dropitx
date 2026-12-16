// The window draft: the site must wire the session's uid reader. Every flow's
// check compares the account the flow started under with the uid the reader
// answers straight from the auth SDK; without this line the reader is null,
// the reader's part of every check is skipped, and the tests that configure a
// reader of their own stay green. node --test has no DOM here, so the file is
// read as text, as components/account-key/policy-words.test.mjs does.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const providerPath = fileURLToPath(new URL("../account-key-provider.tsx", import.meta.url));

test("(W4) the provider passes the auth SDK's uid reader to configureAccountKeySession", () => {
  const text = readFileSync(providerPath, "utf8");
  const start = text.indexOf("configureAccountKeySession({");
  assert.ok(start >= 0, "the provider configures the session");
  const end = text.indexOf("});", start);
  assert.ok(end > start, "the configure call is bounded");
  const block = text.slice(start, end);
  // The reader, read straight from the SDK: a fast account switch can outrun
  // the user-change callback, so the flows compare against this answer.
  assert.match(
    block,
    /currentUserUid:\s*\(\)\s*=>\s*auth\.currentUser\?\.uid\s*\?\?\s*null/,
    "currentUserUid: () => auth.currentUser?.uid ?? null",
  );
});
