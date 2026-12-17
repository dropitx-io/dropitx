// T1 + T2 + T8: the encrypted share page's state decision, its open step, and
// the source scans over the share page files.
// Run from dropitx-fe/: node --test lib/encrypted-share.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_MAX_PLAIN, encryptItem, wipe } from "./crypto/index.ts";
import { streamRng } from "./crypto/test-support.mjs";
import {
  EncryptedShareError,
  contentErrorKind,
  decodeStrictBase64,
  encryptedErrorWords,
  encryptedShareState,
  openEncryptedShare,
} from "./encrypted-share.ts";

const facts = (over) => ({
  is_owner: false,
  has_password: false,
  burn_after_reading: false,
  one_time_download: false,
  ...over,
});

// --- T1: the state order is fixed ---

test("a missing key beats the gate and the reveal", () => {
  assert.equal(encryptedShareState(facts({ has_password: true, burn_after_reading: true }), false), "missing-key");
  assert.equal(encryptedShareState(facts({ one_time_download: true }), false), "missing-key");
  assert.equal(encryptedShareState(facts(), false), "missing-key");
});

test("the gate for a stranger with a password, no gate for the owner", () => {
  assert.equal(encryptedShareState(facts({ has_password: true }), true), "gate");
  assert.equal(encryptedShareState(facts({ has_password: true, is_owner: true }), true), "open");
});

test("reveal for burn and for one-time; the gate beats the reveal; open otherwise", () => {
  assert.equal(encryptedShareState(facts({ burn_after_reading: true }), true), "reveal");
  assert.equal(encryptedShareState(facts({ one_time_download: true }), true), "reveal");
  assert.equal(encryptedShareState(facts({ has_password: true, burn_after_reading: true }), true), "gate");
  assert.equal(encryptedShareState(facts({ is_owner: true, burn_after_reading: true }), true), "reveal");
  assert.equal(encryptedShareState(facts(), true), "open");
});

// --- T2: the open step, against real containers ---

const RNG_HEX = Array.from(crypto.getRandomValues(new Uint8Array(256)))
  .map((b) => b.toString(16).padStart(2, "0"))
  .join("");

/** Standard base64 with padding, as the API writes the container into `content`. */
function b64(bytes) {
  return Buffer.from(bytes).toString("base64");
}

const META = { v: 1, name: "hello.md", mime: "text/markdown", kind: "text" };
const PLAIN = new TextEncoder().encode("# Hello\n\nSome markdown text for the page.");

function freshContainer() {
  // A recorded rng: the same draw order every call, as the crypto suite does.
  return encryptItem(PLAIN, META, streamRng(RNG_HEX));
}

test("markdown text round-trips to its meta and its bytes", async () => {
  const sealed = await freshContainer();
  const opened = await openEncryptedShare({ content: b64(sealed.container), encoding: "base64" }, sealed.dataKey);
  assert.deepEqual(opened.meta, sealed.meta);
  assert.deepEqual(opened.plaintext, PLAIN);
  wipe(opened.plaintext);
});

test("a wrong key, a flipped byte, a truncated container, swapped chunks, non-base64 and utf8 all give changed", async () => {
  const sealed = await freshContainer();
  const expectChanged = async (promise) => {
    await assert.rejects(promise, (err) => err instanceof EncryptedShareError && err.reason === "changed");
  };

  // a wrong key
  const wrong = crypto.getRandomValues(new Uint8Array(32));
  await expectChanged(openEncryptedShare({ content: b64(sealed.container), encoding: "base64" }, wrong));

  // one flipped byte in the first chunk's ciphertext
  const flipped = sealed.container.slice();
  flipped[16 + 4 + 12] ^= 0xff;
  await expectChanged(openEncryptedShare({ content: b64(flipped), encoding: "base64" }, sealed.dataKey));

  // a truncated container
  const truncated = sealed.container.slice(0, sealed.container.length - 1);
  await expectChanged(openEncryptedShare({ content: b64(truncated), encoding: "base64" }, sealed.dataKey));

  // two swapped chunks (the container is one chunk here, so seal a three-chunk one)
  const rng = streamRng(RNG_HEX);
  const multi = await encryptItem(
    new Uint8Array(3000).fill(7),
    { v: 1, name: "big.bin", mime: "application/octet-stream", kind: "binary" },
    rng,
    { chunkSize: 1024 },
  );
  const swapped = multi.container.slice();
  const firstLen = new DataView(swapped.buffer).getUint32(16, false);
  const secondOffset = 16 + 4 + firstLen;
  const secondLen = new DataView(swapped.buffer).getUint32(secondOffset, false);
  const firstBlock = swapped.slice(16, 16 + 4 + firstLen);
  const secondBlock = swapped.slice(secondOffset, secondOffset + 4 + secondLen);
  swapped.set(secondBlock, 16);
  swapped.set(firstBlock, secondOffset);
  await expectChanged(openEncryptedShare({ content: b64(swapped), encoding: "base64" }, multi.dataKey));

  // a body that is not strict base64
  await expectChanged(openEncryptedShare({ content: "not base64!!", encoding: "base64" }, sealed.dataKey));
  await expectChanged(openEncryptedShare({ content: "AB", encoding: "base64" }, sealed.dataKey));

  // an encoding the open step does not accept
  await expectChanged(openEncryptedShare({ content: b64(sealed.container), encoding: "utf8" }, sealed.dataKey));
});

