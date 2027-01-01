import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import {
  createDesktopInteractiveHost, createVirtualDesktopJsxRuntimeSource,
  createVirtualDesktopReactSource, createVirtualDesktopUiStubs, installDesktopTsxHooks,
} from "./_t077InteractiveTsxHelper.mjs";

const host = createDesktopInteractiveHost();
const key = "__pocketDesktopEffectHost";
const globals = globalThis as Record<string, unknown>;
globals[key] = host;
const originalWindow = globals.window;

// Preserve callback identity for equivalent drafts, just as React does. Only
// replace the two I/O boundaries; neither provider nor clipboard is contacted.
installDesktopTsxHooks({
  namespace: "effect-lifetime",
  stubs: {
    ...createVirtualDesktopUiStubs(),
    xterm: `
      export class Terminal { constructor(options) { globalThis.${key}.mount(options); } }
      export class FitAddon {} export class ImageAddon {} export class Unicode11Addon {} export class WebglAddon {}
    `,
    "react-dom": createVirtualDesktopUiStubs()["react-dom"] + "export const flushSync = fn => fn();",
    "react-base": createVirtualDesktopReactSource(key) + `export * from ${JSON.stringify(import.meta.resolve("react"))};`,
    react: `
      export * from "react-base"; export { default } from "react-base";
      import { useRef, useState as useHostState } from "react-base";
      export function useState(init) {
        const [value, set] = useHostState(init);
        return [value, useRef(set).current];
      }
      export function useMemo(factory, deps) {
        const slot = useRef(null);
        if (!slot.current || !deps || deps.length !== slot.current.deps.length ||
            deps.some((value, i) => !Object.is(value, slot.current.deps[i]))) {
          slot.current = { value: factory(), deps };
        }
        return slot.current.value;
      }
      export function useCallback(fn, deps) { return useMemo(() => fn, deps); }
    `,
    "react/jsx-runtime": createVirtualDesktopJsxRuntimeSource(),
    "provider-api": `export * from ${JSON.stringify(new URL("../src/lib/assistant.ts", import.meta.url).href)};
      export const fetchAssistantProviderModels = patch => globalThis.${key}.scan(patch);`,
    clipboard: `export const copyToClipboard = text => globalThis.${key}.copy(text);`,
  },
  resolveOverride(id: string, context: { parentURL?: string }) {
    if (id.startsWith("@xterm/")) return { url: "virtual-effect-lifetime:xterm", shortCircuit: true };
    if (id === "../lib/assistant" && context.parentURL?.endsWith("/PhoneProviderDetailView.tsx")) {
      return { url: "virtual-effect-lifetime:provider-api", shortCircuit: true };
    }
    if (id === "../lib/bridge" && context.parentURL?.endsWith("/AssistantView.tsx")) {
      return { url: "virtual-effect-lifetime:clipboard", shortCircuit: true };
    }
  },
});
const { PhoneProviderDetailView } = await import("../src/components/PhoneProviderDetailView.tsx");
const { AssistantBubble } = await import("../src/views/AssistantView.tsx");
const { PocketInput, PocketButton } = await import("../src/components/PocketUI.tsx");

type Element = { type: unknown; props: Record<string, any> };
function render(component: unknown, props: object, commit?: (nodes: Element[]) => void) {
  host.beginRender();
  const nodes: Element[] = [];
  function visit(el: any) {
    if (Array.isArray(el)) el.forEach(visit);
    else if (el?.props) { nodes.push(el); visit(el.props.children); }
  }
  visit((component as (input: object) => unknown)(props));
  commit?.(nodes);
  host.flushEffects();
  return nodes;
}

function clock() {
  const pending = new Set<() => void>();
  globals.window = {
    setTimeout: (fn: () => void) => { pending.add(fn); return fn; },
    clearTimeout: (fn: () => void) => pending.delete(fn),
  };
  return {
    pending,
    flush() { for (const fn of [...pending]) { pending.delete(fn); fn(); } },
  };
}
afterEach(() => {
  host.reset();
  if (originalWindow === undefined) delete globals.window; else globals.window = originalWindow;
});

