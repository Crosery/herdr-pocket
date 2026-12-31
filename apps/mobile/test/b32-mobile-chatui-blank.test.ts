/**
 * Permanent P0 Regression Suite — Mobile ChatUI Blank Screen Fix (`#355`):
 *
 * Root cause reproduced & locked down:
 * 1. `chat.tsx` (`SessionChatView`) wrapped `<FlashList>` (`{ flex: 1, overflow: "hidden" }`) inside
 *    `<PocketMobileComposerShell style={{ flex: 1 }}>`, whose inner `<View style={{ flexDirection: "row", alignItems: "flex-end" }}>`
 *    lacked `flex: 1` and applied `flex: 1` on the horizontal row axis instead of height, collapsing
 *    `<FlashList>` to `height: 0` (100% blank white screen even after `session.events` succeeded).
 * 2. Slow cold loads (> 120ms) and settled empty main sessions (`rows.length === 0`) previously showed
 *    either a tiny 12px text line or completely nothing; `<MobileChatPlaceholderState />` renders a
 *    non-blocking centered skeleton / empty-ready state while keeping `<FlashList>` mounted underneath.
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import {
  collectText,
  createInteractiveReactHost,
  createVirtualJsxRuntimeSource,
  createVirtualReactHostSource,
  findNodes,
  flattenStyle,
  installMobileTsxHooks,
  type RenderedNode,
} from "./_tsxRenderHelper.mjs";

const EMOJI_RE = /\p{Extended_Pictographic}/u;
const HOST_KEY = "__HP_B32_MOBILE_CHATUI_BLANK_HOST__";
const DARK_MODE_KEY = "__HP_B32_MOBILE_CHATUI_BLANK_DARK__";

const renderHost = createInteractiveReactHost();
(globalThis as Record<string, unknown>)[HOST_KEY] = renderHost;
(globalThis as Record<string, unknown>)[DARK_MODE_KEY] = false;

installMobileTsxHooks({
  namespace: "hp-b32-mobile-chatui-blank",
  resolveOverride(specifier) {
    if (specifier === "../theme/theme") {
      return { url: "virtual-hp-b32-mobile-chatui-blank:theme-hook", shortCircuit: true };
    }
    if (specifier === "./pocket") {
      return { url: "virtual-hp-b32-mobile-chatui-blank:pocket-ui", shortCircuit: true };
    }
    if (specifier === "../theme/pocketMotion") {
      return { url: "virtual-hp-b32-mobile-chatui-blank:motion", shortCircuit: true };
    }
    return null;
  },
  stubs: {
    react: createVirtualReactHostSource(HOST_KEY),
    "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    "react-native": `
      import { createElement } from "react";
      export function View(props) { return createElement("View", props, props?.children); }
      export function Pressable(props) {
        const st = typeof props?.style === "function" ? props.style({ pressed: false }) : props?.style;
        return createElement("Pressable", { ...props, style: st }, props?.children);
      }
      export const StyleSheet = { hairlineWidth: 0.5, create: (s) => s };
      export const Keyboard = { dismiss: () => {} };
      export const PanResponder = { create: () => ({ panHandlers: {} }) };
    `,
    "react-native-paper": `
      import { createElement } from "react";
      export function Text(props) { return createElement("Text", props, props?.children); }
    `,
    "@expo/vector-icons": `
      import { createElement } from "react";
      export function MaterialCommunityIcons(props) { return createElement("MaterialCommunityIcons", props); }
    `,
    "react-native-reanimated": `
      export const Easing = { bezier: () => (t) => t, linear: (t) => t, ease: (t) => t, inOut: (x) => x };
      export default {};
    `,
    "theme-hook": `
      import { makePalette } from ${JSON.stringify(new URL("../src/theme/tokens.ts", import.meta.url).href)};
      export function usePalette() {
        return makePalette(Boolean(globalThis[${JSON.stringify(DARK_MODE_KEY)}]));
      }
    `,
    "pocket-ui": `
      import { createElement } from "react";
      export function PocketButton(props) { return createElement("PocketButton", props, props?.children); }
      export function PocketSpinner(props) { return createElement("PocketSpinner", props); }
    `,
    motion: `
      export function triggerCommitHaptic() {}
    `,
  },
});

const { resolveComposerShellLayout } = await import("../src/lib/mobileComposerShellLogic.ts");
const { PocketMobileComposerShell } = (await import("../src/components/PocketMobileComposerShell.tsx")) as unknown as {
  PocketMobileComposerShell: (props: Record<string, unknown>) => unknown;
};
const { MobileChatPlaceholderState, resolveMobileChatPlaceholderMode } = (await import(
  "../src/components/MobileChatPlaceholderState.tsx"
)) as unknown as {
  MobileChatPlaceholderState: (props: Record<string, unknown>) => unknown;
  resolveMobileChatPlaceholderMode: (input: Record<string, unknown>) => "none" | "loading" | "empty";
};

describe("P0 Mobile ChatUI Blank Screen Regression Guard", () => {
  test("1. resolveComposerShellLayout prevents height collapse for fill / flex:1 surfaces while preserving bottom composer bars", () => {
    // Explicit fill prop (as in chat.tsx SessionChatView)
    const explicitFill = resolveComposerShellLayout({ fill: true, hasAuxiliary: false });
    assert.equal(explicitFill.fillViewport, true);
    assert.deepEqual(explicitFill.outerBaseStyle, { flex: 1, minHeight: 0 });
    assert.equal(explicitFill.rowStyle, null, "fill viewport without auxiliary must NOT wrap FlashList in a horizontal row");
    assert.deepEqual(explicitFill.contentStyle, { flex: 1, minWidth: 0, minHeight: 0 });

    // Implicit flex:1 / flexGrow:1 / nested array / height:100% auto-detected structurally
    for (const style of [{ flex: 1 }, [{ padding: 0 }, { flex: 1 }], { flexGrow: 1 }, { height: "100%" }]) {
      const autoFill = resolveComposerShellLayout({ style, hasAuxiliary: false });
      assert.equal(autoFill.fillViewport, true);
      assert.equal(autoFill.rowStyle, null);
      assert.equal(autoFill.contentStyle.flex, 1);
      assert.equal(autoFill.contentStyle.minHeight, 0);
    }

    // Fill surface WITH auxiliary leading must stretch vertically instead of alignItems: flex-end
    const fillWithAux = resolveComposerShellLayout({ fill: true, hasAuxiliary: true });
    assert.equal(fillWithAux.fillViewport, true);
    assert.deepEqual(fillWithAux.rowStyle, {
      flex: 1,
      minHeight: 0,
      flexDirection: "row",
      alignItems: "stretch",
    });

    // Bottom composer bars (MobileV3ComposerBar / ExperimentalActiveRoomView) keep intrinsic height
    const composerBar = resolveComposerShellLayout({ style: undefined, fill: false, hasAuxiliary: true });
    assert.equal(composerBar.fillViewport, false);
    assert.deepEqual(composerBar.outerBaseStyle, { flexShrink: 0 });
    assert.deepEqual(composerBar.rowStyle, { flexDirection: "row", alignItems: "flex-end" });
    assert.deepEqual(composerBar.contentStyle, { flex: 1, minWidth: 0 });
  });

  test("2. Compiled <PocketMobileComposerShell /> propagates flex:1 minHeight:0 to FlashList children without collapsing row wrapper", () => {
    const reactMod = {
      createElement: (type: unknown, props: Record<string, unknown>, ...children: unknown[]) => ({
        $$type: "el",
        type,
        props: { ...props, ...(children.length === 1 ? { children: children[0] } : children.length > 1 ? { children } : {}) },
      }),
    };
    const fakeFlashList = reactMod.createElement("FlashList", {
      testID: "chat-flash-list",
      style: { flex: 1, overflow: "hidden" },
    });

    // Case A: ChatUI usage (`fill` + `style={{ flex: 1, minHeight: 0 }}`)
    renderHost.reset();
    const fillTree = renderHost.render(PocketMobileComposerShell, {
      fill: true,
      keyboardOpen: false,
      keyboardHeight: 0,
      swipeToDismiss: true,
      style: { flex: 1, minHeight: 0 },
      children: fakeFlashList,
    }) as RenderedNode[];

    const outer = findNodes(fillTree, (n) => n.props?.testID === "pocket-mobile-composer-shell")[0];
    const row = findNodes(fillTree, (n) => n.props?.testID === "pocket-mobile-composer-shell-row")[0];
    const content = findNodes(fillTree, (n) => n.props?.testID === "pocket-mobile-composer-shell-content")[0];
    const listNode = findNodes(fillTree, (n) => n.props?.testID === "chat-flash-list")[0];

    assert.ok(outer && content && listNode, "outer, content, and FlashList child must all mount");
    assert.equal(row, undefined, "no collapsing flexDirection:row wrapper may sit above FlashList");
    const outerStyle = flattenStyle(outer.props?.style);
    const contentStyle = flattenStyle(content.props?.style);
    assert.equal(outerStyle.flex, 1);
    assert.equal(outerStyle.minHeight, 0);
    assert.equal(contentStyle.flex, 1);
    assert.equal(contentStyle.minHeight, 0);
    assert.notEqual(contentStyle.flexDirection, "row");

    // Case B: Auto-detected `style={{ flex: 1 }}` without explicit `fill` prop STILL propagates height
    renderHost.reset();
    const autoFillTree = renderHost.render(PocketMobileComposerShell, {
      keyboardOpen: false,
      keyboardHeight: 0,
      swipeToDismiss: true,
      style: { flex: 1 },
      children: fakeFlashList,
    }) as RenderedNode[];
    assert.equal(findNodes(autoFillTree, (n) => n.props?.testID === "pocket-mobile-composer-shell-row").length, 0);
    const autoContent = findNodes(autoFillTree, (n) => n.props?.testID === "pocket-mobile-composer-shell-content")[0];
    assert.equal(flattenStyle(autoContent?.props?.style).flex, 1);
    assert.equal(flattenStyle(autoContent?.props?.style).minHeight, 0);

    // Case C: Bottom composer bar usage keeps horizontal flex-end row & flexShrink:0
    renderHost.reset();
    const barTree = renderHost.render(PocketMobileComposerShell, {
      keyboardOpen: false,
      keyboardHeight: 0,
      swipeToDismiss: true,
      children: reactMod.createElement("View", { testID: "composer-input-card" }),
    }) as RenderedNode[];
    const barOuter = findNodes(barTree, (n) => n.props?.testID === "pocket-mobile-composer-shell")[0];
    const barRow = findNodes(barTree, (n) => n.props?.testID === "pocket-mobile-composer-shell-row")[0];
    assert.equal(flattenStyle(barOuter?.props?.style).flexShrink, 0);
    assert.equal(flattenStyle(barRow?.props?.style).flexDirection, "row");
    assert.equal(flattenStyle(barRow?.props?.style).alignItems, "flex-end");
  });

  test("3. Compiled <MobileChatPlaceholderState /> prevents blank slow-loading & empty main ChatUI across Light & Dark", () => {
    const base = {
      isSub: false,
      hasRenderedRows: false,
      showEndedRecovery: false,
      sessionCleared: false,
      isInitialLoading: false,
      showInitialLoadingPill: false,
      hasSettledData: false,
      canFetchSession: true,
      emptyNoticeKind: "none" as const,
    };

    // Pure mode classification invariants
    assert.equal(resolveMobileChatPlaceholderMode({ ...base, hasRenderedRows: true, isInitialLoading: true, showInitialLoadingPill: true }), "none");
    assert.equal(resolveMobileChatPlaceholderMode({ ...base, isSub: true, hasSettledData: true }), "none");
    assert.equal(resolveMobileChatPlaceholderMode({ ...base, showEndedRecovery: true, hasSettledData: true }), "none");
    assert.equal(resolveMobileChatPlaceholderMode({ ...base, sessionCleared: true, hasSettledData: true }), "none");
    assert.equal(resolveMobileChatPlaceholderMode({ ...base, emptyNoticeKind: "events_error", hasSettledData: true }), "none");
    assert.equal(resolveMobileChatPlaceholderMode({ ...base, emptyNoticeKind: "uniflo_cooldown", hasSettledData: true }), "none");
    assert.equal(resolveMobileChatPlaceholderMode({ ...base, isInitialLoading: true, showInitialLoadingPill: false }), "none");
    assert.equal(resolveMobileChatPlaceholderMode({ ...base, isInitialLoading: true, showInitialLoadingPill: true }), "loading");
    assert.equal(resolveMobileChatPlaceholderMode({ ...base, hasSettledData: true }), "empty");

    const bgByTheme: Record<string, unknown> = {};
    for (const [label, isDark] of [["light", false], ["dark", true]] as const) {
      (globalThis as Record<string, unknown>)[DARK_MODE_KEY] = isDark;

      // Loading skeleton state during slow network RTT
      renderHost.reset();
      const loadingTree = renderHost.render(MobileChatPlaceholderState, {
        ...base,
        isInitialLoading: true,
        showInitialLoadingPill: true,
      }) as RenderedNode[];
      const loadingRoot = findNodes(loadingTree, (n) => n.props?.testID === "mobile-chat-loading-placeholder")[0];
      assert.ok(loadingRoot, `${label}: loading placeholder must render`);
      assert.equal(loadingRoot.props?.pointerEvents, "none");
      const loadingText = collectText(loadingTree);
      assert.match(loadingText, /正在同步对话…/);
      assert.equal(EMOJI_RE.test(loadingText), false);

      // Settled empty state with clickable 查看终端 button
      let switchedToTerm = 0;
      renderHost.reset();
      const emptyTree = renderHost.render(MobileChatPlaceholderState, {
        ...base,
        hasSettledData: true,
        onSwitchToTerminal: () => {
          switchedToTerm += 1;
        },
      }) as RenderedNode[];
      const emptyRoot = findNodes(emptyTree, (n) => n.props?.testID === "mobile-chat-empty-placeholder")[0];
      assert.ok(emptyRoot, `${label}: empty placeholder must render`);
      const emptyText = collectText(emptyTree);
      assert.match(emptyText, /对话已就绪/);
      assert.equal(EMOJI_RE.test(emptyText), false);
      const cardNode = findNodes(emptyTree, (n) => Boolean(flattenStyle(n.props?.style).backgroundColor && flattenStyle(n.props?.style).borderRadius === 20))[0];
      bgByTheme[label] = flattenStyle(cardNode?.props?.style).backgroundColor;
      const termBtn = findNodes(emptyTree, (n) => n.tag === "PocketButton")[0];
      assert.ok(termBtn, `${label}: 查看终端 button must render`);
      (termBtn.props?.onPress as () => void)();
      assert.equal(switchedToTerm, 1);

      // When rows exist, renders null cleanly
      renderHost.reset();
      const noneTree = renderHost.render(MobileChatPlaceholderState, {
        ...base,
        hasRenderedRows: true,
        hasSettledData: true,
      }) as RenderedNode[];
      assert.equal(noneTree.length, 0, `${label}: must not render placeholder when rows are present`);
    }
    assert.notEqual(bgByTheme.light, bgByTheme.dark, "Light & Dark themes must bind distinct surface colors");
  });
});
