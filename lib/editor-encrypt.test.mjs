// The editor's encryption support (PR 4b): the pure module, the URL transform,
// and the source scans over the publish bar and the shell that hold the UI to
// the same rules. node --test has no DOM here, so the component files are read
// as text, as components/account-key/policy-words.test.mjs does.
// Run from dropitx-fe/: node --test lib/editor-encrypt.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  b64urlDecode,
  b64urlEncode,
  CryptoError,
  decryptItem,
  encryptItem,
  parseKeyFragment,
  stripFragment,
  unwrapItemKey,
  validateItemMeta,
  wipe,
  wrapItemKey,
} from "./crypto/index.ts";
import { AccountKeyError } from "./account-key-session.ts";
import {
  MAX_EMBEDDED_IMAGE_BYTES,
  PUBLISH_FILE_NAME,
  UNTITLED_NAME,
  buildEncryptedPublishForm,
  buildItemMeta,
  decodeEncryptedBody,
  encryptLink,
  encryptedApiErrorWords,
  findUploadedImages,
  initialEncryptSwitch,
  inlineImages,
  isEmbeddableImage,
  loadedDisplayName,
  sendEncryptedSave,
  shouldHideWhileLocked,
  stillSameAccount,
  updateTitleToSend,
  userChanged,
} from "./editor-encrypt.ts";
import { rasterDataUrlTransform } from "./markdown-url-transform.ts";

const barPath = fileURLToPath(new URL("../components/editor-publish-bar.tsx", import.meta.url));
const shellPath = fileURLToPath(new URL("../components/editor-shell.tsx", import.meta.url));
const vhPath = fileURLToPath(new URL("../components/version-history.tsx", import.meta.url));
const barText = readFileSync(barPath, "utf8");
const shellText = readFileSync(shellPath, "utf8");
const vhText = readFileSync(vhPath, "utf8");

// --- 1: the item meta ---

test("the item meta carries the title, markdown and text", () => {
  const meta = buildItemMeta("My page");
  assert.deepEqual(meta, { v: 1, name: "My page", mime: "text/markdown", kind: "text" });
  validateItemMeta(meta);

  // Control characters, U+007F and the bidi overrides are dropped; the rest is trimmed.
  const dirty = "  A\u0000B\u007FC\u061CD\u200eE\u202BF\u2066G\u2069H ";
  assert.equal(buildItemMeta(dirty).name, "ABCDEFGH");

  // Cut at 1,024 code points, never inside a surrogate pair.
  const long = "珠".repeat(1100);
  assert.equal(Array.from(buildItemMeta(long).name).length, 1024);
  const pairs = "𐀀".repeat(1200); // 1,200 code points of pairs
  const cut = buildItemMeta(pairs).name;
  assert.equal(Array.from(cut).length, 1024);
  assert.ok(!/[A-Za-z]/.test(cut));

  // A lone surrogate is dropped: the name must survive UTF-8 and validation.
  validateItemMeta(buildItemMeta("broken \ud800 surrogate"));

  // Nothing left: the fallback name.
  assert.equal(buildItemMeta("   ").name, UNTITLED_NAME);
  assert.equal(buildItemMeta("\u0000\u007F").name, UNTITLED_NAME);
  validateItemMeta(buildItemMeta(UNTITLED_NAME));
});

// --- 2: the link and its fragment ---

test("the encrypted link carries the data key after the hash and nothing else does", () => {
  const key = crypto.getRandomValues(new Uint8Array(32));
  const url = "https://dropitx.test/s/abc123";
  const link = encryptLink(url, key);
  assert.equal(link, `${url}#key=${b64urlEncode(key)}`);
  assert.deepEqual(parseKeyFragment(link.slice(link.indexOf("#"))), key);
  assert.equal(stripFragment(link), url);

  // In the bar, the fragment exists only where encryptLink builds it: the row
  // shows the plain URL, the stored row keeps the plain URL, and onPublished
  // receives the plain URL — in the encrypted path as well as the plain one.
  assert.ok(barText.includes("const link = encryptLink(data.url, sealed.dataKey);"), "the create path builds the link from the plain URL");
  const createPlainCalls = barText.split("onPublished?.(data.slug, data.url, savedContent)").length - 1;
  assert.equal(createPlainCalls, 2, "both create paths (plain and encrypted) hand on the plain URL");
  const updatePlainCalls = barText.split("onPublished?.(editSlug, data.url, savedContent)").length - 1;
  assert.equal(updatePlainCalls, 1, "an update's onPublished receives the plain URL");
  assert.ok(!barText.includes("onPublished?.(data.slug, link"), "no create onPublished call carries the link with its key");
  assert.ok(!barText.includes("onPublished?.(editSlug, link"), "no update onPublished call carries the link with its key");
  assert.ok(barText.includes("{host}/s/{published.slug}"), "the row's visible address is the plain URL");
});

// --- 3 + 4: the publish form ---

test("the encrypted publish form carries exactly file, dek_wrapped_owner and the options", () => {
  const container = crypto.getRandomValues(new Uint8Array(128));
  const dekWrapped = crypto.getRandomValues(new Uint8Array(60));
  const form = buildEncryptedPublishForm({
    container,
    dekWrappedOwner: dekWrapped,
    isPrivate: true,
    expiresIn: "30d",
    burnAfterReading: false,
    oneTimeDownload: false,
    maxDownloads: 5,
    password: "page secret",
  });
  assert.deepEqual(
    [...form.entries()].map(([name]) => name),
    ["file", "dek_wrapped_owner", "is_private", "expires_in", "burn_after_reading", "one_time_download", "max_downloads", "password"],
  );
  const file = form.get("file");
  assert.ok(file instanceof Blob);
  assert.equal(file.type, "application/octet-stream");
  // The file part's constant name: the title never travels as a file name.
  assert.equal(file.name, "page.dxe");
  assert.equal(file.name, PUBLISH_FILE_NAME);
  assert.equal(form.get("dek_wrapped_owner"), b64urlEncode(dekWrapped));
  assert.equal(form.get("is_private"), "true");
  assert.equal(form.get("expires_in"), "30d");
  assert.equal(form.get("burn_after_reading"), "false");
  assert.equal(form.get("one_time_download"), "false");
  assert.equal(form.get("max_downloads"), "5");
  assert.equal(form.get("password"), "page secret");

  // The update form: only the fields an update takes.
  const update = buildEncryptedPublishForm({
    container,
    dekWrappedOwner: dekWrapped,
    isPrivate: false,
  });
  assert.deepEqual(
    [...update.entries()].map(([name]) => name),
    ["file", "dek_wrapped_owner", "is_private"],
  );
  assert.equal(update.get("file").name, PUBLISH_FILE_NAME);
});

