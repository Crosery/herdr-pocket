import assert from "node:assert/strict";
import test from "node:test";
import type { Agent, ConvEvent } from "@herdr-pocket/protocol";
import {
  createInteractiveReactHost, createVirtualJsxRuntimeSource, createVirtualReactHostSource,
  installMobileTsxHooks,
} from "./_tsxRenderHelper.mjs";
import { createIssue144ChatStubs } from "./_issue144ChatFixtures.ts";

const host = createInteractiveReactHost();
const state = {
  query: {} as Record<string, unknown>,
  keyboard: { keyboardOpen: false, keyboardHeight: 0 },
  keyboardReads: 0,
  hooks: [] as string[],
};
Object.assign(globalThis, { __issue144Chat: state, __issue144Host: host });

// The existing virtual host keeps state/ref slots across renders. Record memo and
// external-store hooks as well: neither consumes a state slot in that host.
const hooks = [
  "useState", "useRef", "useEffect", "useLayoutEffect", "useCallback",
  "useContext", "useMemo", "useSyncExternalStore",
];
installMobileTsxHooks({
  namespace: "issue144-session-chat",
  stubs: {
    ...createIssue144ChatStubs(),
    "fixture-react": createVirtualReactHostSource("__issue144Host"),
    "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    react: `
      import * as runtime from "fixture-react";
      export * from "fixture-react";
      export { default } from "fixture-react";
      ${hooks.map(name => `export function ${name}(...args) {
        globalThis.__issue144Chat.hooks.push("${name}");
        return runtime.${name}(...args);
      }`).join("\n")}
    `,
  },
});

const { ChatView } = await import("../src/components/chat.tsx");
const { PocketMobileComposerShell } = await import("../src/components/PocketMobileComposerShell.tsx");
const { MobileChatEmptyNotice } = await import("../src/components/MobileChatEmptyNotice.tsx");

type Element = { type: unknown; props: Record<string, unknown> };

function findElement(node: unknown, type: unknown): Element | undefined {
  if (Array.isArray(node)) {
    for (const child of node) {
      const result = findElement(child, type);
      if (result) return result;
    }
  } else if (node && typeof node === "object" && "props" in node) {
    const element = node as Element;
    return element.type === type ? element : findElement(element.props.children, type);
  }
}

test("#144: one mounted sub-session keeps hook order from loading through errors, empty and hydrated rows", (t) => {
  t.after(() => host.reset());
  const now = Date.now();
  const agent: Agent = {
    key: "host/worker", deviceId: "host", source: "hc", localId: "worker",
    harness: "claude", name: "Worker", status: "idle", isShell: false, sessionKey: "parent", updatedAt: now,
  };
  const sub = "child";
  const message: ConvEvent = { kind: "user_message", session: sub, id: "u", text: "你好", ts: now };
  const view = ChatView({ agent, sub, bottomInset: 0, active: true }) as unknown as Element;
  const renderSession = view.type as (props: Element["props"]) => Element;
  let baseline: string[] | undefined;
  function render(query: Record<string, unknown>) {
    state.query = query;
    state.keyboardReads = 0;
    state.hooks = [];
    host.beginRender();
    const result = renderSession(view.props);
    host.flushEffects();
    baseline ??= state.hooks;
    assert.deepEqual(state.hooks, baseline, "a sub-session transition changed React hook order");
    assert.equal(state.keyboardReads, 1, "the list and composer must share one keyboard snapshot");
    return result;
  }

  assert.ok(findElement(render({ isLoading: true, isFetching: true }), "PocketSpinner"));
  for (const [reason, kind] of [["timeout", "events_error"], ["events cooldown", "uniflo_cooldown"]]) {
    const notice = render({ isError: true, error: new Error(reason) });
    assert.equal(notice.type, MobileChatEmptyNotice);
    assert.equal((notice.props.descriptor as { kind: string }).kind, kind);
  }
  assert.equal(render({ data: { events: [], more: false } }).type, "EmptyState");
  const loaded = { data: { events: [message], more: false } };
  render(loaded); // The session effect reconciles the page into live rows.
  const full = render(loaded);
  const shell = findElement(full, PocketMobileComposerShell);
  assert.ok(shell);
  assert.equal(shell.props.keyboardOpen, state.keyboard.keyboardOpen);
  assert.equal(shell.props.keyboardHeight, state.keyboard.keyboardHeight);
  const list = findElement(full, "FlashList");
  assert.ok(list && Array.isArray(list.props.data) && list.props.data.some(row => row.id === message.id));
});