test("one byte over the 50 MiB cap gives too-large", async () => {
  const sealed = await freshContainer();
  // Patch the container's declared plain_len (u64be at offset 8) one byte over the
  // cap: the reader refuses before any allocation, so no 50 MiB container is built.
  const patched = sealed.container.slice();
  new DataView(patched.buffer).setBigUint64(8, BigInt(DEFAULT_MAX_PLAIN + 1), false);
  await assert.rejects(
    openEncryptedShare({ content: b64(patched), encoding: "base64" }, sealed.dataKey),
    (err) => err instanceof EncryptedShareError && err.reason === "too-large",
  );
});

test("decodeStrictBase64 is strict about alphabet, length and padding", () => {
  assert.deepEqual(decodeStrictBase64(Buffer.from("ok").toString("base64")), new TextEncoder().encode("ok"));
  assert.equal(decodeStrictBase64("-_-~"), null, "no base64url alphabet, no whitespace");
  assert.equal(decodeStrictBase64("ABC"), null, "length not a multiple of four");
  assert.equal(decodeStrictBase64("A==="), null, "too much padding");
  assert.equal(decodeStrictBase64("A=AA"), null, "padding only at the end");
  assert.equal(decodeStrictBase64(""), null, "an empty body is not a container");
});

// --- T8: the share page files hold no address, storage or log escape ---

const repo = fileURLToPath(new URL("..", import.meta.url));
const at = (...parts) => join(repo, ...parts);
const SHARE_PAGE_FILES = [
  "app/(content)/s/[slug]/page.tsx",
  "app/(content)/s/[slug]/share-body.tsx",
  "app/(content)/s/[slug]/share-copy-link.tsx",
  "app/(content)/s/[slug]/share-rail.tsx",
  "app/(content)/s/[slug]/html-artifact-loader.tsx",
  "app/(content)/s/[slug]/encrypted-share-body.tsx",
  "app/(content)/s/[slug]/encrypted-share-content.tsx",
  "app/(content)/embed/[slug]/page.tsx",
  "lib/encrypted-share.ts",
  "lib/item-display.ts",
];

const sharePageTexts = () =>
  SHARE_PAGE_FILES.map((path) => ({ path, text: readFileSync(at(path), "utf8") }));

test("the share page files hold no forbidden escape", () => {
  const forbidden = [
    "clearKeyFromFragment",
    "stripFragment(",
    "history.replaceState",
    "history.pushState",
    "localStorage",
    "sessionStorage",
    "document.cookie",
    "console.",
  ];
  for (const { path, text } of sharePageTexts()) {
    for (const name of forbidden) {
      assert.ok(!text.includes(name), `${path} must not contain ${name}`);
    }
  }
});

test("the fragment is read in exactly one place, the href in exactly one place", () => {
  let hashUses = 0;
  let hrefUses = 0;
  for (const { text } of sharePageTexts()) {
    hashUses += (text.match(/location\.hash/g) ?? []).length;
    hrefUses += (text.match(/location\.href/g) ?? []).length;
  }
  assert.equal(hashUses, 1, "only the state function's caller reads location.hash");
  assert.equal(hrefUses, 1, "only the encrypted page's Copy link reads location.href");
});

test("the share page imports neither the account-key session nor the passphrase policy", () => {
  for (const { path, text } of sharePageTexts()) {
    assert.ok(!text.includes("account-key-session"), `${path} must not import the account-key session`);
    assert.ok(!text.includes("passphrase-policy"), `${path} must not import the passphrase policy`);
  }
});

test("the scan itself covers the encrypted page's files", () => {
  for (const path of SHARE_PAGE_FILES) assert.ok(existsSync(at(path)), `${path} is missing`);
});

// --- Review round 2: the rate limit's own kind, and the error words ---