test("the encrypted publish form carries no title, no passphrase and no data key", () => {
  const container = crypto.getRandomValues(new Uint8Array(64));
  const dekWrapped = crypto.getRandomValues(new Uint8Array(60));
  const dataKey = crypto.getRandomValues(new Uint8Array(32));
  const title = "Secret page title";
  const form = buildEncryptedPublishForm({
    container,
    dekWrappedOwner: dekWrapped,
    isPrivate: false,
  });
  assert.equal(form.has("title"), false);
  assert.equal(form.has("passphrase"), false);
  assert.equal(form.has("password"), false);
  assert.equal(form.has("data_key"), false);
  assert.equal(form.has("custom_slug"), false);
  // The wrap, never the key itself: the key's bytes appear nowhere in the form.
  assert.notEqual(form.get("dek_wrapped_owner"), b64urlEncode(dataKey));
  // The title is no value and no file name: every entry is walked.
  for (const [, value] of form.entries()) {
    if (typeof value === "string") {
      assert.equal(value.includes(title), false, "a string value carries no title");
      assert.equal(value.includes(b64urlEncode(dataKey)), false);
    } else if (value instanceof Blob) {
      assert.equal(value.name, PUBLISH_FILE_NAME, "the file keeps its constant name");
      assert.equal(value.name.includes(title), false, "the file name carries no title");
    }
  }
});

// --- 5: the image scan ---

test("an uploaded image is found and an outside image is left alone", () => {
  const content = [
    "![one](/public/uploads/a.png)",
    "![two](https://cdn.example.com/public/uploads/b.jpg \"titled\")",
    "![outside](https://example.com/i.png)",
    "![again](/public/uploads/a.png)",
    "![relative](/public/uploads/sub/c.webp)",
    "a [link](/public/uploads/not-image) stays",
  ].join("\\n");
  assert.deepEqual(findUploadedImages(content), [
    "/public/uploads/a.png",
    "https://cdn.example.com/public/uploads/b.jpg",
    "/public/uploads/sub/c.webp",
  ]);
  assert.deepEqual(findUploadedImages("no images at all"), []);
});

// --- 6 + 7 + 8: inlining ---

const PNG = new Uint8Array([137, 80, 78, 71]);

test("every uploaded image becomes a data URL", async () => {
  const content = "before ![one](/public/uploads/a.png) middle ![two](/public/uploads/b.gif) after";
  const read = async (url) => {
    if (url === "/public/uploads/a.png") return { mime: "image/png", bytes: PNG };
    return { mime: "image/gif", bytes: new Uint8Array([1, 2, 3]) };
  };
  const { content: inlined, failed } = await inlineImages(content, findUploadedImages(content), read);
  assert.deepEqual(failed, []);
  assert.equal(inlined, `before ![one](${`data:image/png;base64,${Buffer.from(PNG).toString("base64")}`}) middle ![two](data:image/gif;base64,AQID) after`);
});

test("one unreadable image stops the seal and leaves the content unchanged", async () => {
  const content = "before ![one](/public/uploads/a.png) middle ![two](/public/uploads/b.png) after";
  const read = async (url) => {
    if (url === "/public/uploads/a.png") return { mime: "image/png", bytes: PNG };
    throw new TypeError("network refused");
  };
  const { content: out, failed } = await inlineImages(content, findUploadedImages(content), read);
  assert.deepEqual(failed, ["/public/uploads/b.png"]);
  assert.equal(out, content);
});

test("an embedded image over 5 MB or of another type is refused", async () => {
  const big = new Uint8Array(MAX_EMBEDDED_IMAGE_BYTES + 1);
  const overCap = await inlineImages(
    "![a](/public/uploads/big.png)",
    ["/public/uploads/big.png"],
    async () => ({ mime: "image/png", bytes: big }),
  );
  assert.deepEqual(overCap.failed, ["/public/uploads/big.png"]);
  assert.equal(overCap.content, "![a](/public/uploads/big.png)");

  // The response's mime rules: an svg is refused even when the extension lies.
  const svg = await inlineImages(
    "![a](/public/uploads/a.png)",
    ["/public/uploads/a.png"],
    async () => ({ mime: "image/svg+xml", bytes: PNG }),
  );
  assert.deepEqual(svg.failed, ["/public/uploads/a.png"]);

  // No response mime: the extension decides, and only the four types pass.
  const byExtension = await inlineImages(
    "![a](/public/uploads/a.png)",
    ["/public/uploads/a.png"],
    async () => ({ mime: null, bytes: PNG }),
  );
  assert.deepEqual(byExtension.failed, []);
  const text = await inlineImages(
    "![a](/public/uploads/a.txt)",
    ["/public/uploads/a.txt"],
    async () => ({ mime: null, bytes: PNG }),
  );
  assert.deepEqual(text.failed, ["/public/uploads/a.txt"]);
  assert.equal(isEmbeddableImage("image/webp"), true);
  assert.equal(isEmbeddableImage("image/svg+xml"), false);
});

// --- 9: the URL transform ---

