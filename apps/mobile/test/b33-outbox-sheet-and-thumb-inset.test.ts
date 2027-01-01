/**
 * Real-component rendering regression test for b33 Mobile UX:
 * - `SendMark` (`apps/mobile/src/components/outbox.tsx`) replaces native `Alert.alert`
 *   with `PocketActionSheet` (pink no-emoji, reversible Cancel + Resend).
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import {
  collectText,
  createInteractiveReactHost,
  createVirtualJsxRuntimeSource,
  createVirtualReactHostSource,
  createVirtualZustandMiddlewareSource,
  createVirtualZustandSource,
  findNodes,
  installMobileTsxHooks,
} from "./_tsxRenderHelper.mjs";

const HOST_KEY = "__b33OutboxHost__";
const RESEND_CALLS_KEY = "__b33OutboxResendCalls__";
const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;

const host = createInteractiveReactHost();
(globalThis as Record<string, unknown>)[HOST_KEY] = host;
(globalThis as Record<string, unknown>)[RESEND_CALLS_KEY] = [] as Array<{
  agentKey: string;
  id: string;
  confirm?: boolean;
}>;

installMobileTsxHooks({
  namespace: "b33-outbox-sheet",
  stubs: {
    react: createVirtualReactHostSource(HOST_KEY),
    "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    zustand: createVirtualZustandSource(),
    "zustand/middleware": createVirtualZustandMiddlewareSource(),
    "react-native": `
      import { createElement } from "react";
      export const Platform = { OS: "ios", select: (o) => o.ios ?? o.default };
      export const Alert = { alert() { throw new Error("native Alert.alert must NOT be called"); } };
      export function View(props) { return createElement("View", props, props?.children); }
      export function Pressable(props) {
        const style = typeof props.style === "function" ? props.style({ pressed: false }) : props.style;
        return createElement("Pressable", { ...props, style }, props?.children);
      }
    `,
    "react-native-paper": `
      import { createElement } from "react";
      export function Text(props) { return createElement("Text", props, props?.children); }
    `,
    "expo-haptics": `export async function selectionAsync() {}`,
    "react-native-reanimated": `
      import { createElement } from "react";
      export const FadeIn = { duration: () => ({}) };
      export const Easing = { bezier: () => (t) => t };
      export default { View: (props) => createElement("AnimatedView", props, props?.children) };
    `,
    "@expo/vector-icons": `
      import { createElement } from "react";
      export function MaterialCommunityIcons(props) { return createElement("MaterialCommunityIcons", props); }
    `,
    "../lib/outbox": `
      export function forget() {}
      export async function resend(agentKey, id, confirm) {
        globalThis.${RESEND_CALLS_KEY}.push({ agentKey, id, confirm });
        return { ok: true };
      }
    `,
    "../theme/theme": `
      import { makePalette } from "${new URL("../src/theme/tokens.ts", import.meta.url).href}";
      export function usePalette() { return makePalette(globalThis.${HOST_KEY}.isDark()); }
    `,
    "./pocket": `
      import { createElement } from "react";
      export function PocketActionSheet(props) {
        if (!props.visible) return null;
        return createElement("PocketActionSheet", props,
          (props.actions || []).map((a) =>
            createElement("Pressable", { key: a.key, accessibilityLabel: a.label, onPress: a.onPress },
              createElement("Text", null, a.label),
            ),
          ),
        );
      }
    `,
    "./ui": `
      import { createElement } from "react";
      export function TypingDots(props) { return createElement("TypingDots", props); }
    `,
  },
});

const { SendMark } = await import("../src/components/outbox.tsx");

describe("b33 Mobile outbox PocketActionSheet", () => {
  test("uncertain SendMark opens PocketActionSheet (no native Alert.alert, zero emoji), Cancel dismisses, Resend invokes resend(..., true)", () => {
    const calls = (globalThis as Record<string, unknown>)[RESEND_CALLS_KEY] as Array<{
      agentKey: string;
      id: string;
      confirm?: boolean;
    }>;
    calls.length = 0;

    const send = {
      id: "msg-uncertain-1",
      text: "demo",
      ts: 1000,
      state: "uncertain" as const,
    };

    host.setDark(false);
    host.reset();
    let tree = host.render(SendMark, { send, agentKey: "host-a/hc:1", time: "12:00" });
    assert.equal(findNodes(tree, (n) => n.tag === "PocketActionSheet").length, 0, "sheet starts closed");

    const resendTrigger = findNodes(tree, (n) => n.tag === "Pressable" && n.props.accessibilityLabel === "重新发送这条消息")[0];
    assert.ok(resendTrigger, "resend pill must render");
    (resendTrigger.props.onPress as () => void)();

    tree = host.render(SendMark, { send, agentKey: "host-a/hc:1", time: "12:00" });
    const sheets = findNodes(tree, (n) => n.tag === "PocketActionSheet");
    assert.equal(sheets.length, 1, "clicking resend on uncertain message opens PocketActionSheet");
    const sheetText = `${String(sheets[0]!.props.title ?? "")} ${String(sheets[0]!.props.sub ?? "")} ${collectText(sheets[0]!.children)}`;
    assert.equal(EMOJI_RE.test(sheetText), false, "confirm sheet must contain zero emoji");

    // Cancel dismisses without calling resend
    const cancelBtn = findNodes(sheets[0]!.children, (n) => n.tag === "Pressable" && n.props.accessibilityLabel === "取消")[0];
    assert.ok(cancelBtn, "cancel action must exist");
    (cancelBtn.props.onPress as () => void)();
    tree = host.render(SendMark, { send, agentKey: "host-a/hc:1", time: "12:00" });
    assert.equal(findNodes(tree, (n) => n.tag === "PocketActionSheet").length, 0, "cancel closes sheet");
    assert.equal(calls.length, 0, "cancel must not resend");

    // Re-open in dark mode and confirm resend -> calls resend(agentKey, id, true)
    host.setDark(true);
    const resendTrigger2 = findNodes(tree, (n) => n.tag === "Pressable" && n.props.accessibilityLabel === "重新发送这条消息")[0];
    (resendTrigger2!.props.onPress as () => void)();
    tree = host.render(SendMark, { send, agentKey: "host-a/hc:1", time: "12:00" });
    const sheet2 = findNodes(tree, (n) => n.tag === "PocketActionSheet")[0]!;
    const confirmBtn = findNodes(sheet2.children, (n) => n.tag === "Pressable" && n.props.accessibilityLabel === "重发")[0];
    assert.ok(confirmBtn, "confirm resend action must exist");
    (confirmBtn.props.onPress as () => void)();
    assert.deepEqual(calls, [{ agentKey: "host-a/hc:1", id: "msg-uncertain-1", confirm: true }]);
  });
});
