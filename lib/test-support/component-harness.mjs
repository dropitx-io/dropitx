/**
 * Runs a component or hook of this app under node, with no DOM: TSX is
 * transpiled on load, `@/` paths resolve to the repository, chosen imports are
 * replaced by stand-ins, and `react` can be a small hook runtime so effects run.
 * Import the module under test with `await import()` AFTER calling `standIn`.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

const ROOT = new URL("../../", import.meta.url);
const EXTENSIONS = ["", ".ts", ".tsx", ".mjs", ".js", "/index.ts", "/index.tsx"];
const stubs = new Map();
const hooked = new Set();

function fileFor(url) {
  for (const extension of EXTENSIONS) {
    const path = fileURLToPath(url) + extension;
    if (existsSync(path) && statSync(path).isFile()) return pathToFileURL(path).href;
  }
  return null;
}

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "react" && hooked.has(context.parentURL)) return { url: "stand-in:hooks", shortCircuit: true };
    if (stubs.has(specifier)) return { url: `stand-in:${specifier}`, shortCircuit: true };
    if (specifier.endsWith(".css")) return { url: "stand-in:css", shortCircuit: true };
    const local = specifier.startsWith("@/")
      ? new URL(specifier.slice(2), ROOT)
      : specifier.startsWith(".") && context.parentURL?.startsWith(ROOT.href) && !context.parentURL.includes("/node_modules/")
        ? new URL(specifier, context.parentURL)
        : null;
    const found = local && fileFor(local);
    return found ? { url: found, shortCircuit: true } : next(specifier, context);
  },
  load(url, context, next) {
    const source = (text) => ({ format: "module", source: text, shortCircuit: true });
    if (url === "stand-in:css") return source("");
    if (url === "stand-in:hooks") {
      const names = ["createContext", "useState", "useRef", "useMemo", "useCallback", "useEffect", "useContext", "useSyncExternalStore"];
      return source(names.map((name) => `export const ${name} = (...a) => globalThis.__hooks.${name}(...a);`).join("\n"));
    }
    if (url.startsWith("stand-in:")) {
      const specifier = url.slice("stand-in:".length);
      const lines = Object.keys(stubs.get(specifier)).map((name) =>
        name === "default"
          ? `export default globalThis.__standIns.get(${JSON.stringify(specifier)}).default;`
          : `export const ${name} = globalThis.__standIns.get(${JSON.stringify(specifier)}).${name};`,
      );
      return source(lines.join("\n"));
    }
    if (url.startsWith(ROOT.href) && !url.includes("/node_modules/") && /\.tsx?$/.test(url)) {
      const { outputText } = ts.transpileModule(readFileSync(fileURLToPath(url), "utf8"), {
        fileName: fileURLToPath(url),
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
      });
      return source(outputText);
    }
    return next(url, context);
  },
});
globalThis.__standIns = stubs;
// Modules call createContext while they load, before anything is mounted.
globalThis.__hooks = { createContext: () => ({ Provider: part("Provider") }) };

/** Replaces an import with these exports. */
export function standIn(specifier, exports) {
  stubs.set(specifier, exports);
}

/** A named component that renders nothing: found again in the output by identity. */
export function part(name) {
  return { [name]: () => null }[name];
}

/** These files get the hook runtime for their `react` import. */
export function runHooksOf(...paths) {
  for (const path of paths) hooked.add(new URL(path, ROOT).href);
}

const changed = (before, after) => !before || !after || before.length !== after.length || after.some((value, i) => !Object.is(value, before[i]));

/** One mounted component or hook: `render()` again after a stand-in value changed. */
export function mount(run) {
  const slots = [];
  let at = 0;
  let queued = [];
  let dirty = false;
  const memo = (make, deps) => {
    const i = at++;
    if (!slots[i] || changed(slots[i].deps, deps)) slots[i] = { value: make(), deps };
    return slots[i].value;
  };
  const hooks = {
    createContext: () => ({ Provider: part("Provider") }),
    useContext: () => null,
    useSyncExternalStore: (_subscribe, read) => read(),
    useState(initial) {
      const i = at++;
      slots[i] ??= { value: typeof initial === "function" ? initial() : initial };
      const set = (next) => {
        if (slots[i] === undefined) return; // unmounted: React ignores the update
        const value = typeof next === "function" ? next(slots[i].value) : next;
        if (!Object.is(value, slots[i].value)) {
          slots[i].value = value;
          dirty = true;
        }
      };
      return [slots[i].value, set];
    },
    useRef: (initial) => memo(() => ({ current: initial }), []),
    useMemo: memo,
    useCallback: (fn, deps) => memo(() => fn, deps),
    useEffect(effect, deps) {
      const i = at++;
      if (!slots[i] || changed(slots[i].deps, deps)) queued.push({ i, effect, deps });
    },
  };
  const mounted = {
    output: undefined,
    render() {
      let rounds = 0;
      do {
        dirty = false;
        at = 0;
        queued = [];
        globalThis.__hooks = hooks;
        mounted.output = run();
        for (const { i, effect, deps } of queued) {
          slots[i]?.cleanup?.();
          slots[i] = { deps, cleanup: effect() };
        }
      } while (dirty && ++rounds < 20);
      return mounted.output;
    },
  };
  mounted.unmount = () => {
    for (const slot of slots) slot?.cleanup?.();
    slots.length = 0;
  };
  mounted.render();
  return mounted;
}

/** Every element of a type in a rendered tree, looking through children and element props. */
export function findAll(node, type, found = []) {
  if (Array.isArray(node)) for (const child of node) findAll(child, type, found);
  else if (node && typeof node === "object" && node.props) {
    if (node.type === type) found.push(node);
    for (const value of Object.values(node.props)) findAll(value, type, found);
  }
  return found;
}

/** The text an element tree shows. */
export function textOf(node) {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  return node?.props ? textOf(node.props.children) : "";
}

/** Lets resolved promises and their handlers run. */
export const settle = () => new Promise((resolve) => setImmediate(resolve));