const img = { type: "element", tagName: "img", children: [], properties: {} };
const anchor = { type: "element", tagName: "a", children: [], properties: {} };
const PNG_DATA_URL = "data:image/png;base64,iVBORw0KGgo=";

test("the url transform allows data URLs for raster images only", () => {
  assert.equal(rasterDataUrlTransform(PNG_DATA_URL, "src", img), PNG_DATA_URL);
  assert.equal(rasterDataUrlTransform("data:image/jpeg;base64,xx", "src", img), "data:image/jpeg;base64,xx");
  assert.equal(rasterDataUrlTransform("data:image/gif;base64,xx", "src", img), "data:image/gif;base64,xx");
  assert.equal(rasterDataUrlTransform("data:image/webp;base64,xx", "src", img), "data:image/webp;base64,xx");
  // No other data type, no SVG — react-markdown's default strips them.
  assert.equal(rasterDataUrlTransform("data:image/svg+xml;base64,xx", "src", img), "");
  assert.equal(rasterDataUrlTransform("data:text/html;base64,xx", "src", img), "");
  // Only an img's src: a data URL on a link, or any other attribute, is stripped.
  assert.equal(rasterDataUrlTransform(PNG_DATA_URL, "href", anchor), "");
  assert.equal(rasterDataUrlTransform(PNG_DATA_URL, "srcset", img), "");
  // react-markdown's defaults hold for everything else.
  assert.equal(rasterDataUrlTransform("https://example.com/a.png", "src", img), "https://example.com/a.png");
  assert.equal(rasterDataUrlTransform("/public/uploads/a.png", "src", img), "/public/uploads/a.png");
});

// --- 10: the page password may not be the account passphrase ---

test("a page password equal to the account passphrase is refused", () => {
  const sentence = "Use a different password. A page password must not be your account passphrase.";
  assert.ok(barText.includes(sentence), "the exact refusal words are shown");
  // The equality check runs before anything is sealed or sent.
  const checkAt = barText.indexOf("await isAccountPassphrase(password)");
  const formAt = barText.indexOf("buildEncryptedPublishForm({");
  assert.ok(checkAt >= 0, "the publish path asks the session about the passphrase");
  assert.ok(formAt > checkAt, "the check runs before the form is built");
  // Never prefilled: a fresh state, typed in, password-typed.
  assert.ok(barText.includes("value={password}"), "the field holds the state only");
  assert.ok(barText.includes('autoComplete="new-password"'), "the field is password-typed");
  assert.ok(!barText.includes("defaultValue"), "no default value anywhere in the bar");
});

// --- 12: the switch starts where the loaded page is ---

test("opening an encrypted page starts with the switch on", () => {
  assert.equal(initialEncryptSwitch(true), true);
  assert.equal(initialEncryptSwitch(false), false);
  assert.ok(shellText.includes("setEncryptOn(initialEncryptSwitch(true))"), "the shell starts the switch from the loaded row");
  assert.ok(shellText.includes("setEncryptOn(initialEncryptSwitch(false))"), "a plain page starts with the switch off");
});

// --- 14: a container the key does not open ---

test("a container the key does not open shows one message and no content", async () => {
  const body = {
    content: Buffer.from(crypto.getRandomValues(new Uint8Array(128))).toString("base64"),
    encoding: "base64",
    dek_wrapped_owner: b64urlEncode(crypto.getRandomValues(new Uint8Array(60))),
  };
  // A wrong key surfaces as the error it is — never as text, never as a blocked shape.
  await assert.rejects(
    decodeEncryptedBody(body, async () => {
      throw new CryptoError("DECRYPT_FAILED");
    }),
    (err) => err instanceof CryptoError && err.code === "DECRYPT_FAILED",
  );
  // A lock mid-open is the INVALID_STATE the shell turns into the locked pane.
  await assert.rejects(
    decodeEncryptedBody(body, async () => {
      throw new AccountKeyError("INVALID_STATE");
    }),
    (err) => err instanceof AccountKeyError && err.code === "INVALID_STATE",
  );

  // The shell: one message and no content for every failure that is not a lock.
  const mismatchAt = shellText.indexOf('"Its key does not match the account key of this account."');
  assert.ok(mismatchAt >= 0, "the mismatch sentence exists");
  const invalidAt = shellText.indexOf('error.code === "INVALID_STATE"');
  assert.ok(invalidAt >= 0, "a lock mid-open is told apart");
  assert.ok(shellText.includes('{ status: "locked-encrypted" }'), "the lock shows the locked pane");
  const okMissingAt = shellText.indexOf("if (!decoded.ok)");
  assert.ok(okMissingAt >= 0, "a body that is not openable is a blocked page");
  assert.ok(okMissingAt < mismatchAt, "the blocked page is decided before any text exists");
});

// --- 15: standard base64 for the container, base64url for the wrap ---

test("an encrypted content body is decoded with the strict standard decoder and the wrap with base64url", async () => {
  const meta = { v: 1, name: "hello.md", mime: "text/markdown", kind: "text" };
  const plain = new TextEncoder().encode("# Hello\\n\\nThe page text.");
  const sealed = await encryptItem(plain, meta);
  const itemWrapKey = crypto.getRandomValues(new Uint8Array(32));
  const dekWrapped = await wrapItemKey(sealed.container, sealed.dataKey, itemWrapKey);
  const content = Buffer.from(sealed.container).toString("base64");
  // The API's own encoding: standard base64 with padding, so +, / or = appear.
  assert.match(content, /[+/=]/, "the container's base64 uses the standard alphabet");
  // The old line cannot come back: base64url refuses this exact string.
  assert.throws(() => b64urlDecode(content));
  const body = { content, encoding: "base64", dek_wrapped_owner: b64urlEncode(dekWrapped) };

  const open = async (container, wrapped) => {
    const dataKey = await unwrapItemKey(container, wrapped, itemWrapKey);
    return decryptItem(container, dataKey);
  };
  const decoded = await decodeEncryptedBody(body, open);
  assert.equal(decoded.ok, true);
  assert.equal(decoded.ok ? decoded.meta.name : "", "hello.md");
  assert.equal(decoded.ok ? decoded.plaintext : "", new TextDecoder().decode(plain));
  wipe(sealed.dataKey);

  // Anything but encoding "base64" is a blocked page, never text.
  const wrongEncoding = await decodeEncryptedBody({ ...body, encoding: "text" }, open);
  assert.deepEqual(wrongEncoding, { ok: false });
  // A container outside the standard alphabet is refused, not shown.
  const badShape = await decodeEncryptedBody({ ...body, content: "not-base64!" }, open);
  assert.deepEqual(badShape, { ok: false });
});