test("the content answer's status maps to its own kind: gone, rate-limited, or the network", () => {
  assert.equal(contentErrorKind(404), "unavailable");
  assert.equal(contentErrorKind(410), "unavailable");
  assert.equal(contentErrorKind(429), "rate-limited", "a 429 is the address's rate limit, not a bad connection");
  assert.equal(contentErrorKind(500), "network");
  assert.equal(contentErrorKind(403), "network");
});

test("each error kind keeps its sentence, and a spent one-time link says so", () => {
  assert.equal(encryptedErrorWords("changed", false), "Wrong key or the content was changed.");
  assert.equal(
    encryptedErrorWords("changed", true),
    "Wrong key or the content was changed. This link was set to open once, and that open is now used. Ask for a new link.",
    "on a self-deleting page a wrong key usually means the one open is spent",
  );
  assert.equal(encryptedErrorWords("too-large", true), "This page is larger than 50 MiB and cannot be opened here.");
  assert.equal(encryptedErrorWords("too-large", false), "This page is larger than 50 MiB and cannot be opened here.");
  assert.equal(encryptedErrorWords("unavailable", true), "This share is no longer available.");
  assert.equal(encryptedErrorWords("network", false), "Could not load the page. Check your connection and try again.");
  assert.equal(encryptedErrorWords("network", true), "Could not load the page. Check your connection and try again.");
  assert.equal(
    encryptedErrorWords("rate-limited", false),
    "This address opened pages on this site too many times in a minute. Wait a minute, then try again.",
  );
});

// --- The window draft: the open step's wipe observed, and the rate sentence ---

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

test("(W6) the data key reads all zero after openEncryptedShare, on success and on each failure exit", async () => {
  const sealed = await freshContainer();
  const wrong = crypto.getRandomValues(new Uint8Array(32));
  const flipped = sealed.container.slice();
  flipped[16 + 4 + 12] ^= 0xff;
  const tooLarge = sealed.container.slice();
  new DataView(tooLarge.buffer).setBigUint64(8, BigInt(DEFAULT_MAX_PLAIN + 1), false);
  const exits = [
    { name: "success", body: { content: b64(sealed.container), encoding: "base64" }, key: sealed.dataKey, reason: null },
    { name: "a wrong key", body: { content: b64(sealed.container), encoding: "base64" }, key: wrong, reason: "changed" },
    { name: "a flipped byte", body: { content: b64(flipped), encoding: "base64" }, key: sealed.dataKey, reason: "changed" },
    { name: "an encoding the open step refuses", body: { content: b64(sealed.container), encoding: "utf8" }, key: sealed.dataKey, reason: "changed" },
    { name: "a body that is not base64", body: { content: "not base64!!", encoding: "base64" }, key: sealed.dataKey, reason: "changed" },
    { name: "a container over the cap", body: { content: b64(tooLarge), encoding: "base64" }, key: sealed.dataKey, reason: "too-large" },
  ];
  for (const exit of exits) {
    const capture = captureWiped32();
    let error = null;
    let opened = null;
    try {
      opened = await openEncryptedShare(exit.body, exit.key);
    } catch (caught) {
      error = caught;
    } finally {
      capture.restore();
    }
    const where = `openEncryptedShare, ${exit.name}`;
    if (exit.reason === null) {
      assert.ok(opened, `${where}: the open succeeded`);
      assert.equal(error, null, `${where}: no error`);
      assert.ok(capture.captured.length >= 1, `${where}: a 32-byte wipe was observed`);
    } else {
      assert.ok(error, `${where}: the open did not resolve`);
      assert.equal(error.reason, exit.reason, `${where}: the exit's own reason`);
      assert.ok(capture.captured.length >= 1, `${where}: a 32-byte wipe was observed despite the failure`);
    }
    for (const bytes of capture.captured) {
      assert.ok(bytes.every((byte) => byte === 0), `${where}: a captured 32-byte array reads all zero`);
    }
  }
});

test("(W8) the rate-limited words speak of pages on this site, and no words file names this page", () => {
  const sentence =
    "This address opened pages on this site too many times in a minute. Wait a minute, then try again.";
  assert.equal(encryptedErrorWords("rate-limited", false), sentence);
  assert.equal(encryptedErrorWords("rate-limited", true), sentence);
  const wordsFiles = [
    fileURLToPath(new URL("./encrypted-share.ts", import.meta.url)),
    fileURLToPath(new URL("../components/account-key/shared.tsx", import.meta.url)),
  ];
  for (const path of wordsFiles) {
    const text = readFileSync(path, "utf8");
    assert.ok(!text.includes("opened this page"), `${path} must not say "opened this page"`);
  }
});
