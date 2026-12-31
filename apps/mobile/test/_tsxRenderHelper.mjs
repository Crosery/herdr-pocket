/**
 * Shared Node.js TSX compilation, module hook registration, and React element-tree
 * render helper for `apps/mobile/test/*.test.ts`.
 *
 * Lives in a `.mjs` module so mobile `.test.ts` suites never need dynamic
 * `const fsSpec = "node:fs"; import(fsSpec)` workarounds for Expo's tsconfig,
 * while compiling and genuinely rendering real `.tsx` components.
 */
import * as nodeChildProcess from "node:child_process";
import * as nodeFs from "node:fs";
import * as nodeHttp from "node:http";
import { createRequire, registerHooks, stripTypeScriptTypes } from "node:module";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
import * as nodeUrl from "node:url";
import { renderToStaticMarkup } from "react-dom/server";

export {
  nodeChildProcess,
  nodeFs,
  nodeHttp,
  nodeOs,
  nodePath,
  nodeUrl,
  registerHooks,
  renderToStaticMarkup,
  stripTypeScriptTypes,
};

export const MOBILE_ROOT = nodePath.resolve(nodePath.dirname(nodeUrl.fileURLToPath(import.meta.url)), "..");
export const PROTOCOL_ENTRY_URL = new URL("../../../packages/protocol/src/index.ts", import.meta.url).href;

const mobileRequire = createRequire(new URL("../package.json", import.meta.url));
const tsCompiler = mobileRequire("typescript");

export function transpileTsxSource(source, filePath, options = {}) {
  const { stripBinaryRequires = true } = options;
  const prepared = stripBinaryRequires
    ? source.replace(/require\(["'][^"']+\.(?:webp|png|jpe?g|gif|mp4)["']\)/g, "1")
    : source;
  const out = tsCompiler.transpileModule(prepared, {
    fileName: filePath,
    compilerOptions: {
      module: tsCompiler.ModuleKind.ESNext,
      target: tsCompiler.ScriptTarget.ES2022,
      jsx: tsCompiler.JsxEmit.ReactJSX,
    },
  });
  return out.outputText;
}

export function createVirtualZustandSource() {
  return `
    function createImpl(initializer) {
      let state;
      const listeners = new Set();
      const getState = () => state;
      const setState = (partial, replace) => {
        const next = typeof partial === "function" ? partial(state) : partial;
        if (next === state) return;
        const prev = state;
        state = replace ? next : Object.assign({}, state, next);
        for (const l of listeners) l(state, prev);
      };
      const subscribe = (l) => { listeners.add(l); return () => listeners.delete(l); };
      const api = { getState, setState, subscribe };
      state = initializer(setState, getState, api);
      const useStore = (selector) => (typeof selector === "function" ? selector(state) : state);
      Object.assign(useStore, api);
      return useStore;
    }
    export function create(initializer) {
      return typeof initializer === "function" ? createImpl(initializer) : createImpl;
    }
  `;
}

export function createVirtualZustandMiddlewareSource() {
  return `
    export function createJSONStorage(getStorage) {
      return {
        getItem: async (n) => { const r = await getStorage().getItem(n); return r ? JSON.parse(r) : null; },
        setItem: async (n, v) => { await getStorage().setItem(n, JSON.stringify(v)); },
        removeItem: async (n) => { await getStorage().removeItem(n); },
      };
    }
    export function persist(initializer) { return (set, get, api) => initializer(set, get, api); }
  `;
}

export function createVirtualReactHostSource(globalHostKey) {
  return `
    const H = () => globalThis[${JSON.stringify(globalHostKey)}];
    export function useState(init) { return H().useState(init); }
    export function useRef(init) { return H().useRef(init); }
    export function useCallback(fn) { return fn; }
    export function useMemo(fn) { return fn(); }
    export function useEffect(fn, deps) { return H().useEffect(fn, deps); }
    export function useLayoutEffect(fn, deps) { return H().useEffect(fn, deps); }
    export function useSyncExternalStore(subscribe, getSnapshot) { return getSnapshot(); }
    export function createContext(defaultValue) {
      const ctx = { _currentValue: defaultValue };
      ctx.Provider = ({ value, children }) => {
        const prev = ctx._currentValue;
        ctx._currentValue = value;
        const out = createElement(Fragment, null, children);
        ctx._currentValue = prev;
        return out;
      };
      return ctx;
    }
    export function useContext(ctx) { return ctx ? ctx._currentValue : undefined; }
    export function memo(c) { return c; }
    export function forwardRef(fn) { return function Forwarded(props) { return fn(props, props?.ref ?? null); }; }
    export const Fragment = Symbol.for("react.fragment");
    export function createElement(type, props, ...children) {
      const flat = children.length === 0 ? undefined : children.length === 1 ? children[0] : children;
      return { $$type: "el", type, props: { ...(props || {}), ...(flat !== undefined ? { children: flat } : {}) } };
    }
    export default {
      useState,
      useRef,
      useCallback,
      useMemo,
      useEffect,
      useLayoutEffect,
      useSyncExternalStore,
      createContext,
      useContext,
      memo,
      forwardRef,
      Fragment,
      createElement,
    };
  `;
}