// --- 16 + 17: a second user in the tab ---

test("userChanged is true only when both uids are non-null and differ", () => {
  // null to a uid: the first sign-in changes nothing.
  assert.equal(userChanged(null, "alice"), false);
  // A uid to null: a sign-out alone changes nothing.
  assert.equal(userChanged("alice", null), false);
  // The same uid: nothing.
  assert.equal(userChanged("alice", "alice"), false);
  // A uid to another: a second user.
  assert.equal(userChanged("alice", "bob"), true);
  // A uid to null to the same uid: the same user again, nothing.
  let last = "alice";
  assert.equal(userChanged(last, null), false); // sign-out
  assert.equal(userChanged(last, "alice"), false); // same user back
  // A uid to null to another: someone else.
  assert.equal(userChanged("alice", null), false);
  assert.equal(userChanged("alice", "bob"), true);
  // And the rule itself in one line.
  assert.equal(userChanged(null, null), false);
});

test("the editor shell resets what it holds when a different uid arrives", () => {
  // The uid is watched through the auth context, with the session untouched.
  assert.ok(shellText.includes("const { user, loading: authLoading } = useAuth();"), "the shell reads the user");
  assert.ok(!shellText.includes("notifyAccountKeyUserChanged"), "the shell never drives the session for this");
  // The reset runs exactly where the uid is watched.
  const watchAt = shellText.indexOf("const changed = userChanged(lastNonNullUid.current, uid);");
  assert.ok(watchAt >= 0, "the uid is watched through userChanged");
  const guardAt = shellText.indexOf("if (!changed) return;", watchAt);
  const resetAt = shellText.indexOf("resetForUserChange();", guardAt);
  assert.ok(guardAt > watchAt && resetAt > guardAt, "the reset runs only on a change");
  // The remembered uid survives sign-outs: only a non-null uid is stored.
  assert.ok(shellText.includes("if (uid !== null) lastNonNullUid.current = uid;"), "the last non-null uid is remembered");
  // The reset drops the page: text, title, loaded row, slug state, drafts-relevant flags, undo history, result row.
  const resetAt2 = shellText.indexOf("const resetForUserChange = useCallback(");
  const resetBody = shellText.slice(resetAt2, shellText.indexOf("}, [editSlug]);", resetAt2));
  assert.ok(resetBody.includes('setContent("")'), "the text is dropped");
  assert.ok(resetBody.includes('setTitle("")'), "the title is dropped");
  assert.ok(resetBody.includes("setInitialTitle"), "the initial title is dropped");
  assert.ok(resetBody.includes("setEditTitle"), "the loaded name is dropped");
  assert.ok(resetBody.includes("setPublishedContent(null)"), "the saved-content marker is dropped");
  assert.ok(resetBody.includes("setLoadedEncrypted(false)"), "the loaded row's encryption is dropped");
  assert.ok(resetBody.includes("setEncryptOn(false)"), "the switch is dropped");
  assert.ok(resetBody.includes("setInitialContent(editSlug ? null : \"\")"), "a new page empties; a slug page reloads");
  assert.ok(resetBody.includes("setGate(editSlug ? { status: \"loading\" } : { status: \"ready\" })"), "the owner check runs again");
  assert.ok(resetBody.includes("loadStartedFor.current = null;"), "the load may run again for the slug");
  assert.ok(resetBody.includes("setUserEpoch("), "the pane's undo history and the bar's row are remounted away");
});

// --- 18: the storage limit ---

test("the storage-limit body becomes the prefixed sentence and any other detail the fallback", () => {
  const detail = {
    code: "storage_limit",
    message: "Storage limit reached (0.1 GB of 1.0 GB used)",
    used_bytes: 100000000,
    limit_bytes: 1000000000,
  };
  assert.equal(
    encryptedApiErrorWords(413, detail, "Nothing was published. ", "Publishing failed"),
    "Nothing was published. Storage limit reached (0.1 GB of 1.0 GB used)",
  );
  assert.equal(
    encryptedApiErrorWords(413, detail, "Nothing was changed. ", "Update failed"),
    "Nothing was changed. Storage limit reached (0.1 GB of 1.0 GB used)",
  );
  // Any other object detail keeps the fallback words.
  assert.equal(
    encryptedApiErrorWords(409, { code: "slug_taken", message: "That name is taken" }, "Nothing was published. ", "Publishing failed"),
    "Publishing failed",
  );
  assert.equal(encryptedApiErrorWords(413, undefined, "Nothing was published. ", "Publishing failed"), "Publishing failed");
  // A string detail reaches the helper already worded (apiDetailWords ran in the bar): it passes through.
  assert.equal(
    encryptedApiErrorWords(410, "This share's content is gone", "Nothing was changed. ", "This share's content is gone"),
    "This share's content is gone",
  );
});

// --- review round 1 ---

// Item 1: a turn-off sends the title even when it did not change.

