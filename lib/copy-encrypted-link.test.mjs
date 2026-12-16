// T7: the dashboard's Copy link for an encrypted item — the flow with a mocked
// authFetch, session and clipboard.
// Run from dropitx-fe/: node --test lib/copy-encrypted-link.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { AccountKeyError } from "./account-key-session.ts";
import {
  assertAccountKeyGuard,
  captureAccountKeyGuard,
  configureAccountKeySession,
  lock,
  notifyAccountKeyUserChanged,
  refresh,
  sealItem,
  unlock,
  unwrapItemDataKey,
  getAccountKeyStatus,
} from "./account-key-session.ts";
import { createAccount, PBKDF2_ITERATIONS } from "./crypto/index.ts";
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
        captureAccountKeyGuard: () => ({ user: 0, startedUid: "user-a" }),
        assertAccountKeyGuard: () => {},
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

// --- The window draft: the copy's own account guard ---

const GUARD_PASSPHRASE = "granite harbor vinyl kettle";
const guardFixture = await (async () => {
  const material = await createAccount(GUARD_PASSPHRASE);
  return {
    record: {
      v: 1,
      kdf: { id: "PBKDF2-SHA256", iterations: PBKDF2_ITERATIONS },
      salt: b64urlEncode(material.salt),
      mk_wrapped_pass: b64urlEncode(material.mkWrappedPass),
      mk_wrapped_recovery: b64urlEncode(material.mkWrappedRecovery),
      updated_at: "2026-12-16T11:00:00.000Z",
    },
  };
})();

/** Holds the 32-byte arrays wipe() zeroes, so a test can read the same memory afterwards. */
function captureWiped32() {
  const proto = Uint8Array.prototype;
  const realFill = proto.fill;
  const captured = [];
  proto.fill = function (...args) {
    if (this.length === 32) captured.push(this);
    return realFill.apply(this, args);
  };
  return {
    restore: () => {
      proto.fill = realFill;
    },
    captured,
  };
}

