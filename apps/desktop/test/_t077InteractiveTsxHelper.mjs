/**
 * Shared Node.js TSX transpilation, virtual module hook registration, and interactive
 * React element-tree renderer for Desktop `t077-*` behavioral UI tests.
 *
 * Preserves JSX `key` on rendered elements so ledger key uniqueness and interactive button
 * callbacks (`onClick` / `onCheckedChange`) can be asserted directly against real compiled
 * `.tsx` components without reading source text inside `.test.ts` files.
 */
import * as nodeFs from "node:fs";
import { createRequire, registerHooks } from "node:module";
import * as nodeUrl from "node:url";

const desktopRequire = createRequire(new URL("../package.json", import.meta.url));
const tsCompiler = desktopRequire("typescript");
const PROTOCOL_ENTRY_URL = new URL("../../../packages/protocol/src/index.ts", import.meta.url).href;

export function transpileDesktopTsx(source, filePath) {
  return tsCompiler.transpileModule(source, {
    fileName: filePath,
    compilerOptions: {
      module: tsCompiler.ModuleKind.ESNext,
      target: tsCompiler.ScriptTarget.ES2022,
      jsx: tsCompiler.JsxEmit.ReactJSX,
    },
  }).outputText;
}

export function createVirtualDesktopReactSource(globalHostKey) {
  return `
    const H = () => globalThis[${JSON.stringify(globalHostKey)}];
    export class Component {
      constructor(props) { this.props = props; }
      render() { return null; }
    }
    export function useState(init) { return H().useState(init); }
    export function useRef(init) { return H().useRef(init); }
    export function useCallback(fn) { return fn; }
    export function useMemo(fn) { return fn(); }
    export function useEffect(fn, deps) { return H().useEffect(fn, deps); }
    export function useLayoutEffect(fn, deps) { return H().useEffect(fn, deps); }
    export function useId() { return H().useId(); }
    export function useSyncExternalStore(_sub, getSnapshot) { return getSnapshot(); }
    export function createContext(defaultValue) {
      const ctx = { _currentValue: defaultValue };
      const Provider = ({ children }) => createElement(Fragment, null, children);
      Provider.$$context = ctx;
      ctx.Provider = Provider;
      return ctx;
    }
    export function useContext(ctx) { return ctx ? ctx._currentValue : undefined; }
    export function memo(c) { return c; }
    export function forwardRef(fn) { return function Forwarded(props) { return fn(props, props?.ref ?? null); }; }
    export function Suspense({ children }) { return children ?? null; }
    export function lazy(loader) { return function LazyStub() { return null; }; }
    export const Fragment = Symbol.for("react.fragment");
    export function createElement(type, props, ...children) {
      const flat = children.length === 0 ? undefined : children.length === 1 ? children[0] : children;
      const key = props && Object.prototype.hasOwnProperty.call(props, "key") ? props.key : undefined;
      return { $$type: "el", type, key, props: { ...(props || {}), ...(flat !== undefined ? { children: flat } : {}) } };
    }
    export default {
      Component, useState, useRef, useCallback, useMemo, useEffect, useLayoutEffect, useId,
      useSyncExternalStore, createContext, useContext, memo, forwardRef, Suspense, lazy,
      Fragment, createElement,
    };
  `;
}

export function createVirtualDesktopUiStubs() {
  return {
    "react-dom": `export function createPortal(node) { return node; } export default { createPortal };`,
    "@radix-ui/react-dialog": `
      import { createElement, Fragment } from "react";
      export function Root({ open, children }) { return open ? createElement(Fragment, null, children) : null; }
      export function Portal({ children }) { return createElement(Fragment, null, children); }
      export function Overlay(props) { return createElement("div", { ...props, "data-radix": "dialog-overlay" }); }
      export function Content(props) { return createElement("div", { ...props, "data-radix": "dialog-content" }); }
      export function Title(props) { return createElement("h2", props); }
      export function Description(props) { return createElement("p", props); }
      export function Close({ children }) { return createElement(Fragment, null, children); }
    `,
    "@radix-ui/react-select": `
      import { createElement, Fragment } from "react";
      export function Root({ children }) { return createElement("div", { "data-radix": "select" }, children); }
      export function Trigger(props) { return createElement("button", { type: "button", ...props }); }
      export function Value({ placeholder }) { return createElement("span", null, placeholder || ""); }
      export function Icon({ children }) { return createElement(Fragment, null, children); }
      export function Portal({ children }) { return createElement(Fragment, null, children); }
      export function Content({ children }) { return createElement("div", null, children); }
      export function Viewport({ children }) { return createElement("div", null, children); }
      export function Group({ children }) { return createElement("div", null, children); }
      export function Label({ children }) { return createElement("span", null, children); }
      export function Separator() { return null; }
      export function Item({ children, value }) { return createElement("div", { "data-value": value }, children); }
      export function ItemText({ children }) { return createElement("span", null, children); }
      export function ItemIndicator({ children }) { return createElement(Fragment, null, children); }
    `,
    "@radix-ui/react-tooltip": `
      import { createElement, Fragment } from "react";
      export function Provider({ children }) { return createElement(Fragment, null, children); }
      export function Root({ children }) { return createElement(Fragment, null, children); }
      export function Trigger({ children }) { return createElement(Fragment, null, children); }
      export function Portal({ children }) { return createElement(Fragment, null, children); }
      export function Content({ children }) { return createElement("span", { "data-radix": "tooltip" }, children); }
    `,
  };
}

