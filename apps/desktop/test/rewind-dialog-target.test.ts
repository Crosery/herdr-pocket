import assert from "node:assert/strict";
import test from "node:test";
import { extractRewindTurns } from "@herdr-pocket/protocol";
import {
  collectText, createDesktopInteractiveHost, createVirtualDesktopJsxRuntimeSource,
  createVirtualDesktopReactSource, createVirtualDesktopUiStubs, findNodes, installDesktopTsxHooks,
} from "./_t077InteractiveTsxHelper.mjs";

const host = createDesktopInteractiveHost();
const requests: Record<string, unknown>[] = [];
let settle: (result: unknown) => void;
Object.assign(globalThis, {
  __rewindReact: host,
  __rewindLocal: (params: Record<string, unknown>) => {
    requests.push(params);
    return new Promise((resolve) => { settle = resolve; });
  },
  requestAnimationFrame: (cb: () => void) => setTimeout(cb, 0),
  cancelAnimationFrame: clearTimeout,
});
installDesktopTsxHooks({
  namespace: "rewind-dialog-target",
  resolveOverride: (specifier: string) => specifier === "../lib/relay"
    ? { url: "virtual-rewind-dialog-target:wire", shortCircuit: true } : null,
  stubs: {
    react: createVirtualDesktopReactSource("__rewindReact"),
    "react/jsx-runtime": createVirtualDesktopJsxRuntimeSource(),
    ...createVirtualDesktopUiStubs(),
    wire: "export const rpcCall=(_device, _method, body)=>globalThis.__rewindLocal(body);",
  },
});
const React = (await import("react")).default;
const { ToastProvider } = await import("../src/components/PocketUI.tsx");
const { RewindModal } = await import("../src/components/RewindModal.tsx");

test("compiled rewind freezes search, recap and list; retry needs explicit reselection and stale receipt cannot reset the replacement", async () => {
  const agent = { key: "local/1", deviceId: "local", harness: "codex", sessionKey: "A", programPid: 4 };
  const turns = extractRewindTurns(Array.from({ length: 7 }, (_, i) => ({
    kind: "user_message", id: "m" + i, ts: i, session: "A", text: "message-" + i,
  })));
  let current = turns;
  let active = agent;
  const completions: unknown[] = [];
  function Dialog() {
    return React.createElement(ToastProvider, null, React.createElement(RewindModal, {
      agent: active, turns: current, open: true, isTurnBusy: false, initialEventId: "m2",
      onOpenChange: () => {}, onRewindComplete: (v: unknown) => completions.push(v),
    }));
  }
  const render = () => {
    const tree = host.render(Dialog);
    host.flushEffects();
    const all = findNodes(tree, () => true);
    return {
      options: all.filter((node) => node.props.role === "option"),
      reset: all.find((node) => node.tag === "button" && collectText([node]).includes("重置对话")),
      draft: all.find((node) => node.tag === "button" && collectText([node]).includes("仅带回文字")),
      input: all.find((node) => node.tag === "input"),
      recap: all.find((node) => node.props.role === "checkbox"),
    };
  };
  try {
    render();
    const old = render();
    assert.equal(old.options.length, 7);
    old.reset!.props.onClick();
    old.reset!.props.onClick();
    assert.equal(requests.length, 1);
    assert.equal(requests[0]?.targetEventId, "m2");
    current = turns.slice(3);
    const pending = render();
    assert.equal(pending.options.length, 7);
    assert.equal(pending.input?.props.disabled, true);
    assert.equal(pending.recap?.props.disabled, true);
    for (const item of pending.options) assert.equal(item.props.disabled, true);
    old.options[0]!.props.onClick();
    assert.equal(render().options.find((item) => item.props["aria-selected"])?.props.children?.[1]?.props.children, "message-2");
    active = { ...agent, sessionKey: "B" };
    render();
    settle({ command: "/new", restoredText: "not for B" });
    await new Promise(setImmediate);
    assert.deepEqual(completions, []);
    const replaced = render();
    assert.ok(!replaced.reset || replaced.reset.props.disabled);
    assert.ok(replaced.draft?.props.disabled);
    old.reset!.props.onClick();
    assert.equal(requests.length, 1);
  } finally {
    host.reset();
  }
});
