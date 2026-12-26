// The web server must never read a large or media file to build a page: a
// whole `/content` answer in its memory is what got it OOMKilled (NEX-63).
// The three server components are run for real: each is compiled here, its
// imports are replaced by stubs, and the stubbed `getShareContent` records
// every call.
import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { readFileSync } from "node:fs";
import ts from "typescript";

const ROOT = new URL("../", import.meta.url);

/** Rules the components decide with are the real ones; every other import is a stub. */
const REAL = new Set(["@/lib/mime", "@/lib/share-viewer-mode", "@/lib/share-delivery"]);

const state = { share: null, reads: 0 };
globalThis.__shareRead = state;

const STUBS = {
  "@/lib/share-data": `
    export async function getShareMeta() { return globalThis.__shareRead.share; }
    export async function getShareContent() {
      globalThis.__shareRead.reads += 1;
      return { content: "", encoding: "utf8", password_protected: false };
    }`,
  "react/jsx-runtime": `
    export const Fragment = "fragment";
    export const jsx = (type, props) => ({ type, props });
    export const jsxs = jsx;`,
};

/** A stub that exports every name the importing file asks for. */
function namedStub(names) {
  return names
    .map((name) => `export const ${name} = Object.assign(function ${name}() { return null; }, { stub: ${JSON.stringify(name)} });`)
    .join("\n");
}

const wanted = new Map();

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "typescript" || specifier.startsWith("node:")) return nextResolve(specifier, context);
    if (REAL.has(specifier)) return nextResolve(new URL(`${specifier.slice(2)}.ts`, ROOT).href, context);
    if (context.parentURL?.endsWith(".tsx")) return { url: `stub:${specifier}`, shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith("stub:")) {
      const specifier = url.slice(5);
      const source = STUBS[specifier] ?? namedStub([...(wanted.get(specifier) ?? [])]);
      return { format: "module", source, shortCircuit: true };
    }
    if (!url.endsWith(".tsx")) return nextLoad(url, context);
    const source = readFileSync(new URL(url), "utf8");
    for (const [, names, specifier] of source.matchAll(/^import\s+\{([^}]*)\}\s+from\s+"([^"]+)";/gm)) {
      const set = wanted.get(specifier) ?? new Set();
      for (const name of names.split(",").map((n) => n.trim())) {
        if (name && !name.startsWith("type ")) set.add(name.split(" as ")[0]);
      }
      wanted.set(specifier, set);
    }
    const out = ts.transpileModule(source, {
      compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    });
    return { format: "module", source: out.outputText, shortCircuit: true };
  },
});

STUBS["next/link"] = `${namedStub(["Link"])}\nexport default Link;`;
STUBS["next/image"] = `${namedStub(["Image"])}\nexport default Image;`;
// A component is called once, as on its first paint: state holds its first value.
STUBS["react"] = `
  ${namedStub(["Suspense"])}
  export const useState = (value) => [typeof value === "function" ? value() : value, () => {}];
  export const useEffect = () => {};`;
STUBS["@/app/(content)/_ui/public-styles"] = namedStub(["textLink", "squareButton"]);
STUBS["@/lib/api-client"] = `
  export const getApiUrl = (path) => "https://api.test" + path;
  export async function authFetch() { throw new Error("not called on first paint"); }`;

const load = (path) => import(new URL(path, ROOT).href);

const VIDEO = { mime_type: "video/mp4", filename: "intro.mp4", file_size: 61_040_403 };
const HUGE_VIDEO = { mime_type: "video/mp4", filename: "long.mp4", file_size: 500 * 1024 * 1024 };
const ZIP = { mime_type: "application/zip", filename: "all.zip", file_size: 500 * 1024 * 1024 };
const BIG_PAGE = { mime_type: "text/html", filename: "report.html", file_size: 50 * 1024 * 1024 };
const SMALL_PAGE = { mime_type: "text/html", filename: "note.html", file_size: 4_000 };

function share(file) {
  return {
    id: "id", slug: "abc", title: null, view_count: 0, created_at: "2026-12-25T00:00:00Z", expires_at: null,
    is_private: false, is_owner: false, has_password: false, burn_after_reading: false, one_time_download: false,
    group_files: [], ...file,
  };
}