export function createVirtualJsxRuntimeSource() {
  return `
    export const Fragment = Symbol.for("react.fragment");
    export function jsx(type, props, key) {
      return { $$type: "el", type, key, props: props || {} };
    }
    export const jsxs = jsx;
  `;
}

function depsChanged(prev, next) {
  if (!prev || !next) return true;
  if (prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

/**
 * Per-component-instance hook host supporting nested function components,
 * `useState`, `useRef`, `useEffect` (with dependency comparison and `flushEffects()`),
 * and full React element-tree expansion (`expandElement`).
 */
export function createInteractiveReactHost() {
  const slots = new Map();
  let currentPath = "root";
  let stateCursor = 0;
  let refCursor = 0;
  let effectCursor = 0;
  let darkMode = false;
  let pendingEffects = [];
  const activeCleanups = [];

  function getSlot(path) {
    let slot = slots.get(path);
    if (!slot) {
      slot = { states: [], refs: [], effects: [] };
      slots.set(path, slot);
    }
    return slot;
  }

  const host = {
    reset() {
      for (const cleanup of activeCleanups.splice(0)) {
        try {
          cleanup();
        } catch {
          // ignore test teardown cleanup errors
        }
      }
      slots.clear();
      pendingEffects = [];
      currentPath = "root";
      stateCursor = 0;
      refCursor = 0;
      effectCursor = 0;
    },
    beginRender() {
      currentPath = "root";
      stateCursor = 0;
      refCursor = 0;
      effectCursor = 0;
      pendingEffects = [];
    },
    useState(init) {
      const slot = getSlot(currentPath);
      const idx = stateCursor++;
      if (idx >= slot.states.length) {
        slot.states[idx] = typeof init === "function" ? init() : init;
      }
      const setState = (next) => {
        slot.states[idx] = typeof next === "function" ? next(slot.states[idx]) : next;
      };
      return [slot.states[idx], setState];
    },
    useRef(init) {
      const slot = getSlot(currentPath);
      const idx = refCursor++;
      if (idx >= slot.refs.length) slot.refs[idx] = { current: init };
      return slot.refs[idx];
    },
    useEffect(fn, deps) {
      const slot = getSlot(currentPath);
      const idx = effectCursor++;
      const prev = slot.effects[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        const entry = { deps, cleanup: prev?.cleanup };
        slot.effects[idx] = entry;
        pendingEffects.push({ fn, entry });
      }
    },
    flushEffects() {
      const queued = pendingEffects.splice(0);
      for (const { fn, entry } of queued) {
        if (typeof entry.cleanup === "function") {
          try {
            entry.cleanup();
          } catch {
            // ignore cleanup errors
          }
          entry.cleanup = undefined;
        }
        const ret = fn();
        if (typeof ret === "function") {
          entry.cleanup = ret;
          activeCleanups.push(ret);
        }
      }
    },
    setDark(dark) {
      darkMode = Boolean(dark);
    },
    isDark() {
      return darkMode;
    },
    expandElement(node, pathPrefix = "root") {
      if (node === null || node === undefined || typeof node === "boolean") return [];
      if (typeof node === "string" || typeof node === "number") return [String(node)];
      if (Array.isArray(node)) {
        return node.flatMap((child, idx) => host.expandElement(child, `${pathPrefix}[${idx}]`));
      }
      if (typeof node === "object" && node.$$type === "el") {
        const el = node;
        const keySeg = el.key !== undefined && el.key !== null ? `#${String(el.key)}` : "";
        if (typeof el.type === "function") {
          const fnName = el.type.displayName || el.type.name || "Fn";
          const nextPath = `${pathPrefix}/${fnName}${keySeg}`;
          const prevPath = currentPath;
          const prevSC = stateCursor;
          const prevRC = refCursor;
          const prevEC = effectCursor;
          currentPath = nextPath;
          stateCursor = 0;
          refCursor = 0;
          effectCursor = 0;
          let rendered;
          try {
            rendered = el.type(el.props || {});
          } finally {
            currentPath = prevPath;
            stateCursor = prevSC;
            refCursor = prevRC;
            effectCursor = prevEC;
          }
          return host.expandElement(rendered, nextPath);
        }
        if (typeof el.type === "symbol") {
          return host.expandElement(el.props?.children, pathPrefix);
        }
        const tag = String(el.type);
        const childPath = `${pathPrefix}/${tag}${keySeg}`;
        const rawChildren = el.props?.children;
        const resolvedChildren =
          typeof rawChildren === "function"
            ? rawChildren({ pressed: false })
            : rawChildren;
        return [
          {
            tag,
            props: el.props || {},
            children: host.expandElement(resolvedChildren, childPath),
          },
        ];
      }
      return [];
    },
    render(Component, props = {}) {
      host.beginRender();
      const rootEl = { $$type: "el", type: Component, props };
      return host.expandElement(rootEl, "root").filter((x) => typeof x !== "string");
    },
  };

  return host;
}

export function collectText(nodes) {
  let out = "";
  for (const n of nodes) {
    if (typeof n === "string") out += n;
    else if (n && typeof n === "object" && Array.isArray(n.children)) out += collectText(n.children);
  }
  return out;
}

export function findNodes(nodes, pred) {
  const out = [];
  const walk = (list) => {
    for (const item of list) {
      if (typeof item === "string" || !item || typeof item !== "object") continue;
      if (pred(item)) out.push(item);
      if (Array.isArray(item.children)) walk(item.children);
    }
  };
  walk(nodes);
  return out;
}

export function flattenStyle(style) {
  if (!style) return {};
  if (typeof style === "function") return flattenStyle(style({ pressed: false }));
  if (Array.isArray(style)) {
    return Object.assign({}, ...style.map((s) => flattenStyle(s)));
  }
  if (typeof style === "object") return { ...style };
  return {};
}

/**
 * Installs a Node.js module resolution + TypeScript/TSX compilation hook for mobile tests.
 * Uses static `node:fs` / `node:module` imports (never dynamic `fsSpec` obfuscation).
 */
export function installMobileTsxHooks(options = {}) {
  const {
    namespace = "hp-mobile-tsx",
    stubs = {},
    resolveOverride,
    transpileTs = false,
    stripBinaryRequires = true,
  } = options;

  const stubMap = new Map(Object.entries(stubs));
  const virtualPrefix = `virtual-${namespace}:`;
  const assetPrefix = `virtual-${namespace}-asset:`;

  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "@herdr-pocket/protocol") {
        return { url: PROTOCOL_ENTRY_URL, shortCircuit: true };
      }
      if (resolveOverride) {
        const custom = resolveOverride(specifier, context);
        if (custom) return custom;
      }
      if (stubMap.has(specifier)) {
        return { url: `${virtualPrefix}${encodeURIComponent(specifier)}`, shortCircuit: true };
      }
      if (/\.(?:webp|png|jpe?g|gif|mp4)$/i.test(specifier)) {
        return { url: `${assetPrefix}${encodeURIComponent(specifier)}`, shortCircuit: true };
      }
      if (context.parentURL?.startsWith(virtualPrefix)) {
        return nextResolve(specifier, { ...context, parentURL: import.meta.url });
      }
      if (
        (specifier.startsWith("./") || specifier.startsWith("../")) &&
        !/\.[a-z0-9]+$/i.test(specifier) &&
        context.parentURL?.startsWith("file://")
      ) {
        const base = new URL(specifier, context.parentURL);
        for (const ext of [".ts", ".tsx", "/index.ts", "/index.tsx"]) {
          const candidate = new URL(base.href + ext);
          if (nodeFs.existsSync(nodeUrl.fileURLToPath(candidate))) {
            return { url: candidate.href, shortCircuit: true };
          }
        }
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url.startsWith(assetPrefix)) {
        return { format: "module", source: "export default 1;", shortCircuit: true };
      }
      if (url.startsWith(virtualPrefix)) {
        const key = decodeURIComponent(url.slice(virtualPrefix.length));
        return { format: "module", source: stubMap.get(key) ?? "export default {};", shortCircuit: true };
      }
      if (url.startsWith("file://") && !url.includes("/node_modules/")) {
        const clean = url.split("?")[0].split("#")[0];
        if (clean.endsWith(".css")) {
          return { format: "module", source: "export default {};", shortCircuit: true };
        }
        if (clean.endsWith(".tsx") || (transpileTs && clean.endsWith(".ts"))) {
          const fsPath = nodeUrl.fileURLToPath(clean);
          const src = nodeFs.readFileSync(fsPath, "utf8");
          return {
            format: "module",
            source: transpileTsxSource(src, fsPath, { stripBinaryRequires }),
            shortCircuit: true,
          };
        }
      }
      return nextLoad(url, context);
    },
  });
}

export function readMobileModuleAsJs(relPath) {
  const abs = nodePath.join(MOBILE_ROOT, relPath);
  const src = nodeFs.readFileSync(abs, "utf8");
  return stripTypeScriptTypes(src, { mode: "strip" });
}
