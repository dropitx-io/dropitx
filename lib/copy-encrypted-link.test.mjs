// T7: the dashboard's Copy link for an encrypted item — the flow with a mocked
// authFetch, session and clipboard.
// Run from dropitx-fe/: node --test lib/copy-encrypted-link.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { AccountKeyError } from "./account-key-session.ts";
import { b64urlEncode, decryptItem, encryptItem, parseKeyFragment, wipe, wrapItemKey } from "./crypto/index.ts";
import { copyEncryptedShareLink } from "./copy-encrypted-link.ts";

const SLUG = "encrypted-page";
const SHARE_URL = `https://dropitx.test/s/${SLUG}`;
const META = { v: 1, name: "hello.md", mime: "text/markdown", kind: "text" };
const PLAIN = new TextEncoder().encode("# Sealed\n\nThe page text.");

/** A real container with its data key wrapped under a throw-away item wrap key. */
const sealedFixture = await (async () => {
  const sealed = await encryptItem(PLAIN, META);
  const itemWrapKey = crypto.getRandomValues(new Uint8Array(32));
  const dekWrapped = await wrapItemKey(sealed.container, sealed.dataKey, itemWrapKey);
  return { container: sealed.container, dataKey: sealed.dataKey, dekWrapped };
})();

function fakeDeps({ responses = [], unwrap = null, requireUnlocked = null, clipboardThrow = false } = {}) {
  const requests = [];
  const toasts = [];
  const copied = [];
  let index = 0;
  const authFetch = async (path) => {
    requests.push(path);
    const entry = responses[Math.min(index, responses.length - 1)];
    index += 1;
    if (entry.transportError) throw new TypeError("Failed to fetch");
    return new Response(JSON.stringify(entry.body ?? {}), { status: entry.status ?? 200 });
  };
  return {
    deps: {
      authFetch,
      clipboard: {
        writeText: async (text) => {
          if (clipboardThrow) throw new TypeError("denied");
          copied.push(text);
        },
      },
      toast: {
        success: (text) => toasts.push({ kind: "success", text }),
        error: (text) => toasts.push({ kind: "error", text }),
      },
      shareUrl: (slug) => `https://dropitx.test/s/${slug}`,
      session: {
        requireUnlocked: requireUnlocked ?? (() => {}),
        unwrapItemDataKey:
          unwrap ??
          (async () => {
            // The real key, as an unlocked session's helper returns it.
            return sealedFixture.dataKey;
          }),
      },
    },
    requests,
    toasts,
    copied,
  };
}

const normalItem = { burn_after_reading: false, one_time_download: false };
const metaResponse = { status: 200, body: { dek_wrapped_owner: b64urlEncode(sealedFixture.dekWrapped) } };
const contentResponse = { status: 200, body: { content: Buffer.from(sealedFixture.container).toString("base64"), encoding: "base64" } };

test("a locked tab sends no request and names the lock", async () => {
  const { deps, requests, toasts, copied } = fakeDeps({
    requireUnlocked: () => {
      throw new AccountKeyError("INVALID_STATE");
    },
  });
  const outcome = await copyEncryptedShareLink(deps, SLUG, normalItem);
  assert.equal(outcome.kind, "locked");
  assert.equal(requests.length, 0, "no request before the session answers");
  assert.equal(toasts.length, 1);
  assert.equal(toasts[0].text, "The key locked. Unlock it and try again.");
  assert.equal(copied.length, 0);
});

test("a burn item and a one-time item send no request and name the refusal", async () => {
  for (const item of [{ burn_after_reading: true, one_time_download: false }, { burn_after_reading: false, one_time_download: true }]) {
    const { deps, requests, toasts, copied } = fakeDeps();
    const outcome = await copyEncryptedShareLink(deps, SLUG, item);
    assert.equal(outcome.kind, "self-deleting");
    assert.equal(requests.length, 0, "a content read would consume the share");
    assert.equal(toasts.length, 1);
    assert.equal(
      toasts[0].text,
      "This link deletes itself when opened, so its key cannot be fetched again. Use the link you copied when you published.",
    );
    assert.equal(copied.length, 0);
  }
});

test("an unlocked normal item sends exactly two requests and copies the link with its key", async () => {
  const { deps, requests, toasts, copied } = fakeDeps({ responses: [metaResponse, contentResponse] });
  const outcome = await copyEncryptedShareLink(deps, SLUG, normalItem);
  assert.equal(outcome.kind, "copied");
  assert.deepEqual(requests, [`/api/shares/${SLUG}`, `/api/shares/${SLUG}/content`], "the meta, then the content");
  assert.equal(toasts.length, 1);
  assert.equal(toasts[0].kind, "success");
  assert.equal(toasts[0].text, "Link copied with its key. Anyone who has it can read the page.");
  assert.equal(copied.length, 1);
  const url = copied[0];
  assert.ok(url.startsWith(`${SHARE_URL}#key=`), "the link carries the key fragment");
  const fragment = url.slice(SHARE_URL.length + 1);
  assert.equal(fragment.length, 4 + 43, `key= plus 43 characters, got ${fragment.length}`);
  const key = parseKeyFragment(`#${fragment}`);
  assert.ok(key, "the fragment parses to 32 bytes");
  const opened = await decryptItem(sealedFixture.container, key);
  assert.deepEqual(opened.meta, META, "the copied key opens the container");
  assert.deepEqual(opened.plaintext, PLAIN);
  wipe(opened.plaintext);
  // The key the flow held reads all zero after the copy.
  assert.ok(
    sealedFixture.dataKey.every((byte) => byte === 0),
    "the data key reads all zero after the copy",
  );
});