/** Every element in a rendered tree, the components of the module under test left unrendered. */
function* elements(node) {
  if (Array.isArray(node)) for (const child of node) yield* elements(child);
  else if (node && typeof node === "object" && "type" in node) {
    yield node;
    yield* elements(Object.values(node.props ?? {}));
  }
}

async function readsBy(run) {
  state.reads = 0;
  const tree = await run();
  return { reads: state.reads, tree };
}

const UNSIZED_PAGE = { mime_type: "text/html", filename: "old.html", file_size: null };

const LARGE = [["61 MB video", VIDEO], ["500 MB video", HUGE_VIDEO], ["500 MB zip", ZIP], ["50 MB page", BIG_PAGE],
  ["page with no recorded size", UNSIZED_PAGE]];

test("the share page body does not read a large file on the server", async () => {
  const { ShareBody } = await load("app/(content)/s/[slug]/share-body.tsx");
  for (const [label, file] of LARGE) {
    const { reads } = await readsBy(() =>
      ShareBody({
        slug: "abc", filename: file.filename, mimeType: file.mime_type, fileSize: file.file_size,
        viaAccount: false, groupFiles: [], gated: false, needsReveal: false, isAuthenticated: false,
      }));
    assert.equal(reads, 0, label);
  }
  const small = await readsBy(() =>
    ShareBody({
      slug: "abc", filename: SMALL_PAGE.filename, mimeType: SMALL_PAGE.mime_type, fileSize: SMALL_PAGE.file_size,
      viaAccount: false, groupFiles: [], gated: false, needsReveal: false, isAuthenticated: false,
    }));
  assert.equal(small.reads, 1, "a small page is still rendered by the server");
});

test("the embed does not read a large file on the server", async () => {
  const { default: EmbedPage } = await load("app/(content)/embed/[slug]/page.tsx");
  for (const [label, file] of LARGE) {
    state.share = share(file);
    const { reads } = await readsBy(() => EmbedPage({ params: Promise.resolve({ slug: "abc" }) }));
    assert.equal(reads, 0, label);
  }
  state.share = share(SMALL_PAGE);
  const small = await readsBy(() => EmbedPage({ params: Promise.resolve({ slug: "abc" }) }));
  assert.equal(small.reads, 1);
});

test("a large page is not handed to the full-screen viewer, which reads it on the server", async () => {
  const { default: SharePage } = await load("app/(content)/s/[slug]/page.tsx");
  const uses = (tree, name) => [...elements(tree)].some((el) => el.type?.stub === name);

  for (const file of [BIG_PAGE, UNSIZED_PAGE]) {
    state.share = share(file);
    const big = await SharePage({ params: Promise.resolve({ slug: "abc" }) });
    assert.ok(!uses(big, "HtmlArtifactLoader"), file.filename);
    assert.ok(uses(big, "ShareBody"), file.filename);
  }

  state.share = share(SMALL_PAGE);
  const small = await SharePage({ params: Promise.resolve({ slug: "abc" }) });
  assert.ok(uses(small, "HtmlArtifactLoader"));
});

// A PDF is fetched and framed from the browser's copy, as before NEX-63, so showing
// it does not depend on the framing headers on the API's `/raw` answer.
test("a public PDF is not framed straight from the API, and video still streams from it", async () => {
  const { StreamedShareContent } = await load("components/streamed-share-content.tsx");
  const paint = (mimeType) =>
    [...elements(StreamedShareContent({ slug: "abc", filename: "f", mimeType, delivery: "media", viaAccount: false }))];

  assert.deepEqual(paint("application/pdf").filter((el) => el.type === "iframe"), []);
  const video = paint("video/mp4").find((el) => el.type === "video");
  assert.equal(video.props.src, "https://api.test/api/shares/abc/raw");
});

test("the embed does not call a file of unknown size too large", async () => {
  const { default: EmbedPage } = await load("app/(content)/embed/[slug]/page.tsx");
  const message = async (file) => {
    state.share = share(file);
    const tree = await EmbedPage({ params: Promise.resolve({ slug: "abc" }) });
    return [...elements(tree)].find((el) => el.props?.message)?.props.message;
  };

  assert.equal(await message(BIG_PAGE), "This file is too large to show in an embed.");
  assert.equal(await message(UNSIZED_PAGE), "This file can't be shown in an embed.");
});
