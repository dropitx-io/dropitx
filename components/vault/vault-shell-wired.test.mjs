// The vault shell wiring (brief section 4): W1 to W8. The files are read as
// text, as components/vault/vault-provider-wired.test.mjs does — node --test
// has no DOM here.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const vaultDir = fileURLToPath(new URL(".", import.meta.url));
const appVaultDir = path.resolve(vaultDir, "../../app/(public)/vault");

function walk(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out;
}

const read = (relative) => readFileSync(path.resolve(vaultDir, relative), "utf8");

test("W1: the sidebar nav has the Vault entry after Editor, active on /vault…", () => {
  const text = readFileSync(fileURLToPath(new URL("../dashboard-sidebar-nav.tsx", import.meta.url)), "utf8");
  assert.match(
    text,
    /href:\s*"\/vault",\s*label:\s*"Vault",\s*icon:\s*Library,\s*active:\s*\(p\)\s*=>\s*p\.startsWith\("\/vault"\)/,
    'the entry { href: "/vault", label: "Vault", icon: Library, active: (p) => p.startsWith("/vault") }',
  );
  const editorAt = text.indexOf('label: "Editor"');
  const vaultAt = text.indexOf('label: "Vault"');
  const favoritesAt = text.indexOf('label: "Favorites"');
  assert.ok(editorAt !== -1 && vaultAt !== -1 && favoritesAt !== -1);
  assert.ok(editorAt < vaultAt && vaultAt < favoritesAt, "Vault sits after Editor and before Favorites");
});

test("W2: routeTitle answers Vault for /vault", () => {
  const text = readFileSync(fileURLToPath(new URL("../dashboard-mobile-nav.tsx", import.meta.url)), "utf8");
  assert.match(text, /pathname\.startsWith\("\/vault"\)\s*\)\s*return\s+"Vault"/);
});

const pages = ["[[...rest]]/page.tsx"].map((page) => path.join(appVaultDir, page));

test("W3: the one route names the view on a hard load and hands it to the shared body", () => {
  for (const page of pages) {
    assert.match(readFileSync(page, "utf8"), /<VaultPageBody\b/, `${page}: renders the shared body`);
  }
  const route = readFileSync(pages[0], "utf8");
  assert.match(route, /rest = \[\]/, "the catch-all's segments");
  assert.match(route, /first === "all"/, "the list view is the all address");
  const body = readFileSync(path.join(appVaultDir, "_ui/vault-page.tsx"), "utf8");
  const at = ["getSessionUser(", "vaultEnabledFor(", "<VaultGuard ", "<AccountKeyProvider>", "<VaultProvider>", "<VaultScreen "].map((part) =>
    body.indexOf(part),
  );
  assert.ok(at.every((index) => index !== -1), `every part is there: ${at.join(", ")}`);
  assert.deepEqual(at, [...at].sort((a, b) => a - b), "in that order");
});

test("W4: the title of the route page is Vault — DropItX", () => {
  for (const page of pages) {
    assert.match(readFileSync(page, "utf8"), /title:\s*vaultMetadata\.title/, `${page}: the shared metadata title`);
  }
  const frame = readFileSync(path.join(appVaultDir, "_ui/vault-frame.tsx"), "utf8");
  assert.match(frame, /title:\s*"Vault — DropItX"/, "the shared title");
});

test("W5: middleware.ts has /vault in NO_STORE_PATHS", () => {
  const text = readFileSync(path.resolve(vaultDir, "../../middleware.ts"), "utf8");
  assert.match(text, /NO_STORE_PATHS\s*=\s*\[[^\]]*"\/vault"/);
});

