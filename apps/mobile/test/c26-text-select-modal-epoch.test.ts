import assert from "node:assert/strict";
import test from "node:test";
import {
  collectText,
  createInteractiveReactHost,
  createVirtualJsxRuntimeSource,
  createVirtualReactHostSource,
  findNodes,
  installMobileTsxHooks,
} from "./_tsxRenderHelper.mjs";

const HOST_KEY = "__HP_C26_TEXT_SELECT_HOST__";
const ENV_KEY = "__HP_C26_TEXT_SELECT_ENV__";

const host = createInteractiveReactHost();
let pendingResolve: ((v: boolean) => void) | null = null;
const env = {
  copied: [] as string[],
  setStringAsync(text: string) {
    env.copied.push(text);
    return new Promise<boolean>((resolve) => {
      pendingResolve = resolve;
    });
  },
};

const g = globalThis as Record<string, unknown>;
g[HOST_KEY] = host;
g[ENV_KEY] = env;

const NS = "hp-c26-text-select";
installMobileTsxHooks({
  namespace: NS,
  resolveOverride(specifier) {
    const v = (k: string) => ({ url: `virtual-${NS}:${k}`, shortCircuit: true as const });
    if (specifier === "expo-clipboard") return v("clipboard");
    if (specifier === "expo-haptics") return v("haptics");
    if (specifier === "../theme/theme") return v("theme");
    if (specifier === "./pocket") return v("pocket");
    if (specifier === "./ui") return v("ui");
    return null;
  },
  stubs: {
    react: createVirtualReactHostSource(HOST_KEY),
    "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    "react-native-reanimated": `export default {}; export const Easing = { bezier: () => (t) => t }; export const FadeIn = { duration: () => ({}) };`,
    "react-native": `
      import { createElement } from "react";
      const mk = (tag) => (props) => createElement(tag, props, props?.children);
      export const View = mk("View");
      export const Modal = (props) => (props?.visible === false ? null : createElement("Modal", props, props?.children));
      export const Pressable = mk("Pressable");
      export const TextInput = mk("TextInput");
      export const StyleSheet = { hairlineWidth: 0.5, create: (s) => s };
      export default { View, Modal, Pressable, TextInput, StyleSheet };
    `,
    "react-native-paper": `
      import { createElement } from "react";
      export const Text = (props) => createElement("Text", props, props?.children);
    `,
    "react-native-safe-area-context": `export const useSafeAreaInsets = () => ({ top: 0, right: 0, bottom: 0, left: 0 });`,
    clipboard: `export const setStringAsync = (t) => globalThis[${JSON.stringify(ENV_KEY)}].setStringAsync(t);`,
    haptics: `export const selectionAsync = async () => {};`,
    theme: `export const usePalette = () => ({ scrim: "#000", surface: "#fff", surface2: "#f5f5f5", divider: "#ddd", ink: "#111", muted: "#666", accentText: "#111" });`,
    pocket: `import { createElement } from "react"; export const PocketButton = (props) => createElement("PocketButton", props, props?.children);`,
    ui: `import { createElement } from "react"; export const IconTile = (props) => createElement("IconTile", props);`,
  },
});

const { MobileTextSelectModal } = await import("../src/components/MobileTextSelectModal.tsx");

test("c26 MobileTextSelectModal fences late async clipboard resolve when selection changes mid-flight", async () => {
  host.reset();
  const props = { visible: true, text: "第一段内容与第二段内容", onClose: () => {} };
  let tree = host.render(MobileTextSelectModal, props);
  host.flushEffects();

  const copyBtn = findNodes(tree, (n) => n.tag === "PocketButton" && collectText([n]).includes("复制全部"))[0]!;
  assert.ok(copyBtn, "copy button must render");

  const copyPromise = (copyBtn.props.onPress as () => Promise<void>)();
  assert.equal(env.copied.length, 1);
  assert.ok(pendingResolve, "clipboard write must be in flight");

  // User changes selection before async clipboard promise resolves -> bumps selectionEpochRef.
  const input = findNodes(tree, (n) => n.tag === "TextInput")[0]!;
  (input.props.onSelectionChange as (e: { nativeEvent: { selection: { start: number; end: number } } }) => void)({
    nativeEvent: { selection: { start: 0, end: 4 } },
  });

  // Late resolve of the stale copy attempt must be ignored (never shows "已复制全部").
  pendingResolve!(true);
  await copyPromise;

  tree = host.render(MobileTextSelectModal, props);
  const labels = findNodes(tree, (n) => n.tag === "PocketButton").map((n) => collectText([n]));
  assert.equal(labels.some((l) => l.includes("已复制")), false, "stale clipboard resolve must not flip button to copied");
  assert.equal(labels.some((l) => l.includes("复制选中")), true, "new selection label must stay intact");
});