/** Arms the real session: locked on the fixture record, then unlocked, the reader answering user-a. */
async function armGuardedSession(uidState) {
  lock();
  uidState.uid = "user-a";
  const accountFetch = async () =>
    new Response(JSON.stringify(guardFixture.record), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  configureAccountKeySession({
    fetch: accountFetch,
    scheduleTimeout: (fn, ms) => setTimeout(fn, ms),
    cancelTimeout: (handle) => clearTimeout(handle),
    currentUserUid: () => uidState.uid,
  });
  await refresh();
  await unlock(GUARD_PASSPHRASE);
}

// Sealed once, under the real session's item wrap key, so the real
// unwrapItemDataKey can open it. Sealing happens with no hook installed.
let guardSealed = null;
async function guardSealedFixture() {
  if (guardSealed === null) {
    const uidState = { uid: "user-a" };
    await armGuardedSession(uidState);
    guardSealed = await sealItem(PLAIN, META);
    lock();
  }
  return guardSealed;
}

/**
 * Counts the copy's await points — every SubtleCrypto call on entry and exit,
 * and each share request on the wire, at its answer, and at the body read's
 * start and end — and flips the uid reader's answer at point k. The clipboard
 * write itself is not a point: no await sits between the last check and the
 * write, so nothing inside the write can be caught.
 */
function uidFlipHook(uidState, flipAt, responses) {
  const subtle = globalThis.crypto.subtle;
  const names = ["digest", "importKey", "deriveBits", "encrypt", "decrypt"];
  const originals = new Map(names.map((name) => [name, subtle[name]]));
  const state = { fired: false, where: null };
  let seen = 0;
  const flip = (where) => {
    seen += 1;
    if (seen === flipAt && !state.fired) {
      state.fired = true;
      state.where = where;
      uidState.uid = "user-b";
    }
  };
  for (const name of names) {
    subtle[name] = function (...args) {
      flip(`subtle.${name} entry`);
      const result = originals.get(name).apply(this, args);
      if (result && typeof result.then === "function") {
        return result.then((value) => {
          flip(`subtle.${name} exit`);
          return value;
        });
      }
      return result;
    };
  }
  const shareFetch = async (path) => {
    flip(`fetch ${path} wire`);
    const entry = path.endsWith("/content") ? responses.content : responses.meta;
    const res = new Response(JSON.stringify(entry.body ?? {}), { status: entry.status ?? 200 });
    flip(`fetch ${path} answer`);
    const realJson = res.json.bind(res);
    res.json = async () => {
      flip(`json ${path} start`);
      const body = await realJson();
      flip(`json ${path} done`);
      return body;
    };
    return res;
  };
  return {
    state,
    restore: () => {
      for (const [name, original] of originals) subtle[name] = original;
    },
    shareFetch,
  };
}

test("(W3) the uid reader alone answering another account at each await point of the copy: nothing is copied, the data key reads zero, the second user's words are shown", async () => {
  const sealed = await guardSealedFixture();
  const metaRes = { status: 200, body: { dek_wrapped_owner: b64urlEncode(sealed.dekWrapped) } };
  const contentRes = {
    status: 200,
    body: { content: Buffer.from(sealed.container).toString("base64"), encoding: "base64" },
  };
  const uidState = { uid: "user-a" };
  let points = 0;
  try {
    for (let k = 1; k <= 20; k += 1) {
      await armGuardedSession(uidState);
      const hook = uidFlipHook(uidState, k, { meta: metaRes, content: contentRes });
      const toasts = [];
      const copied = [];
      const deps = {
        authFetch: hook.shareFetch,
        clipboard: {
          writeText: async (text) => {
            copied.push(text);
          },
        },
        toast: {
          success: (text) => toasts.push(text),
          error: (text) => toasts.push(text),
        },
        shareUrl: (slug) => `https://dropitx.test/s/${slug}`,
        session: {
          requireUnlocked: () => {
            if (getAccountKeyStatus() !== "unlocked") throw new AccountKeyError("INVALID_STATE");
          },
          unwrapItemDataKey,
          captureAccountKeyGuard,
          assertAccountKeyGuard,
        },
      };
      const capture = captureWiped32();
      let outcome = null;
      try {
        outcome = await copyEncryptedShareLink(deps, SLUG, normalItem);
      } finally {
        hook.restore();
        capture.restore();
      }
      if (!hook.state.fired) break;
      points = k;
      const where = `copy link, the uid reader answering user-b at await point ${k} (${hook.state.where})`;
      assert.equal(outcome.kind, "locked", `${where}: the second user's outcome`);
      assert.deepEqual(copied, [], `${where}: nothing was written to the clipboard`);
      assert.equal(toasts.length, 1, `${where}: one toast`);
      assert.equal(toasts[0], "The key locked. Unlock it and try again.", `${where}: the second user's toast`);
      for (const bytes of capture.captured) {
        assert.ok(bytes.every((byte) => byte === 0), `${where}: a drawn array reads all zero`);
      }
    }
    // The sweep must have found the same number of await points the review
    // counted at this commit: a copy that gains or loses an await point moves
    // this number and fails here.
    assert.equal(points, 14, `the sweep found ${points} await points, expected 14`);
  } finally {
    // Leaves no real auto-lock timer pending, even when an assertion fails.
    lock();
    notifyAccountKeyUserChanged(null);
  }
});

test("(R4-10) Copy link in the window: locked, nothing copied, no content read; and no link built when the account moved inside the unwrap", async () => {
  const sealed = await guardSealedFixture();
  const metaRes = { status: 200, body: { dek_wrapped_owner: b64urlEncode(sealed.dekWrapped) } };
  const contentRes = {
    status: 200,
    body: { content: Buffer.from(sealed.container).toString("base64"), encoding: "base64" },
  };
  const makeDeps = (uidState, { flipAfterUnwrap = false } = {}) => {
    const requests = [];
    const copied = [];
    const toasts = [];
    let shareUrlCalls = 0;
    const deps = {
      authFetch: async (path) => {
        requests.push(path);
        const entry = path.endsWith("/content") ? contentRes : metaRes;
        return new Response(JSON.stringify(entry.body), { status: entry.status });
      },
      clipboard: {
        writeText: async (text) => {
          copied.push(text);
        },
      },
      toast: {
        success: (text) => toasts.push(text),
        error: (text) => toasts.push(text),
      },
      shareUrl: (slug) => {
        shareUrlCalls += 1;
        return `https://dropitx.test/s/${slug}`;
      },
      session: {
        requireUnlocked: () => {
          if (getAccountKeyStatus() !== "unlocked") throw new AccountKeyError("INVALID_STATE");
        },
        unwrapItemDataKey: async (container, dekWrapped) => {
          const key = await unwrapItemDataKey(container, dekWrapped);
          if (flipAfterUnwrap) uidState.uid = "user-b"; // the switch, after the helper's own last check
          return key;
        },
        captureAccountKeyGuard,
        assertAccountKeyGuard,
      },
    };
    return { deps, requests, copied, toasts, shareUrlCalls: () => shareUrlCalls };
  };

  // (i) Started at the first instant of the window: the guard binds to the held account.
  try {
    const uidState = { uid: "user-a" };
    await armGuardedSession(uidState);
    uidState.uid = "user-b"; // the window opens; the callback has not come
    const { deps, requests, copied, toasts, shareUrlCalls } = makeDeps(uidState);
    const outcome = await copyEncryptedShareLink(deps, SLUG, normalItem);
    assert.equal(outcome.kind, "locked", "(i): the second user's outcome");
    assert.deepEqual(requests, [], "(i): no content is read — no request at all");
    assert.deepEqual(copied, [], "(i): nothing is copied");
    assert.equal(shareUrlCalls(), 0, "(i): the link is not built");
    assert.deepEqual(toasts, ["The key locked. Unlock it and try again."], "(i): the locked toast");
  } finally {
    lock();
    notifyAccountKeyUserChanged(null);
  }

  // (ii) The switch lands after the unwrap helper's own checks, before the copy's own assert.
  try {
    const uidState = { uid: "user-a" };
    await armGuardedSession(uidState);
    const { deps, copied, shareUrlCalls } = makeDeps(uidState, { flipAfterUnwrap: true });
    const outcome = await copyEncryptedShareLink(deps, SLUG, normalItem);
    assert.equal(outcome.kind, "locked", "(ii): the second user's outcome");
    assert.deepEqual(copied, [], "(ii): nothing is copied");
    assert.equal(shareUrlCalls(), 0, "(ii): the link is not built when the account moved inside the unwrap");
  } finally {
    lock();
    notifyAccountKeyUserChanged(null);
  }
});