test("a turn-off sends the trimmed title; a plain update sends a changed title only", () => {
  // Unchanged title and a turn-off: the title is sent (the encrypted row has
  // no title on the server, so "unchanged" says nothing).
  assert.equal(updateTitleToSend("My page", "My page", true), "My page");
  assert.equal(updateTitleToSend("  My page  ", "My page", true), "My page");
  // Unchanged title and a plain update: nothing is sent.
  assert.equal(updateTitleToSend("My page", "My page", false), null);
  // A changed title is sent on either path.
  assert.equal(updateTitleToSend("New", "Old", true), "New");
  assert.equal(updateTitleToSend("New", "Old", false), "New");
  // An empty title sends nothing, on either path.
  assert.equal(updateTitleToSend("", "My page", true), null);
  assert.equal(updateTitleToSend("   ", "My page", false), null);
});

// Item 2: the locked pane is for an encrypted page only.

test("shouldHideWhileLocked follows the page's encrypted state alone", () => {
  assert.equal(shouldHideWhileLocked(true), true);
  assert.equal(shouldHideWhileLocked(false), false);
});

test("the shell hides while locked on the page's encrypted state, never on the switch", () => {
  const callAt = shellText.indexOf("shouldHideWhileLocked(pageIsEncrypted)");
  assert.ok(callAt >= 0, "the shell calls shouldHideWhileLocked with the page's one state");
  assert.ok(!shellText.includes("shouldHideWhileLocked(encryptOn"), "the switch alone never drives the pane");
  // The state is set where a DXE1 page opens, after an encrypted save, and
  // cleared by the user-change reset.
  const successAt = shellText.indexOf("setPageIsEncrypted(true);");
  const loadedAt = shellText.indexOf("setLoadedEncrypted(true);");
  assert.ok(loadedAt >= 0 && successAt > loadedAt, "the state is set where the DXE1 page opens");
  assert.ok(shellText.includes("setPageIsEncrypted(encryptOn);"), "an encrypted save sets it by the switch at that moment");
  const resetAt = shellText.indexOf("const resetForUserChange = useCallback(");
  const resetBody = shellText.slice(resetAt, shellText.indexOf("}, [editSlug]);", resetAt));
  assert.ok(resetBody.includes("setPageIsEncrypted(false)"), "the user-change reset clears it");
});

// Item 3: the .dxe file name never shows.

test("loadedDisplayName shows the title, a plain row's filename only, never a .dxe name", () => {
  // The title wins on either row.
  assert.equal(loadedDisplayName({ title: "My page", filename: "my-page.dxe", encrypted: true }), "My page");
  assert.equal(loadedDisplayName({ title: "My page", filename: "my-page.md", encrypted: false }), "My page");
  // An encrypted row's .dxe filename never becomes the name.
  assert.equal(loadedDisplayName({ title: null, filename: "my-page.dxe", encrypted: true }), undefined);
  assert.equal(loadedDisplayName({ title: "", filename: "my-page.dxe", encrypted: true }), undefined);
  // A plain row keeps today's fallback.
  assert.equal(loadedDisplayName({ title: null, filename: "plain.md", encrypted: false }), "plain.md");
  assert.equal(loadedDisplayName({ title: "", filename: "notes.txt", encrypted: false }), "notes.txt");
  assert.equal(loadedDisplayName({ title: null, filename: null, encrypted: false }), undefined);
});

// Item 5 (as the addendum shapes it): a save never leaves as another account.

test("sendEncryptedSave sends as the account that started, or sends nothing and wipes", async () => {
  let sends = 0;
  let wipes = 0;
  const notMoved = await sendEncryptedSave({
    assertMoved: () => {},
    send: async () => {
      sends += 1;
      return new Response(null, { status: 200 });
    },
    wipe: () => {
      wipes += 1;
    },
  });
  assert.equal(notMoved.sent, true);
  assert.equal(notMoved.response.status, 200);
  assert.equal(sends, 1, "not moved: sends once");
  assert.equal(wipes, 0, "not moved: nothing is wiped");

  sends = 0;
  wipes = 0;
  const moved = await sendEncryptedSave({
    assertMoved: () => {
      throw new Error("the account moved");
    },
    send: async () => {
      sends += 1;
      return new Response(null, { status: 200 });
    },
    wipe: () => {
      wipes += 1;
    },
  });
  assert.deepEqual(moved, { sent: false });
  assert.equal(sends, 0, "moved: the request never goes out");
  assert.equal(wipes, 1, "moved: what was drawn is wiped once");
});

test("sendEncryptedSave adopts nothing of an answer the account moved during", async () => {
  let sends = 0;
  let wipes = 0;
  let movedDuring = false;
  const sent = await sendEncryptedSave({
    assertMoved: () => {
      if (movedDuring) throw new Error("the account moved");
    },
    send: async () => {
      sends += 1;
      movedDuring = true; // the account moves while the request is away
      return new Response(null, { status: 200 });
    },
    wipe: () => {
      wipes += 1;
    },
  });
  assert.deepEqual(sent, { sent: false }, "nothing of the answer enters the page");
  assert.equal(sends, 1, "the request itself went out as the starting account");
  assert.equal(wipes, 1, "what was drawn is wiped");
});

// Item 6: inlining touches image marks only.

test("inlining inlines the image and leaves a link with the same URL a link", async () => {
  const url = "/public/uploads/x.png";
  const bytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const read = async () => ({ mime: "image/png", bytes });
  const content = `![shot](${url}) and [open](${url}) and plain ${url}`;
  const { content: inlined, failed } = await inlineImages(content, [url], read);
  assert.deepEqual(failed, []);
  assert.ok(inlined.startsWith("![shot](data:image/png;base64,"), "the image mark is inlined");
  assert.ok(inlined.includes(`[open](${url})`), "a link with the same URL stays a link");
  assert.ok(inlined.includes(`plain ${url}`), "the URL in plain text stays");
});

// Addendum section 3: the open path words a changed account, not a lock.