test("W6: the new files hold no console, storage, HTML or theme leaks", () => {
  const files = [
    ...walk(vaultDir).filter((file) => file.endsWith(".tsx") || file.endsWith(".ts")),
    ...walk(appVaultDir),
    path.resolve(vaultDir, "../../lib/vault/ui-marks.ts"),
    path.resolve(vaultDir, "../../lib/vault/markdown-guard.ts"),
    path.resolve(vaultDir, "../../lib/vault/sync-runner.ts"),
    path.resolve(vaultDir, "../../lib/vault/client-cache.ts"),
  ];
  const banned = [
    /console\./,
    /sessionStorage/,
    /document\.cookie/,
    /dangerouslySetInnerHTML/,
    // The reader hands the worker's finished tree to ReactMarkdown through
    // rehypePlugins, so the ban names the raw-HTML mechanisms, not the word.
    /rehype-raw|rehypeRaw|allowDangerousHtml/,
    /next-themes/,
    /dark:/,
    /prefers-color-scheme/,
  ];
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    for (const pattern of banned) {
      assert.doesNotMatch(text, pattern, `${file}: ${String(pattern)}`);
    }
  }
});

test("W7: localStorage appears in exactly one file under components/vault, with the last-vault key", () => {
  const files = walk(vaultDir).filter((file) => (file.endsWith(".tsx") || file.endsWith(".ts")) && !file.includes(".test."));
  const withStorage = files.filter((file) => /localStorage/.test(readFileSync(file, "utf8")));
  assert.equal(withStorage.length, 1, `exactly one file holds localStorage: ${withStorage.join(", ")}`);
  assert.match(readFileSync(withStorage[0], "utf8"), /dropitx:vault:last:/, "the key dropitx:vault:last:");
});

test("W8: note-reader.tsx holds an img component and the confirm call, and no href attribute", () => {
  const text = read("note-reader.tsx");
  assert.match(text, /img:\s*\(/, "an img component replaces the image");
  assert.match(text, /window\.confirm\(/, "a link opens only after a confirm");
  assert.doesNotMatch(text, /href\s*=/, "no href= anywhere in the reader");
});

test("W9: the sync hook makes one runner per client and starts the new one with a full request", () => {
  const text = readFileSync(fileURLToPath(new URL("use-vault-sync.tsx", import.meta.url)), "utf8");
  assert.match(text, /madeForRef/, "a ref holds the client the runner was made for");
  assert.match(text, /madeForRef\.current\s*!==\s*clientRef\.current/, "the hook compares the runner's client with the current one");
  assert.match(text, /runnerRef\.current\.dispose\(\)/, "the old runner is disposed when the client is another object");
  assert.match(text, /madeForRef\.current\s*=\s*clientRef\.current/, "the new runner is bound to its client");
});

test("W10: the note head's file name can truncate, and no span in the head is shrink-0", () => {
  const text = readFileSync(fileURLToPath(new URL("vault-note-pane.tsx", import.meta.url)), "utf8");
  assert.match(text, /className="min-w-0 truncate text-foreground"/, "the file span can truncate");
  assert.doesNotMatch(text, /span className="[^"]*shrink-0/, "no span in the pane's head is shrink-0");
});

test("W11: a long path in the note list cannot widen its column, so it ends in an ellipsis", () => {
  const list = read("vault-note-list.tsx");
  // A grid track sized `auto` grows with a one-line path; grid-cols-1 is minmax(0, 1fr).
  assert.match(list, /className="grid grid-cols-1 gap-1 p-2"/);
  assert.match(list, /block truncate font-mono/);
});

test("W12: the gate boxes and the skeleton keep off the edge of the unpadded sheet", () => {
  const boxes = read("vault-gate-boxes.tsx");
  assert.equal(boxes.match(/data-vault-box/g)?.length, 2, "the skeleton and the blocked box");
  const frame = readFileSync(path.join(appVaultDir, "_ui/vault-frame.tsx"), "utf8");
  const sheet = frame.match(/VAULT_SHEET =\s*"([^"]+)"/)?.[1] ?? "";
  assert.ok(sheet.includes("**:data-vault-box:px-4"), "phone side padding");
  assert.ok(sheet.includes("**:data-vault-box:pt-5"), "phone top padding");
  assert.ok(sheet.includes("md:**:data-vault-box:p-6"), "wider padding, as the sheet itself has");
});