test("each failure names its sentence and copies nothing", async () => {
  const sentences = {
    locked: "The key locked. Unlock it and try again.",
    unrecoverable: "This item's key could not be recovered.",
    unavailable: "This link is no longer available.",
    "clipboard-refused": "Your browser blocked the copy. Allow clipboard access for this site, then try again.",
    network: "Could not copy the link. Check your connection and try again.",
  };
  const cases = [
    {
      name: "the helper's INVALID_STATE",
      responses: [metaResponse, contentResponse],
      unwrap: async () => {
        throw new AccountKeyError("INVALID_STATE");
      },
      kind: "locked",
    },
    {
      name: "a CryptoError from the unwrap",
      responses: [metaResponse, contentResponse],
      unwrap: async () => {
        throw new Error("not an account key error");
      },
      kind: "unrecoverable",
    },
    {
      name: "a meta body without the wrapped key",
      responses: [{ status: 200, body: {} }],
      kind: "unrecoverable",
    },
    {
      name: "a wrapped key that is not base64url",
      responses: [{ status: 200, body: { dek_wrapped_owner: "not valid!!" } }],
      kind: "unrecoverable",
    },
    {
      name: "a content body that is not base64",
      responses: [metaResponse, { status: 200, body: { content: "!!!", encoding: "base64" } }],
      kind: "unrecoverable",
    },
    {
      name: "a content body with the wrong encoding",
      responses: [metaResponse, { status: 200, body: { content: "AAAA", encoding: "utf8" } }],
      kind: "unrecoverable",
    },
    {
      name: "a 404 on the meta",
      responses: [{ status: 404, body: {} }],
      kind: "unavailable",
    },
    {
      name: "a 410 on the content",
      responses: [metaResponse, { status: 410, body: {} }],
      kind: "unavailable",
    },
    {
      name: "a transport failure on the meta",
      responses: [{ transportError: true }],
      kind: "network",
    },
    {
      name: "a transport failure on the content",
      responses: [metaResponse, { transportError: true }],
      kind: "network",
    },
    {
      name: "a clipboard refusal",
      responses: [metaResponse, contentResponse],
      clipboardThrow: true,
      kind: "clipboard-refused",
    },
  ];
  for (const testCase of cases) {
    const { deps, copied, toasts } = fakeDeps({
      responses: testCase.responses,
      unwrap: testCase.unwrap,
      clipboardThrow: testCase.clipboardThrow,
    });
    const outcome = await copyEncryptedShareLink(deps, SLUG, normalItem);
    assert.equal(outcome.kind, testCase.kind, testCase.name);
    assert.equal(copied.length, 0, `${testCase.name}: nothing is copied`);
    assert.equal(toasts.length, 1, testCase.name);
    assert.equal(toasts[0].kind, "error", testCase.name);
    assert.equal(toasts[0].text, sentences[outcome.kind], testCase.name);
  }
});

test("a lock arriving during the meta request stops the flow before the content read", async () => {
  let requireCalls = 0;
  const requireUnlocked = () => {
    requireCalls += 1;
    if (requireCalls > 1) throw new AccountKeyError("INVALID_STATE");
  };
  const { deps, requests, toasts, copied } = fakeDeps({ responses: [metaResponse, contentResponse], requireUnlocked });
  const outcome = await copyEncryptedShareLink(deps, SLUG, normalItem);
  assert.equal(outcome.kind, "locked");
  assert.equal(requireCalls, 2, "the lock was checked before the meta and again before the content");
  assert.deepEqual(requests, [`/api/shares/${SLUG}`], "the content request was never sent");
  assert.equal(copied.length, 0);
  assert.equal(toasts[0].text, "The key locked. Unlock it and try again.");
});

test("a wrap that is not exactly 60 bytes answers unrecoverable with no content request", async () => {
  for (const length of [59, 61]) {
    const wrap = crypto.getRandomValues(new Uint8Array(length));
    const { deps, requests, toasts, copied } = fakeDeps({
      responses: [{ status: 200, body: { dek_wrapped_owner: b64urlEncode(wrap) } }, contentResponse],
    });
    const outcome = await copyEncryptedShareLink(deps, SLUG, normalItem);
    assert.equal(outcome.kind, "unrecoverable", `${length} bytes: the wrong-length wrap is refused`);
    assert.deepEqual(requests, [`/api/shares/${SLUG}`], `${length} bytes: the content request was never sent`);
    assert.equal(copied.length, 0);
    assert.equal(toasts[0].text, "This item's key could not be recovered.");
  }
});