test("the open path answers the session's userChanged with the changed-account words", () => {
  const catchAt = shellText.indexOf('error.code === "INVALID_STATE"');
  assert.ok(catchAt >= 0, "the shell catches the session's INVALID_STATE");
  const changedAt = shellText.indexOf("error.userChanged", catchAt);
  const lockedAt = shellText.indexOf('{ status: "locked-encrypted" }', catchAt);
  assert.ok(changedAt > catchAt && changedAt < lockedAt, "a changed account is answered before the locked gate");
  assert.ok(shellText.includes("The page was opening for the other account"), "the words speak of the changed account");
  // No plaintext may reach the editor: the setters run only after a decoded page.
  const loadAt = shellText.indexOf("const loadEncryptedPage = useCallback(");
  const catchBodyStart = shellText.indexOf("} catch (error) {", loadAt);
  const loadBody = shellText.slice(loadAt, catchBodyStart);
  assert.ok(loadBody.includes("setContent(decoded.plaintext)"), "the text is set only from a decoded page");
});

// Review round 2: a save's result enters the page only inside the guard.

test("stillSameAccount is true when the assert returns and false when it throws", () => {
  assert.equal(stillSameAccount(() => {}), true);
  assert.equal(
    stillSameAccount(() => {
      throw new Error("the account moved");
    }),
    false,
  );
});

test("each of the bar's four save paths guards its adoption, with no await after the guard", () => {
  const guardLine = "if (!stillSameAccount(() => assertAccountKeyGuard(saveGuard))) return;";
  // The scan starts at each adoption line and looks back: the save guard's
  // text also stands in front of onContentReplace?.( since round 3, so a
  // forward walk from the guard lines would count six spots and read the
  // wrong span for the two content replacements.
  const publishCalls = [];
  let at = barText.indexOf("onPublished?.(");
  while (at >= 0) {
    publishCalls.push(at);
    at = barText.indexOf("onPublished?.(", at + 1);
  }
  assert.equal(publishCalls.length, 4, `the bar adopts at onPublished?.( on four save paths (found ${publishCalls.length})`);
  let clearEnded = 0;
  for (const publishAt of publishCalls) {
    const guardAt = barText.lastIndexOf(guardLine, publishAt);
    assert.ok(guardAt >= 0, "the guard line stands before the adoption");
    // The span runs to the draft's clearing when that call follows the
    // publish line directly; an await slipped between the two breaks the
    // adjacency and the span stops at the publish line.
    const clearsNext = /^onPublished\?\.\([^)]*\);[ \t]*\n[ \t]*onClearDraft\?\.\(/.test(barText.slice(publishAt));
    if (clearsNext) clearEnded += 1;
    const endAt = clearsNext ? barText.indexOf("onClearDraft?.(", publishAt) : publishAt;
    const span = barText.slice(barText.lastIndexOf("\n", guardAt) + 1, endAt);
    assert.equal(span.includes("await"), false, "no await sits between the guard and the adoption");
  }
  assert.equal(clearEnded, 3, "three of the four paths clear the draft right after the publish line");
});

// Review round 3: nothing of the first account's page is set, shown, stored
// or announced after the reset. Every answer that arrives after a wait sets
// something only while the account that started the flow is still the
// account now.