test("provider scans: manual scan supersedes pending automatic scan; editing invalidates in-flight results", async () => {
  const timers = clock();
  const requests: Array<{ url: string; result: ReturnType<typeof Promise.withResolvers<string[]>> }> = [];
  host.scan = (patch: { baseUrl: string }) => {
    const result = Promise.withResolvers<string[]>();
    requests.push({ url: patch.baseUrl, result });
    return result.promise;
  };
  const current = { id: "demo", protocol: "ollama", label: "demo", baseUrl: "https://pocket.example.com", key: { set: false } };
  const page = () => render(PhoneProviderDetailView, { current, cfg: { providers: [current], models: [] } });
  const scan = () => page().find(el => el.type === PocketButton && el.props.children.some?.((child: Element) =>
    child?.props?.children === "获取列表"))!;
  const input = (value: string) => page().find(el => el.type === PocketInput && el.props.mono)!.props.onChange({ target: { value } });
  assert.equal(scan().props.disabled, false);
  scan().props.onClick();
  assert.equal(requests.length, 1, "explicit scan cannot be delayed");
  timers.flush();
  assert.equal(requests.length, 1, "manual scan must consume the pending automatic scan");

  input("");
  page();
  requests[0]!.result.resolve(["stale-model"]);
  await requests[0]!.result.promise;
  assert.equal(page().some(el => el.props.children === "stale-model"), false);
  assert.equal(scan().props.disabled, true);
  input(current.baseUrl);
  page();
  const next = current.baseUrl + "/api";
  input(next);
  page();
  timers.flush();
  assert.deepEqual(requests.map(r => r.url), [current.baseUrl, next]);
  requests[1]!.result.resolve(["current-model"]);
  await requests[1]!.result.promise;
  assert.equal(page().some(el => el.props.children === "current-model"), true);
  assert.equal(timers.pending.size, 0, "re-render must not schedule another scan for an unchanged draft");
});

test("reply copy: wait for success, ignore stale completions and retire feedback on its own timer", async () => {
  const timers = clock();
  const copies: Array<ReturnType<typeof Promise.withResolvers<boolean>>> = [];
  host.copy = (text: string) => {
    assert.equal(text, "reply");
    const request = Promise.withResolvers<boolean>();
    copies.push(request);
    return request.promise;
  };
  const item = { id: "message", role: "assistant", text: "reply", ts: Date.now() };
  const button = () => render(AssistantBubble, { item }).find(el => el.props["aria-label"] === "复制回复")!.props;
  const stale = button().onClick();
  assert.equal(button().title, "复制回复");
  const latest = button().onClick();
  copies[1]!.resolve(true);
  await latest;
  assert.equal(button().title, "已复制回复");
  copies[0]!.resolve(false);
  await stale;
  assert.equal(button().title, "已复制回复");
  timers.flush();
  assert.equal(button().title, "复制回复");
  const failure = button().onClick();
  copies[2]!.resolve(false);
  await failure;
  assert.equal(button().title, "复制回复");
  assert.equal(timers.pending.size, 0);
});

test("terminal: changing appearance does not start a new PTY, changing the agent does", async () => {
  const { TerminalSurface } = await import("../src/components/TerminalSurface.tsx");
  const { clientConfigStore } = await import("../src/lib/config.ts");
  const initial = clientConfigStore.get();
  const agent = { key: "host/demo", deviceId: "host", source: "hc", localId: "demo" };
  const instance = new Error("xterm constructor reached");
  const sizes: number[] = [];
  // Stop at construction, before the component can touch a PTY or real DOM.
  host.mount = (opts: { fontSize: number }) => { sizes.push(opts.fontSize); throw instance; };
  function commit(key = agent.key) {
    try {
      render(TerminalSurface, { agent: { ...agent, key }, active: false, focused: false }, nodes => {
        const el = nodes.find(node => node.props.className === "tp-term-host")!;
        el.props.ref.current = { clientWidth: 1440, clientHeight: 900 };
      });
    } catch (error) {
      if (error !== instance) throw error;
    }
  }
  const firstSize = initial.config.terminal.fontSize;
  try {
    commit();
    assert.deepEqual(sizes, [firstSize]);
    const terminal = { ...initial.config.terminal, fontFamily: "monospace", fontSize: firstSize + 1 };
    clientConfigStore.set({ config: { ...initial.config, terminal } });
    commit();
    assert.deepEqual(sizes, [firstSize], "font changes cannot discard the existing terminal");
    commit("host/other");
    assert.deepEqual(sizes, [firstSize, terminal.fontSize], "next session uses latest committed settings");
  } finally {
    clientConfigStore.set(initial);
  }
});