export function createVirtualDesktopJsxRuntimeSource() {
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

export function createDesktopInteractiveHost() {
  const slots = new Map();
  let currentPath = "root";
  let stateCursor = 0;
  let refCursor = 0;
  let effectCursor = 0;
  let idSeq = 0;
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
        try { cleanup(); } catch { /* ignore */ }
      }
      slots.clear();
      pendingEffects = [];
      currentPath = "root";
      stateCursor = 0;
      refCursor = 0;
      effectCursor = 0;
      idSeq = 0;
    },
    beginRender() {
      currentPath = "root";
      stateCursor = 0;
      refCursor = 0;
      effectCursor = 0;
      pendingEffects = [];
    },
    useId() {
      return `:t077-${++idSeq}:`;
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
          try { entry.cleanup(); } catch { /* ignore */ }
          entry.cleanup = undefined;
        }
        const ret = fn();
        if (typeof ret === "function") {
          entry.cleanup = ret;
          activeCleanups.push(ret);
        }
      }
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
          const providerCtx = el.type.$$context;
          const prevCtxValue = providerCtx ? providerCtx._currentValue : undefined;
          if (providerCtx) providerCtx._currentValue = el.props?.value;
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
          try {
            let rendered;
            try {
              rendered = el.type(el.props || {});
            } finally {
              currentPath = prevPath;
              stateCursor = prevSC;
              refCursor = prevRC;
              effectCursor = prevEC;
            }
            const expanded = host.expandElement(rendered, nextPath);
            if (el.key !== undefined && el.key !== null) {
              return expanded.map((child) =>
                child && typeof child === "object" && child.key === undefined ? { ...child, key: el.key } : child,
              );
            }
            return expanded;
          } finally {
            if (providerCtx) providerCtx._currentValue = prevCtxValue;
          }
        }
        if (typeof el.type === "symbol") {
          return host.expandElement(el.props?.children, pathPrefix);
        }
        const tag = String(el.type);
        const childPath = `${pathPrefix}/${tag}${keySeg}`;
        const rawChildren = el.props?.children;
        const resolvedChildren = typeof rawChildren === "function" ? rawChildren({ pressed: false }) : rawChildren;
        return [
          {
            tag,
            key: el.key,
            props: el.props || {},
            children: host.expandElement(resolvedChildren, childPath),
          },
        ];
      }
      return [];
    },
    render(Component, props = {}) {
      host.beginRender();
      return host.expandElement({ $$type: "el", type: Component, props }, "root").filter((x) => typeof x !== "string");
    },
  };
  return host;
}

export function installDesktopTsxHooks({ namespace, resolveOverride, stubs = {} }) {
  const prefix = `virtual-${namespace}:`;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "@herdr-pocket/protocol") {
        return { url: PROTOCOL_ENTRY_URL, shortCircuit: true };
      }
      if (Object.hasOwn(stubs, specifier)) {
        return { url: `${prefix}${specifier}`, shortCircuit: true };
      }
      if (resolveOverride) {
        const hit = resolveOverride(specifier, context);
        if (hit) return hit;
      }
      if ((specifier.startsWith("./") || specifier.startsWith("../")) && !/\.[a-z0-9]+$/i.test(specifier) && context.parentURL?.startsWith("file:")) {
        const base = new URL(specifier, context.parentURL);
        for (const ext of [".ts", ".tsx"]) {
          const cand = new URL(base.href + ext);
          if (nodeFs.existsSync(nodeUrl.fileURLToPath(cand))) {
            return { url: cand.href, shortCircuit: true };
          }
        }
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url.startsWith(prefix)) {
        const key = url.slice(prefix.length);
        if (Object.hasOwn(stubs, key)) {
          return { format: "module", shortCircuit: true, source: stubs[key] };
        }
      }
      if (url.endsWith(".css")) {
        return { format: "module", shortCircuit: true, source: "export default '';" };
      }
      if (url.endsWith(".tsx") && url.startsWith("file:") && !url.includes("/node_modules/") && url.includes("/apps/desktop/src/")) {
        const filePath = nodeUrl.fileURLToPath(url);
        const raw = nodeFs.readFileSync(filePath, "utf8");
        return { format: "module", shortCircuit: true, source: transpileDesktopTsx(raw, filePath) };
      }
      return nextLoad(url, context);
    },
  });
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