// The set* scan of this round: inside the body found between the two
// markers, the calls that follow a wait are grouped (a call joins the group
// of the call before it when only braces, an else, an if opener, a pure
// const derivation, a comment or the group's own earlier call stands
// between), and every group that follows a wait carries the account check
// directly before its first call — from the last wait to the group, the
// check is the last one there and nothing but group lines follow it.
function groupLineContinues(line) {
  const l = line.replace(/\/\/.*$/, "").trim();
  if (l === "") return true;
  if (/^[)}{;\s]*$/.test(l)) return true; // braces and closers
  if (/^}\s*else\s*\{$/.test(l)) return true; // an else branch opening
  if (/^if\s*\(.*\)\s*\{$/.test(l)) return true; // an if opener around the group
  if (/^const\s+[A-Za-z_$][A-Za-z0-9_$]*\s*=/.test(l)) return true; // a pure derivation
  if (/^set[A-Za-z]+\(/.test(l)) return true; // the group's own earlier call
  return false;
}

function assertSetsGuarded(source, bodyStart, bodyEnd, guardNeedle, label) {
  const startAt = source.indexOf(bodyStart);
  assert.ok(startAt >= 0, `${label}: the body is found`);
  const endAt = source.indexOf(bodyEnd, startAt + bodyStart.length);
  assert.ok(endAt > startAt, `${label}: the body ends`);
  const body = source.slice(startAt, endAt);
  const calls = [];
  const setRe = /set[A-Z][A-Za-z]*\(/g;
  let m;
  while ((m = setRe.exec(body)) !== null) calls.push(m.index);
  assert.ok(calls.length > 0, `${label}: the body sets something`);

  const groups = [];
  for (const at of calls) {
    const last = groups[groups.length - 1];
    if (last) {
      const prevLineEnd = body.indexOf("\n", last.at) + 1;
      const between = body.slice(prevLineEnd, at).split("\n");
      if (between.every(groupLineContinues)) {
        last.calls.push(at);
        continue;
      }
    }
    groups.push({ at, calls: [at] });
  }

  let checked = 0;
  for (const group of groups) {
    const callAt = group.at;
    const lastAwait = body.lastIndexOf("await", callAt);
    if (lastAwait < 0) continue; // before the body's first wait: nothing arrived yet
    const span = body.slice(lastAwait, callAt);
    const needleAt = span.lastIndexOf(guardNeedle);
    assert.ok(needleAt >= 0, `${label}: a set group after a wait (${body.slice(callAt, callAt + 16)}…) carries the account check`);
    // From the check's own line to the group: the same line is adjacent on
    // its own; otherwise every line in between must be a group line.
    const rest = span.slice(needleAt + guardNeedle.length);
    const lineBreak = rest.indexOf("\n");
    const after = lineBreak < 0 ? "" : rest.slice(lineBreak + 1);
    const lines = after.split("\n");
    const lastLine = lines.pop().trim();
    const adjacent = lineBreak < 0
      || (lines.every(groupLineContinues) && lastLine === "");
    assert.ok(adjacent, `${label}: the account check stands directly before the set group (${body.slice(callAt, callAt + 16)}…)`);
    checked += 1;
  }
  assert.ok(checked > 0, `${label}: the scan saw a set group that follows a wait`);
  return body;
}

// Item 1: the encrypted save paths put no text back after the reset.

test("each onContentReplace?.( in the bar sits right behind its save's account guard", () => {
  const guardLine = "if (!stillSameAccount(() => assertAccountKeyGuard(saveGuard))) return;";
  let at = 0;
  let count = 0;
  for (;;) {
    const callAt = barText.indexOf("onContentReplace?.(", at);
    if (callAt < 0) break;
    count += 1;
    const guardAt = barText.lastIndexOf(guardLine, callAt);
    assert.ok(guardAt >= 0, "the guard line stands before onContentReplace?.(");
    const span = barText.slice(guardAt + guardLine.length, callAt);
    assert.equal(span.includes("await"), false, "no await sits between the guard and onContentReplace?.(");
    at = callAt + 1;
  }
  assert.equal(count, 2, "both content replacements (the publish and the update) are guarded");
});

// Item 2: a plain page's load adopts nothing for a moved account, and the
// reset starts the next account's own load.

test("the slug load is held to the account that started it, and the reset starts the next load", () => {
  assertSetsGuarded(
    shellText,
    "(async (): Promise<EditorGate | null> => {",
    "})()",
    "stillSameAccount(() => assertAccountKeyGuard(loadGuard)",
    "the load effect",
  );
  // The capture stands before the inner function's opening line, so the
  // .then that sets the gate holds the same guard.
  const iifeAt = shellText.indexOf("(async (): Promise<EditorGate | null> => {");
  const captureAt = shellText.lastIndexOf("const loadGuard = captureAccountKeyGuard();", iifeAt);
  assert.ok(captureAt >= 0, "the load captures its guard before the inner function starts");
  const between = shellText.slice(captureAt, iifeAt);
  assert.equal(between.includes("await"), false, "no wait sits between the capture and the inner function");
  // A load still in flight leaves every effect dependency unchanged, so the
  // reset bumps the run: the slug page loads again for the account just
  // signed in, and its own answer wins.
  const resetAt = shellText.indexOf("const resetForUserChange = useCallback(");
  const resetBody = shellText.slice(resetAt, shellText.indexOf("}, [editSlug]);", resetAt));
  assert.ok(resetBody.includes("if (editSlug) setLoadRun((n) => n + 1);"), "a slug page's reset bumps the load run");
});

// The gate is set in one place; that place answers only inside the guard.

test("the slug load's gate is set only inside its account guard", () => {
  const thenAt = shellText.indexOf(".then((gate) => {");
  assert.ok(thenAt >= 0, "the .then that sets the gate is found");
  const body = shellText.slice(thenAt, shellText.indexOf("});", thenAt));
  const ifAt = body.indexOf("if (gate");
  const setAt = body.indexOf("setGate(", ifAt);
  assert.ok(ifAt >= 0 && setAt > ifAt, "the gate is set after if (gate");
  const needleAt = body.indexOf("stillSameAccount(() => assertAccountKeyGuard(loadGuard)", ifAt);
  assert.ok(needleAt > ifAt && needleAt < setAt, "the account check stands between if (gate and setGate(");
});

// Item 3: the encrypted open and the version preview hold themselves.

test("the encrypted open and the version preview are held to the account that started them", () => {
  const loadBody = assertSetsGuarded(
    shellText,
    "const loadEncryptedPage = useCallback(",
    "[deleteEditorDrafts],",
    "stillSameAccount(() => assertAccountKeyGuard(loadGuard)",
    "loadEncryptedPage",
  );
  const loadCaptureAt = loadBody.indexOf("const loadGuard = captureAccountKeyGuard();");
  assert.ok(loadCaptureAt >= 0 && loadCaptureAt < loadBody.indexOf("await"), "the open captures its guard before the first wait");

  const previewBody = assertSetsGuarded(
    vhText,
    "const previewVersion = async (version: Version) => {",
    "\n  };",
    "stillSameAccount(() => assertAccountKeyGuard(previewGuard)",
    "previewVersion",
  );
  const previewCaptureAt = previewBody.indexOf("const previewGuard = captureAccountKeyGuard();");
  assert.ok(previewCaptureAt >= 0 && previewCaptureAt < previewBody.indexOf("await"), "the preview captures its guard before the first wait");
});

// Item 4: the restore's announcement reaches only the account that started it.

test("a restore announces only to the account that started it", () => {
  const startAt = vhText.indexOf("const restoreVersion = async (versionNum: number) => {");
  assert.ok(startAt >= 0, "restoreVersion is found");
  const body = vhText.slice(startAt, vhText.indexOf("\n  };", startAt));
  const captureAt = body.indexOf("const restoreGuard = captureAccountKeyGuard();");
  assert.ok(captureAt >= 0, "the restore captures its account guard");
  const checkLine = "if (!stillSameAccount(() => assertAccountKeyGuard(restoreGuard))) return;";
  const checkAt = body.indexOf(checkLine);
  assert.ok(checkAt > captureAt, "the account check stands before the announcement");
  const toastAt = body.indexOf("toast.success(", checkAt);
  assert.ok(toastAt > checkAt, "the guard stands before the restore's first toast");
  const restoredAt = body.indexOf("onRestored?.()", toastAt);
  assert.ok(restoredAt > toastAt, "onRestored?.( follows the toast");
  const span = body.slice(checkAt, restoredAt + "onRestored?.()".length);
  assert.equal(span.includes("await"), false, "no await sits between the guard and onRestored?.(");
  // The failure path answers inside the same guard, with no wait between.
  const catchAt = body.indexOf("} catch (err) {");
  const catchGuardAt = body.indexOf(checkLine, catchAt);
  const errorToastAt = body.indexOf("toast.error(", catchGuardAt);
  assert.ok(catchGuardAt > catchAt && errorToastAt > catchGuardAt, "the catch holds the guard before its toast.error(");
  const catchSpan = body.slice(catchGuardAt, errorToastAt);
  assert.equal(catchSpan.includes("await"), false, "no wait sits between the catch's guard and its toast");
});

// Item 5: the page password is checked against the account passphrase on the
// plain publish too.

test("the page password's passphrase check runs before either publish path", () => {
  const checkAt = barText.indexOf("if (passwordOn && (await isAccountPassphrase(password))) {");
  assert.ok(checkAt >= 0, "the passphrase check exists");
  assert.equal(barText.split("isAccountPassphrase(").length - 1, 1, "exactly one call in the bar");
  const encryptIfAt = barText.indexOf("if (encryptOn) {");
  assert.ok(encryptIfAt > checkAt, "the check sits before the first if (encryptOn) {");
});

// Item 6: the round 2 scan reaches the draft's clearing, so an await cannot
// hide between the publish line and it.

test("each draft clearing follows its path's publish line directly", () => {
  assert.equal(barText.split("onPublished?.(").length - 1, 4, "four publish-line adoptions");
  assert.equal(barText.split("onClearDraft?.(").length - 1, 3, "three draft clearings");
  const adjacent = barText.match(/onPublished\?\.\([^)]*\);[ \t]*\n[ \t]*onClearDraft\?\.\(/g) ?? [];
  assert.equal(adjacent.length, 3, "every draft clearing sits right behind its publish line");
});

// Review round 4: a toast that follows a wait is shown only to the account
// that started the flow. The bar's failure words reached a second account,
// and one of them carried the first account page's image count.

const BAR_FLOWS = [
  ["the image inlining", "const inlineUploadedImages = useCallback(async ("],
  ["handlePublish", "const handlePublish = useCallback(async () => {"],
  ["handleUpdate", "const handleUpdate = useCallback(async () => {"],
  ["the copy of the link", "const copyEncryptedLink = useCallback(async () => {"],
];
// `return;` in the flows, `return null;` in the image helper, which answers its caller.
const BAR_TOAST_GUARD = /if \(!stillSameAccount\(\(\) => assertAccountKeyGuard\((saveGuard|copyGuard)\)\)\) return(?: null)?;/g;
const BAR_SAVE_GUARD = "if (!stillSameAccount(() => assertAccountKeyGuard(saveGuard))) return;";

test("each toast of the bar that follows a wait carries the account check after that wait, with no wait between the check and the toast", () => {
  let afterAWait = 0;
  let beforeTheFirstWait = 0;
  const toastRe = /toast\.(?:error|success|info|warning|message|loading|promise)\(/g;
  let m;
  while ((m = toastRe.exec(barText)) !== null) {
    const toastAt = m.index;
    const lineStart = barText.lastIndexOf("\n", toastAt) + 1;
    if (/^\s*\/\//.test(barText.slice(lineStart, toastAt))) continue; // a comment, not a call
    // The flow the toast is in: the nearest of the four openers above it.
    let flowStart = -1;
    for (const [, opener] of BAR_FLOWS) flowStart = Math.max(flowStart, barText.lastIndexOf(opener, toastAt));
    assert.ok(flowStart >= 0, "the toast is inside one of the bar's four flows");
    const body = barText.slice(flowStart, toastAt);
    const lastAwait = body.lastIndexOf("await ");
    // A toast inside a catch is checked from that catch's opener: the failure
    // may have been thrown after any wait of the flow, so a guard on the
    // success path above the catch says nothing about it.
    const lastCatch = body.lastIndexOf("} catch");
    const spanStart = Math.max(lastAwait, lastCatch);
    if (spanStart < 0) {
      // Nothing could arrive in between: no wait has run yet in this flow.
      beforeTheFirstWait += 1;
      continue;
    }
    afterAWait += 1;
    const span = body.slice(spanStart);
    let guardEnd = -1;
    BAR_TOAST_GUARD.lastIndex = 0;
    let g;
    while ((g = BAR_TOAST_GUARD.exec(span)) !== null) guardEnd = g.index + g[0].length;
    const words = barText.slice(toastAt, toastAt + 36);
    assert.ok(guardEnd >= 0, `the toast "${words}…" follows a wait and carries the account check after it`);
    assert.equal(span.slice(guardEnd).includes("await "), false, `no wait sits between the account check and the toast "${words}…"`);
  }
  assert.equal(
    afterAWait,
    10,
    "ten toasts of the bar follow a wait: the inlining sentence, the passphrase refusal, two Published, the publish failure, two Updated, the update failure, and the copy's two",
  );
  assert.equal(beforeTheFirstWait, 2, "two toasts of the bar precede their flow's first wait (the empty content and the missing password)");
});

test("each save flow of the bar captures its guard before its try, where its catch can read it", () => {
  for (const opener of ["const handlePublish = useCallback(async () => {", "const handleUpdate = useCallback(async () => {"]) {
    const start = barText.indexOf(opener);
    assert.ok(start >= 0, `${opener} is found`);
    const body = barText.slice(start);
    const captureAt = body.indexOf("const saveGuard = captureAccountKeyGuard();");
    const tryAt = body.indexOf("try {");
    assert.ok(captureAt >= 0 && tryAt > captureAt, "the guard is captured before the try");
    assert.equal(body.slice(0, tryAt).includes("await "), false, "no wait runs before the capture");
    const catchAt = body.indexOf("} catch (err) {");
    const catchGuardAt = body.indexOf(BAR_SAVE_GUARD, catchAt);
    assert.ok(catchAt > tryAt && catchGuardAt > catchAt, "the catch holds the guard");
    assert.equal(body.slice(catchGuardAt, body.indexOf("toast.error(", catchGuardAt)).includes("await "), false, "no wait sits between the catch's guard and its toast");
  }
});
