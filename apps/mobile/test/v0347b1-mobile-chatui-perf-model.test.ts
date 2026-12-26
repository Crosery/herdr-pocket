/**
 * Permanent P0/P1 regression suite for Mobile ChatUI stability, 676ms JS freeze
 * elimination, and single-trip Mobile Model + Effort Picker (`v0.3.47-beta.1`).
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type { Agent, AgentModelsResult, ConvEvent, PeerRow, ProjectBotRecord, ProjectItemRecord } from "@herdr-pocket/protocol";
import {
  MOBILE_ROOT,
  collectText,
  createInteractiveReactHost,
  createVirtualJsxRuntimeSource,
  createVirtualZustandMiddlewareSource,
  createVirtualZustandSource,
  findNodes,
  flattenStyle,
  installMobileTsxHooks,
  nodePath,
} from "./_tsxRenderHelper.mjs";

const HOST_KEY = "__HP_V0347B1_MOBILE_HOST__";
const STORAGE_KEY = "__HP_V0347B1_STORAGE__";
const SET_ITEM_LOG_KEY = "__HP_V0347B1_SET_ITEM_LOG__";
const SECURE_KEY = "__HP_V0347B1_SECURE__";
const RPC_LOG_KEY = "__HP_V0347B1_RPC_LOG__";
const ATTACH_PROG_KEY = "__HP_V0347B1_ATTACH_PROG__";
const CLIPBOARD_LOG_KEY = "__HP_V0347B1_CLIPBOARD_LOG__";
const KB_LISTENERS_KEY = "__HP_V0347B1_KB_LISTENERS__";
const KB_STATE_KEY = "__HP_V0347B1_KB_STATE__";
const SUB_HANDLERS_KEY = "__HP_V0347B1_SUB_HANDLERS__";
const QUERY_STATE_KEY = "__HP_V0347B1_QUERY_STATE__";
const SCROLL_LOG_KEY = "__HP_V0347B1_SCROLL_LOG__";

const host = createInteractiveReactHost();
const storageMap = new Map<string, string>();
const setItemLog: Array<{ key: string; ts: number }> = [];
const secureMap = new Map<string, string>();
const rpcLog: Array<{ to: string; method: string; params: unknown; timeoutMs?: number }> = [];
const clipboardLog: string[] = [];
const kbListeners = new Map<string, Set<() => void>>();
const kbState = { keyboardOpen: false, keyboardHeight: 0, showSeq: 0 };
const subHandlers: Array<{
  to: string;
  topic: string;
  params: unknown;
  onEvent: (ev: Record<string, unknown>) => void;
  onState?: (st: Record<string, unknown>) => void;
}> = [];
const queryState: {
  data: { events: ConvEvent[]; more?: boolean; nextBefore?: string; sessionKey?: string } | undefined;
  isLoading: boolean;
  isFetching: boolean;
  isError: boolean;
  error: unknown;
  cache: Map<string, unknown>;
} = {
  data: undefined,
  isLoading: false,
  isFetching: false,
  isError: false,
  error: null,
  cache: new Map<string, unknown>(),
};
const scrollLog: Array<{ offset: number; animated?: boolean }> = [];

const g = globalThis as Record<string, unknown>;
g[HOST_KEY] = host;
g[STORAGE_KEY] = storageMap;
g[SET_ITEM_LOG_KEY] = setItemLog;
g[SECURE_KEY] = secureMap;
g[RPC_LOG_KEY] = rpcLog;
g[ATTACH_PROG_KEY] = null;
g[CLIPBOARD_LOG_KEY] = clipboardLog;
g[KB_LISTENERS_KEY] = kbListeners;
g[KB_STATE_KEY] = kbState;
g[SUB_HANDLERS_KEY] = subHandlers;
g[QUERY_STATE_KEY] = queryState;
g[SCROLL_LOG_KEY] = scrollLog;

function createScopedReactHostSource(globalHostKey: string): string {
  return `
    const H = () => globalThis[${JSON.stringify(globalHostKey)}];
    export function useState(init) { return H().useState(init); }
    export function useRef(init) { return H().useRef(init); }
    export function useCallback(fn) { return fn; }
    export function useMemo(fn) { return fn(); }
    export function useEffect(fn, deps) { return H().useEffect(fn, deps); }
    export function useLayoutEffect(fn, deps) { return H().useEffect(fn, deps); }
    export function useSyncExternalStore(_subscribe, getSnapshot) { return getSnapshot(); }
    export function createContext(defaultValue) {
      const ctx = { _currentValue: defaultValue };
      ctx.Provider = ({ value, children }) => {
        const prev = ctx._currentValue;
        function PushCtx() { ctx._currentValue = value; return null; }
        function PopCtx() { ctx._currentValue = prev; return null; }
        return [createElement(PushCtx, null), children, createElement(PopCtx, null)];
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
      useState, useRef, useCallback, useMemo, useEffect, useLayoutEffect,
      useSyncExternalStore, createContext, useContext, memo, forwardRef, Fragment, createElement,
    };
  `;
}

const mdDisplayPkgLink = nodePath.join(MOBILE_ROOT, "node_modules", "react-native-markdown-display", "package.json");
const NS = "hp-v0347b1-mobile";

installMobileTsxHooks({
  namespace: NS,
  transpileTs: true,
  stripBinaryRequires: true,
  resolveOverride(specifier, context) {
    const parent = context?.parentURL ?? "";
    if (specifier.endsWith("modules/pocket-native")) return { url: `virtual-${NS}:pocket-native`, shortCircuit: true };
    if (specifier === "./relay" || specifier === "../lib/relay") return { url: `virtual-${NS}:relay`, shortCircuit: true };
    if (specifier === "./attach" || specifier === "../lib/attach") return { url: `virtual-${NS}:attach`, shortCircuit: true };
    if (specifier === "./outbox" && parent.includes("/src/components/")) return { url: `virtual-${NS}:comp-outbox`, shortCircuit: true };
    if (specifier === "../lib/useKeyboardState") return { url: `virtual-${NS}:useKeyboardState`, shortCircuit: true };
    if (specifier === "../lib/assistant") return { url: `virtual-${NS}:assistant`, shortCircuit: true };
    return null;
  },
  stubs: {
    react: createScopedReactHostSource(HOST_KEY),
    "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    zustand: createVirtualZustandSource(),
    "zustand/middleware": createVirtualZustandMiddlewareSource(),
    "pocket-native": "export const PocketNative = null;",
    "@react-native-async-storage/async-storage": `
      export default {
        async getItem(k) { return globalThis.${STORAGE_KEY}.get(k) ?? null; },
        async setItem(k, v) {
          globalThis.${SET_ITEM_LOG_KEY}.push({ key: k, ts: Date.now() });
          globalThis.${STORAGE_KEY}.set(k, String(v));
        },
        async removeItem(k) { globalThis.${STORAGE_KEY}.delete(k); },
      };
    `,
    "expo-secure-store": `
      export async function getItemAsync(k) { return globalThis.${SECURE_KEY}.get(k) ?? null; }
      export async function setItemAsync(k, v) { globalThis.${SECURE_KEY}.set(k, String(v)); }
      export async function deleteItemAsync(k) { globalThis.${SECURE_KEY}.delete(k); }
    `,
    "expo-constants": `export default { expoConfig: { version: "0.3.47-beta.1" }, nativeAppVersion: "0.3.47-beta.1" };`,
    "expo-router": `export const router = { push() {}, replace() {}, back() {} }; export function useFocusEffect() {}`,
    "expo-linking": `export function openURL() { return Promise.resolve(true); } export function addEventListener() { return { remove() {} }; } export async function getInitialURL() { return null; }`,
    "expo-clipboard": `export async function setStringAsync(v) { globalThis.${CLIPBOARD_LOG_KEY}.push(String(v)); }`,
    "expo-haptics": `export async function selectionAsync() {} export async function impactAsync() {} export const ImpactFeedbackStyle = { Light: "light" };`,
    "react-native-reanimated": `export const Easing = { bezier: () => (t) => t }; export default {};`,
    "react-native-safe-area-context": `export function useSafeAreaInsets() { return { top: 47, bottom: 34, left: 0, right: 0 }; }`,
    "react-native-svg": `import { createElement } from "react"; export function SvgXml(props) { return createElement("SvgXml", props); }`,
    "@shopify/flash-list": `
      import { createElement } from "react";
      export function FlashList(props) {
        if (props.ref && typeof props.ref === "object") {
          props.ref.current = {
            props,
            scrollToOffset(opts) { globalThis.${SCROLL_LOG_KEY}.push(opts); },
            scrollToEnd() {},
            computeVisibleIndices() { return { startIndex: 0, endIndex: 0 }; },
            getLayout() { return { y: 0, height: 60 }; },
            getFirstItemOffset() { return 0; },
          };
        }
        const items = Array.isArray(props.data) ? props.data : [];
        return createElement("FlashList", props, items.map((item, index) => props.renderItem?.({ item, index })));
      }
    `,
    "@tanstack/react-query": `
      export function useQuery() {
        const st = globalThis.${QUERY_STATE_KEY};
        return {
          data: st.data,
          isLoading: st.isLoading,
          isFetching: st.isFetching,
          isError: st.isError,
          error: st.error,
          refetch: async () => ({ data: st.data }),
        };
      }
      export function useQueryClient() {
        const cache = globalThis.${QUERY_STATE_KEY}.cache;
        return {
          invalidateQueries() {},
          setQueryData(key, val) { cache.set(JSON.stringify(key), val); },
          getQueryData(key) { return cache.get(JSON.stringify(key)); },
          getQueriesData() { return [...cache.entries()].map(([k, v]) => [JSON.parse(k), v]); },
        };
      }
    `,
    "react-native": `
      import { createElement } from "react";
      const makeHost = (tag) => function Host(props) { return createElement(tag, props, props?.children); };
      export const View = makeHost("View");
      export const ScrollView = makeHost("ScrollView");
      export const Pressable = makeHost("Pressable");
      export const TextInput = makeHost("TextInput");
      export const Text = makeHost("Text");
      export const Image = makeHost("Image");
      export const Modal = (props) => (props.visible ? createElement("Modal", props, props.children) : null);
      export const Animated = {
        Value: class { constructor(v) { this._v = v; } setValue(v) { this._v = v; } stopAnimation() {} },
        View: makeHost("AnimatedView"),
        timing: () => ({ start(cb) { cb?.(); } }),
        spring: () => ({ start(cb) { cb?.(); } }),
        loop: () => ({ start() {}, stop() {} }),
        sequence: () => ({ start() {} }),
      };
      export const PanResponder = { create: () => ({ panHandlers: {} }) };
      export const Keyboard = {
        dismiss() {},
        addListener(ev, cb) {
          const map = globalThis.${KB_LISTENERS_KEY};
          if (!map.has(ev)) map.set(ev, new Set());
          map.get(ev).add(cb);
          return { remove() { map.get(ev)?.delete(cb); } };
        },
      };
      export const Platform = { OS: "ios", Version: "18.0", select: (m) => m.ios ?? m.default, constants: {} };
      export const AppState = { currentState: "active", addEventListener() { return { remove() {} }; } };
      export const Dimensions = { get: () => ({ width: 390, height: 844 }) };
      export function useWindowDimensions() { return { width: 390, height: 844 }; }
      export const PixelRatio = { get: () => 3 };
      export const Linking = { openURL: async () => true, canOpenURL: async () => true };
      export const AccessibilityInfo = { isReduceMotionEnabled: async () => false, addEventListener: () => ({ remove() {} }) };
      export const StyleSheet = {
        hairlineWidth: 0.5,
        create: (s) => s,
        flatten: (s) => (!s ? {} : Array.isArray(s) ? Object.assign({}, ...s.filter(Boolean).map((x) => StyleSheet.flatten(x))) : s),
      };
      export default { Platform, View, ScrollView, Pressable, TextInput, Text, Image, Modal, Keyboard, StyleSheet, Dimensions, Animated, PanResponder };
    `,
    "react-native-paper": `
      import { createElement } from "react";
      export function Text(props) { return createElement("Text", props, props?.children); }
    `,
    "@expo/vector-icons": `
      import { createElement } from "react";
      export function MaterialCommunityIcons(props) { return createElement("MaterialCommunityIcons", props); }
    `,
    "react-native-markdown-display": `
      import { createElement } from "react";
      import { realpathSync } from "node:fs";
      import { createRequire } from "node:module";
      const req = createRequire(realpathSync(${JSON.stringify(mdDisplayPkgLink)}));
      export const MarkdownIt = req("markdown-it");
      export const styles = {
        body: {}, text: {}, textgroup: {}, paragraph: {},
        code_inline: { borderWidth: 1, borderColor: "#CCCCCC", padding: 10 },
        table: { borderWidth: 1, borderColor: "#000000" },
        thead: {}, tbody: {},
        tr: { borderBottomWidth: 1, borderColor: "#000000", flexDirection: "row" },
        th: { flex: 1, padding: 5 },
        td: { flex: 1, padding: 5 },
      };
      export function removeTextStyleProps(s) { return s; }
      export const renderRules = {
        body: (n, ch, _p, s) => createElement("View", { key: n.key, style: s.body }, ch),
        paragraph: (n, ch, _p, s) => createElement("View", { key: n.key, style: s.paragraph }, ch),
        textgroup: (n, ch, _p, s) => createElement("Text", { key: n.key, style: s.textgroup }, ch),
        text: (n, _ch, _p, s, inh) => createElement("Text", { key: n.key, style: [inh, s.text] }, n.content),
        strong: (n, ch, _p, s) => createElement("Text", { key: n.key, style: s.strong }, ch),
        em: (n, ch, _p, s) => createElement("Text", { key: n.key, style: s.em }, ch),
        code_inline: (n, _ch, _p, s, inh) => createElement("Text", { key: n.key, style: [inh, s.code_inline] }, n.content),
        fence: (n, _ch, _p, s) => createElement("Text", { key: n.key, style: s.fence }, n.content),
        code_block: (n, _ch, _p, s) => createElement("Text", { key: n.key, style: s.code_block }, n.content),
        blockquote: (n, ch, _p, s) => createElement("View", { key: n.key, style: s.blockquote }, ch),
        bullet_list: (n, ch, _p, s) => createElement("View", { key: n.key, style: s.bullet_list }, ch),
        ordered_list: (n, ch, _p, s) => createElement("View", { key: n.key, style: s.ordered_list }, ch),
        list_item: (n, ch, _p, s) => createElement("View", { key: n.key, style: s.list_item }, ch),
        table: (n, ch, _p, s) => createElement("View", { key: n.key, style: s.table }, ch),
        thead: (n, ch, _p, s) => createElement("View", { key: n.key, style: s.thead }, ch),
        tbody: (n, ch, _p, s) => createElement("View", { key: n.key, style: s.tbody }, ch),
        tr: (n, ch, _p, s) => createElement("View", { key: n.key, style: s.tr }, ch),
        th: (n, ch, _p, s) => createElement("View", { key: n.key, style: s.th }, ch),
        td: (n, ch, _p, s) => createElement("View", { key: n.key, style: s.td }, ch),
        link: (n, ch, _p, s) => createElement("Text", { key: n.key, style: s.link }, ch),
        softbreak: (n) => createElement("Text", { key: n.key }, "\\n"),
        hardbreak: (n) => createElement("Text", { key: n.key }, "\\n"),
        unknown: () => null,
      };
      function tokensToAst(tokens) {
        let seq = 0;
        const root = { key: "root", type: "body", children: [] };
        const stack = [root];
        for (const tok of tokens) {
          if (tok.nesting === 1) {
            const type = tok.type.replace(/_open$/, "");
            const parent = stack[stack.length - 1];
            const node = { key: "k" + (++seq), type, index: parent.children.length, content: tok.content || "", children: [], attributes: {} };
            parent.children.push(node);
            stack.push(node);
          } else if (tok.nesting === -1) {
            if (stack.length > 1) stack.pop();
          } else if (tok.type === "inline" && Array.isArray(tok.children)) {
            const parent = stack[stack.length - 1];
            const tg = { key: "k" + (++seq), type: "textgroup", index: parent.children.length, content: "", children: [] };
            const inlineStack = [tg];
            for (const ch of tok.children) {
              const cur = inlineStack[inlineStack.length - 1];
              if (ch.nesting === 1) {
                const n = { key: "k" + (++seq), type: ch.type.replace(/_open$/, ""), index: cur.children.length, content: ch.content || "", children: [], attributes: {} };
                cur.children.push(n);
                inlineStack.push(n);
              } else if (ch.nesting === -1) {
                if (inlineStack.length > 1) inlineStack.pop();
              } else {
                cur.children.push({ key: "k" + (++seq), type: ch.type, index: cur.children.length, content: ch.content || "", sourceInfo: ch.info, info: ch.info, children: [] });
              }
            }
            parent.children.push(tg);
          } else {
            const parent = stack[stack.length - 1];
            parent.children.push({ key: "k" + (++seq), type: tok.type, index: parent.children.length, content: tok.content || "", sourceInfo: tok.info, info: tok.info, children: [] });
          }
        }
        return root.children;
      }
      export class AstRenderer {
        constructor(rules, style) { this._rules = rules; this._style = style; }
        renderNode(node, parents) {
          const fn = this._rules[node.type] || this._rules.unknown;
          const nextParents = [node, ...parents];
          const ch = (node.children || []).map((c) => this.renderNode(c, nextParents));
          return fn(node, ch, parents, this._style, {});
        }
        render = (nodes) => this.renderNode({ key: "body", type: "body", children: nodes }, []);
      }
      export function parser(source, render, md) {
        return render(tokensToAst(md.parse(source, {})));
      }
    `,
    "../theme/theme": `
      import { makePalette } from "${new URL("../src/theme/tokens.ts", import.meta.url).href}";
      export function usePalette() { return makePalette(globalThis.${HOST_KEY}.isDark()); }
    `,
    "./ModelBrandIcon": `import { createElement } from "react"; export function ModelBrandIcon(props) { return createElement("ModelBrandIcon", props); }`,
    "./icons": `import { createElement } from "react"; export function CuteIcon(props) { return createElement("CuteIcon", props); }`,
    "./DocumentImage": `import { createElement } from "react"; export function DocumentImage(props) { return createElement("DocumentImage", props); }`,
    "comp-outbox": `import { createElement } from "react"; export function ReplyDots() { return createElement("ReplyDots", null); } export function SendMark(props) { return createElement("SendMark", props); }`,
    "./MobileLightboxModal": `export function MobileLightboxModal() { return null; }`,
    "./MobileTextSelectModal": `export function MobileTextSelectModal() { return null; }`,
    "./MobileComposerAttachments": `
      export function MobileAttachPickerSheet() { return null; }
      export function MobileAttachmentPreviewStrip() { return null; }
      export function MobilePendingFileChips() { return null; }
      export function MobileQueuedAttachmentsSummary() { return null; }
    `,
    "./PocketKeyboardAvoidingView": `import { createElement } from "react"; export function PocketKeyboardAvoidingView(props) { return createElement("PocketKeyboardAvoidingView", props, props.children); }`,
    "./TermKeyboard": `export function TermKeyboard() { return null; }`,
    "./MobileTerminalModelButton": `import { createElement } from "react"; export function MobileTerminalModelButton(props) { return createElement("MobileTerminalModelButton", props); }`,
    "./ui": `
      import { createElement } from "react";
      export function EmptyState(props) { return createElement("EmptyState", props, props.title ? createElement("Text", null, props.title) : null, props.body ? createElement("Text", null, props.body) : null); }
      export function IconTile(props) { return createElement("IconTile", props); }
      export function PocketToast(props) { return props.visible ? createElement("PocketToast", props, props.message) : null; }
      export function SendPill(props) { return createElement("SendPill", props); }
    `,
    "./pocket": `
      import { createElement } from "react";
      export function PocketSheet(props) {
        if (!props.visible) return null;
        return createElement("PocketSheet", props, props.headerRight, props.children, props.footer);
      }
      export function PocketActionSheet(props) {
        if (!props.visible) return null;
        return createElement(
          "PocketActionSheet",
          props,
          Array.isArray(props.actions)
            ? props.actions.map((a) => createElement("Pressable", { key: a.key, accessibilityRole: "button", accessibilityLabel: a.label, disabled: a.disabled, onPress: a.onPress }, createElement("Text", null, a.label)))
            : null,
        );
      }
      export function PocketDialog(props) { return props.visible ? createElement("PocketDialog", props, props.children) : null; }
      export function PocketButton(props) {
        return createElement("Pressable", { accessibilityRole: "button", accessibilityLabel: props.a11y || String(props.children || ""), onPress: props.onPress, disabled: props.disabled, style: { minHeight: 44 } },
          createElement("Text", null, props.children),
        );
      }
      export function PocketSearch(props) { return createElement("TextInput", props); }
      export function PocketSpinner(props) { return createElement("PocketSpinner", props); }
      export function PocketCheck(props) { return createElement("PocketCheck", props); }
      export function PocketChip(props) { return createElement("PocketChip", props, props.children); }
      export function PocketProgress(props) { return createElement("PocketProgress", props); }
      export function RowAction(props) { return createElement("RowAction", props, props.children); }
    `,
    useKeyboardState: `
      export function useKeyboardState() { return globalThis.${KB_STATE_KEY}; }
      export function bumpKeyboardShowSeq() { globalThis.${KB_STATE_KEY}.showSeq += 1; }
    `,
    assistant: `
      export async function loadAssistant() {}
      export async function sendToAssistant() {}
      export function useAssistant(sel) { const s = { items: [], busy: false, ready: true }; return typeof sel === "function" ? sel(s) : s; }
    `,
    relay: `
      export class RelayError extends Error {
        constructor(code, message, uncertain = false) { super(message); this.code = code; this.uncertain = uncertain; }
      }
      export async function call(to, method, params, timeoutMs) {
        globalThis.${RPC_LOG_KEY}.push({ to, method, params, timeoutMs });
        if (typeof globalThis.__HP_V0347B1_RPC_HANDLER__ === "function") {
          return globalThis.__HP_V0347B1_RPC_HANDLER__(to, method, params, timeoutMs);
        }
        return { ok: true };
      }
      export function subscribe(to, topic, params, onEvent, onState) {
        const rec = { to, topic, params, onEvent, onState };
        globalThis.${SUB_HANDLERS_KEY}.push(rec);
        return () => {
          const arr = globalThis.${SUB_HANDLERS_KEY};
          const idx = arr.indexOf(rec);
          if (idx >= 0) arr.splice(idx, 1);
        };
      }
      export async function pairDevice() { return {}; }
      export function normalizeServer(s) { return s; }
      export async function revokeDevice() {}
      export function startLink() {}
      export function stopLink() {}
    `,
    attach: `
      export class SendCancelledError extends Error {}
      export function sameMessage(a, b) { return a === b; }
      export function releaseStagedAttachments() {}
      export function canReadStagedFiles() { return true; }
      export function splitPictures(text) { return { text, lines: [] }; }
      export function addAttachments(cur) { return cur; }
      export function canPickFiles() { return true; }
      export function canPickImages() { return true; }
      export function isImageAttachment() { return false; }
      export async function pickFiles() { return []; }
      export async function pickImages() { return []; }
      export async function sendWithPictures(_agent, text, _pics, _delivery, opts) {
        if (typeof globalThis.${ATTACH_PROG_KEY} === "function") {
          await globalThis.${ATTACH_PROG_KEY}(opts);
        }
        return { accepted: { ok: true }, sent: text, paths: [] };
      }
    `,
  },
});

const { closeStreamingMarkdown } = await import("../src/lib/streamingMarkdownHelper.ts");
const {
  MODEL_CATALOG_CACHE_TTL_MS,
  buildModelCatalogCacheKey,
  classifyModelSwitchError,
  classifyModelSwitchResponse,
  clearRememberedModelEffortsForTest,
  getCachedAgentModels,
  getRememberedModelEffort,
  invalidateCachedAgentModels,
  rememberModelEffort,
  setCachedAgentModels,
} = await import("../src/lib/modelSwitchStatus.ts");
const {
  MOBILE_MODEL_SWITCH_GUARD_TTL_MS,
  isMobileSwitchGuardExpired,
  mergeFetchedModelDataWithGuard,
  reconcileMobileGuardOnAgentUpdate,
} = await import("../src/lib/mobileModelSelection.ts");
const {
  DRAFT_FLUSH_DEBOUNCE_MS,
  clearMobileDraft,
  flushMobileDraftsNow,
  hydrateMobileDrafts,
  setMobileDraftText,
} = await import("../src/lib/drafts.ts");
const { sendOut, forget, useUploadProgress } = await import("../src/lib/outbox.ts");
const { usePending, useSettings, useLive } = await import("../src/lib/store.ts");
const { applog, getAppLogRingForTest, resetAppLogForTest } = await import("../src/lib/applog.ts");
const { getMobilePerfContext, setMobilePerfContext } = await import("../src/lib/perfTelemetry.ts");
const { combineOlderAndLiveEvents, foldEvents } = await import("../src/lib/chatFold.ts");
const {
  runDrainTick,
  scheduleMobilePendingSwitch,
  useMobileQueue,
} = await import("../src/lib/chatQueue.ts");
const { resetConsumedStreamKeysForTest, useSmoothStreamText } = await import("../src/lib/smoothStream.ts");
const { useMobileProjectBots } = await import("../src/lib/mobileProjectBotClient.ts");
const { makePalette } = await import("../src/theme/tokens.ts");
const { MobileModelPickerSheet } = await import("../src/components/MobileModelPickerSheet.tsx");
const { MobileCommandCard } = await import("../src/components/MobileCommandCard.tsx");
const { MobileProjectBotProxyCard, MobileProjectOverviewStrip } = await import("../src/components/MobileProjectBotProxyCard.tsx");
const { Md, clearMobileMarkdownCaches, getMobileMarkdownCacheStats } = await import("../src/components/md.tsx");
const { ChatView, mdStyles } = await import("../src/components/chat.tsx");
const { Composer } = await import("../src/components/detail.tsx");

const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;

describe("1. closeStreamingMarkdown stabilizer", () => {
  test("auto-closes partial code fences, dangling emphasis, backticks, and incomplete links while preserving balanced markdown", () => {
    assert.equal(closeStreamingMarkdown("```ts\nconst a = 1;"), "```ts\nconst a = 1;\n```");
    assert.equal(closeStreamingMarkdown("```mermaid\nflowchart TD\n  A --> B"), "```mermaid\nflowchart TD\n  A --> B\n```");
    assert.equal(closeStreamingMarkdown("~~~\nraw block"), "~~~\nraw block\n~~~");

    assert.equal(closeStreamingMarkdown("运行 `pnpm test"), "运行 `pnpm test`");
    assert.equal(closeStreamingMarkdown("这是 **加粗"), "这是 **加粗**");
    assert.equal(closeStreamingMarkdown("这是 ~~删除线"), "这是 ~~删除线~~");
    assert.equal(closeStreamingMarkdown("参考 [文档](https://pocket.example.com/guide"), "参考 [文档](https://pocket.example.com/guide)");

    const balanced = "- 第一项\n* 第二项 **重点** 与 `code`\n\n```ts\nconst x = 1;\n```\n\n[链接](https://pocket.example.com)";
    assert.equal(closeStreamingMarkdown(balanced), balanced);
  });
});

describe("2. modelSwitchStatus honest verification, TTL cache & remembered effort", () => {
  test("classifies all 5 top-level statuses accurately and NEVER overwrites observed model when unconfirmed/rejected/failed", () => {
    const confirmed = classifyModelSwitchResponse(
      { modelId: "claude-sonnet-5", thinkingLevel: "high" },
      { status: "confirmed", appliedModel: "claude-sonnet-5", appliedEffort: "high" },
    );
    assert.equal(confirmed.status, "confirmed");
    assert.equal(confirmed.badgeLabel, "已确认");
    assert.equal(confirmed.shouldOverwriteObservedModel, true);
    assert.equal(confirmed.appliedModel, "claude-sonnet-5");
    assert.equal(confirmed.appliedEffort, "high");

    const fallback = classifyModelSwitchResponse(
      { modelId: "opus-preview" },
      { status: "fallback", appliedModel: "claude-sonnet-5", fallbackFrom: "opus-preview", reason: "模型不可用" },
    );
    assert.equal(fallback.status, "fallback");
    assert.equal(fallback.badgeLabel, "已回退");
    assert.equal(fallback.shouldOverwriteObservedModel, true);
    assert.equal(fallback.fallbackFrom, "opus-preview");
    assert.ok(fallback.errorTitle?.includes("claude-sonnet-5"));

    const unconfirmed = classifyModelSwitchResponse(
      { modelId: "gpt-5.4" },
      { status: "dispatched_unconfirmed", reason: "已派发至终端" },
    );
    assert.equal(unconfirmed.status, "dispatched_unconfirmed");
    assert.equal(unconfirmed.badgeLabel, "待终端确认");
    assert.equal(unconfirmed.shouldOverwriteObservedModel, false, "unconfirmed switch MUST NOT fake overwrite model");

    const rejected = classifyModelSwitchResponse(
      { modelId: "restricted-model" },
      { status: "rejected", reason: "HTTP 403 forbidden" },
    );
    assert.equal(rejected.status, "rejected");
    assert.equal(rejected.badgeLabel, "切换被拒绝");
    assert.equal(rejected.shouldOverwriteObservedModel, false);
    assert.ok(rejected.errorTitle && rejected.errorTitle.length > 0);

    const failed = classifyModelSwitchResponse(
      { modelId: "broken-model" },
      { status: "failed", reason: "HTTP 429 rate limit exceeded" },
    );
    assert.equal(failed.status, "failed");
    assert.equal(failed.badgeLabel, "切换失败");
    assert.equal(failed.shouldOverwriteObservedModel, false);
    assert.ok(failed.errorTitle?.includes("限流") || failed.errorTitle?.includes("额度"));

    const errOutcome = classifyModelSwitchError(new Error("request timeout"));
    assert.equal(errOutcome.status, "failed");
    assert.equal(errOutcome.shouldOverwriteObservedModel, false);
    assert.ok(errOutcome.errorTitle?.includes("等太久"));

    const legacyMismatch = classifyModelSwitchResponse(
      { modelId: "gpt-5.4" },
      { ok: true, application: "observed", currentModel: "gpt-5.3" },
    );
    assert.equal(legacyMismatch.status, "dispatched_unconfirmed");
    assert.equal(legacyMismatch.shouldOverwriteObservedModel, false);
  });

  test("remembers per-model effort, enforces 30s catalog cache TTL, and expires sticky modelSwitchGuard", () => {
    clearRememberedModelEffortsForTest();
    rememberModelEffort("anthropic/claude-sonnet-5", "high");
    assert.equal(getRememberedModelEffort("anthropic/claude-sonnet-5", ["low", "medium", "high"]), "high");
    assert.equal(getRememberedModelEffort("anthropic/claude-sonnet-5", ["low", "medium"]), undefined);

    const cacheKey = buildModelCatalogCacheKey("dev1/hc:a1", "s1", 100);
    const catalog: AgentModelsResult = {
      harness: "claude",
      currentModel: "claude-sonnet-5",
      canSwitch: true,
      models: [{ id: "claude-sonnet-5", label: "Claude Sonnet 5", source: "current" }],
    };
    setCachedAgentModels(cacheKey, catalog, 10_000);
    assert.deepEqual(getCachedAgentModels(cacheKey, 10_000 + MODEL_CATALOG_CACHE_TTL_MS - 1), catalog);
    assert.equal(getCachedAgentModels(cacheKey, 10_000 + MODEL_CATALOG_CACHE_TTL_MS + 1), null);
    setCachedAgentModels(cacheKey, catalog, 20_000);
    invalidateCachedAgentModels("dev1/hc:a1");
    assert.equal(getCachedAgentModels(cacheKey, 20_001), null);

    const guard = {
      key: "dev1/hc:a1",
      baseModel: "claude-sonnet-4",
      requestedModel: "anthropic/claude-sonnet-5",
      currentModel: "anthropic/claude-sonnet-5",
      createdAt: 1_000,
    };
    assert.equal(isMobileSwitchGuardExpired(guard, 1_000 + MOBILE_MODEL_SWITCH_GUARD_TTL_MS), false);
    assert.equal(isMobileSwitchGuardExpired(guard, 1_000 + MOBILE_MODEL_SWITCH_GUARD_TTL_MS + 1), true);
    assert.equal(
      reconcileMobileGuardOnAgentUpdate(
        guard,
        { key: "dev1/hc:a1", model: "claude-sonnet-4", harness: "claude" },
        1_000 + MOBILE_MODEL_SWITCH_GUARD_TTL_MS + 10,
      ),
      null,
    );
    const mergedAfterTtl = mergeFetchedModelDataWithGuard(
      catalog,
      { ...catalog, currentModel: "claude-sonnet-4" },
      guard,
      "claude",
      false,
      1_000 + MOBILE_MODEL_SWITCH_GUARD_TTL_MS + 10,
    );
    assert.equal(mergedAfterTtl.currentModel, "claude-sonnet-4");
  });
});

describe("3. JS freeze elimination: drafts debounce, outbox non-persisted uploadProgress & deferred perf.freeze", () => {
  test("drafts.ts debounces keystroke persistence and flushes immediately on clear/explicit flush", async () => {
    storageMap.clear();
    setItemLog.length = 0;
    await hydrateMobileDrafts();
    setItemLog.length = 0;

    for (const chunk of ["h", "he", "hel", "hell", "hello"]) {
      setMobileDraftText("agent-debounce", chunk);
    }
    assert.equal(setItemLog.length, 0, "rapid keystrokes must NOT synchronously flood AsyncStorage.setItem");

    await new Promise((r) => setTimeout(r, DRAFT_FLUSH_DEBOUNCE_MS + 60));
    assert.equal(setItemLog.length, 1, "debounced typing must coalesce into exactly 1 AsyncStorage write");
    assert.equal(JSON.parse(storageMap.get("herdr-pocket-mobile-drafts-v1") ?? "{}")["agent-debounce"], "hello");

    clearMobileDraft("agent-debounce");
    await flushMobileDraftsNow();
    assert.equal(JSON.parse(storageMap.get("herdr-pocket-mobile-drafts-v1") ?? "{}")["agent-debounce"], undefined);
  });

  test("outbox.ts isolates high-frequency uploadProgress from persisted usePending store", async () => {
    usePending.setState({ byAgent: {} });
    useUploadProgress.setState({ byId: {} });
    const progressObserved: number[] = [];
    let pendingUploadProgressSeen: unknown = null;

    g[ATTACH_PROG_KEY] = async (opts: { onProgress?: (p: { pct: number; fileName: string; fileIndex: number; fileCount: number; mode: "direct" | "relay" }) => void }) => {
      for (const pct of [10, 40, 75, 95]) {
        opts.onProgress?.({ pct, fileName: "demo.pdf", fileIndex: 1, fileCount: 1, mode: "direct" });
        const list = usePending.getState().byAgent["dev1/hc:up"] ?? [];
        const id = list[0]?.id;
        if (id) {
          const liveProg = useUploadProgress.getState().byId[id];
          if (liveProg) progressObserved.push(liveProg.pct);
          pendingUploadProgressSeen = list[0]?.uploadProgress;
        }
      }
    };

    const agent = {
      key: "dev1/hc:up",
      deviceId: "dev1",
      localId: "up",
      source: "hc",
      harness: "claude",
      status: "idle",
      updatedAt: Date.now(),
    } as Agent;

    const res = await sendOut(agent, "上传测试");
    assert.equal(res.ok, true);
    assert.deepEqual(progressObserved, [10, 40, 75, 95]);
    assert.equal(pendingUploadProgressSeen, undefined, "persisted usePending must NEVER be patched with high-frequency uploadProgress");
    assert.equal(Object.keys(useUploadProgress.getState().byId).length, 0, "uploadProgress must clear once send completes");
    const ids = (usePending.getState().byAgent[agent.key] ?? []).map((x) => x.id);
    if (ids.length) forget(agent.key, ids);
  });

  test("applog.ts removes perf.freeze from IMMEDIATE_UPLOAD_KINDS and supports deferred post-freeze upload + safe route context", async () => {
    setMobilePerfContext("agent/chat");
    assert.equal(getMobilePerfContext().route, "agent/chat");

    resetAppLogForTest();
    useSettings.setState({ server: "https://pocket.example.com" });
    secureMap.set("herdr-pocket.device-token", "hp_demo_test_token");
    let fetchCount = 0;
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      fetchCount += 1;
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;
    try {
      // Dynamic runtime proof: `perf.freeze` at level "info" without deferUploadMs does NOT trigger immediate upload
      applog("info", "perf.freeze", "mobile js thread blocked 676ms", { blockMs: 676 });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(fetchCount, 0, "perf.freeze must NOT be in IMMEDIATE_UPLOAD_KINDS");

      // Deferred error-level perf.freeze also does NOT burst upload immediately
      applog("error", "perf.freeze", "mobile js thread blocked 676ms", { blockMs: 676 }, { deferUploadMs: 1_500 });
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(fetchCount, 0, "deferred perf.freeze log must NOT immediately burst upload upon unfreezing");
      assert.ok(getAppLogRingForTest().some((e) => e.kind === "perf.freeze"));

      // Contrast: a real IMMEDIATE_UPLOAD_KINDS kind (`files.upload.error`) uploads immediately at level "info"
      applog("info", "files.upload.error", "upload failed");
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(fetchCount, 1, "files.upload.error remains immediate-upload");
    } finally {
      resetAppLogForTest();
      globalThis.fetch = origFetch;
    }
  });
});

describe("4. chatFold dedup & chatQueue non-deadlocking queued switch", () => {
  test("chatFold deduplicates [Image #1] vs uploaded file path and partial->finalized different-ID messages beyond 15s", () => {
    const events: ConvEvent[] = [
      { id: "u1", session: "s1", ts: 1000, pos: "1", kind: "user_message", text: "看看这张图\n[Image #1]" },
      { id: "u2", session: "s1", ts: 1500, pos: "1", kind: "user_message", text: "看看这张图\n/workspace/demo/shot.png" },
      { id: "a-stream", session: "s1", ts: 2000, pos: "2", kind: "assistant_message", text: "正在分析", partial: true },
      { id: "a-final", session: "s1", ts: 47_000, pos: "2", kind: "assistant_message", text: "正在分析图片内容，已完成。", partial: false },
    ];
    const rows = foldEvents(events, "standard");
    const users = rows.filter((r) => r.type === "user");
    const assistants = rows.filter((r) => r.type === "assistant");
    assert.equal(users.length, 1, "[Image #1] and uploaded file path echo must coalesce into 1 user row");
    assert.ok(users[0]?.type === "user" && users[0].text.includes("/workspace/demo/shot.png"));
    assert.equal(assistants.length, 1, "partial -> finalized different-ID messages > 15s apart must coalesce into 1 row");
    assert.equal(assistants[0]?.type === "assistant" && assistants[0].id, "a-final");
    assert.equal(assistants[0]?.type === "assistant" && assistants[0].streaming, undefined);

    const older: ConvEvent[] = [{ id: "o1", session: "s1", ts: 100, pos: "0", kind: "user_message", text: "older" }];
    const live1: ConvEvent[] = [{ id: "l1", session: "s1", ts: 500, pos: "1", kind: "assistant_message", text: "hi", partial: true }];
    const live2: ConvEvent[] = [...live1, { id: "l2", session: "s1", ts: 600, pos: "2", kind: "assistant_message", text: "there" }];
    assert.deepEqual(combineOlderAndLiveEvents(older, live1).map((e) => e.id), ["o1", "l1"]);
    assert.deepEqual(combineOlderAndLiveEvents(older, live2).map((e) => e.id), ["o1", "l1", "l2"]);
  });

  test("chatQueue uses 30_000ms timeout and does NOT deadlock pendingSwitch.failure on unconfirmed dispatch", async () => {
    rpcLog.length = 0;
    const agent: Agent = {
      key: "dev1/hc:claude-q",
      deviceId: "dev1",
      localId: "claude-q",
      source: "hc",
      harness: "claude",
      status: "idle",
      isShell: false,
      model: "claude-sonnet-4",
      sessionKey: "claude:q1",
      programPid: 42,
      updatedAt: Date.now(),
    };
    useLive.setState({ agents: { dev1: [agent] }, devices: { dev1: { id: "dev1", name: "Demo", online: true } as any } });
    g.__HP_V0347B1_RPC_HANDLER__ = async (_to: string, method: string) => {
      if (method === "agent.setModel") return { ok: true, status: "dispatched_unconfirmed", application: "submitted" };
      if (method === "agent.models") return { harness: "claude", currentModel: "claude-sonnet-4", canSwitch: true, models: [] };
      return { ok: true };
    };

    scheduleMobilePendingSwitch(agent, { modelId: "claude-sonnet-5" });
    runDrainTick();
    await new Promise((r) => setTimeout(r, 25));

    const setCall = rpcLog.find((c) => c.method === "agent.setModel");
    assert.equal(setCall?.timeoutMs, 30_000, "queued agent.setModel must use 30_000ms timeout");
    assert.equal(
      useMobileQueue.getState().pendingSwitchByAgent[agent.key],
      undefined,
      "unconfirmed dispatch must NOT deadlock pendingSwitch.failure",
    );
    g.__HP_V0347B1_RPC_HANDLER__ = null;
  });

  test("chatQueue blocks rejected/failed receipts even when readback reports the same model (0 reads) and preserves session-replaced failure during unconfirmed dispatch", async () => {
    for (const status of ["rejected", "failed"] as const) {
      rpcLog.length = 0;
      const agent: Agent = {
        key: `dev1/hc:omp-${status}`,
        deviceId: "dev1",
        localId: `omp-${status}`,
        source: "hc",
        harness: "omp",
        status: "idle",
        isShell: false,
        model: "other-model",
        sessionKey: `omp:${status}`,
        programPid: 77,
        updatedAt: Date.now(),
      };
      useMobileQueue.getState().clearAgent(agent.key);
      useLive.setState({ agents: { dev1: [agent] }, devices: { dev1: { id: "dev1", name: "Demo", online: true } as any } });
      g.__HP_V0347B1_RPC_HANDLER__ = async (_to: string, method: string) => {
        if (method === "agent.setModel") return { ok: true, status, reason: "denied" };
        if (method === "agent.models") return { harness: "omp", currentModel: "chat", canSwitch: true, models: [] };
        return { ok: true };
      };

      scheduleMobilePendingSwitch(agent, { modelId: "chat" });
      runDrainTick();
      await new Promise((r) => setTimeout(r, 25));

      const readCalls = rpcLog.filter((c) => c.method === "agent.models");
      assert.equal(readCalls.length, 0, `${status} receipt must trigger 0 agent.models reads`);
      assert.equal(
        useMobileQueue.getState().pendingSwitchByAgent[agent.key]?.failure,
        "denied",
        `${status} receipt must block dependent prompts even when readback would report the same model`,
      );
      useMobileQueue.getState().clearAgent(agent.key);
    }

    rpcLog.length = 0;
    const swappable: Agent = {
      key: "dev1/hc:omp-swap",
      deviceId: "dev1",
      localId: "omp-swap",
      source: "hc",
      harness: "omp",
      status: "idle",
      isShell: false,
      model: "old-model",
      sessionKey: "omp:s1",
      programPid: 88,
      updatedAt: Date.now(),
    };
    useMobileQueue.getState().clearAgent(swappable.key);
    useLive.setState({ agents: { dev1: [swappable] }, devices: { dev1: { id: "dev1", name: "Demo", online: true } as any } });
    g.__HP_V0347B1_RPC_HANDLER__ = async (_to: string, method: string) => {
      if (method === "agent.setModel") {
        useLive.setState({
          agents: { dev1: [{ ...swappable, sessionKey: "omp:s2", programPid: 99 }] },
          devices: { dev1: { id: "dev1", name: "Demo", online: true } as any },
        });
        return { ok: true, status: "dispatched_unconfirmed", application: "submitted" };
      }
      if (method === "agent.models") return { harness: "omp", currentModel: "old-model", canSwitch: true, models: [] };
      return { ok: true };
    };

    scheduleMobilePendingSwitch(swappable, { modelId: "chat" });
    runDrainTick();
    await new Promise((r) => setTimeout(r, 25));

    assert.equal(
      useMobileQueue.getState().pendingSwitchByAgent[swappable.key]?.failure,
      "会话已更换",
      "session replacement during unconfirmed dispatch must NEVER be swallowed",
    );
    useMobileQueue.getState().clearAgent(swappable.key);
    g.__HP_V0347B1_RPC_HANDLER__ = null;
  });
});

describe("5. Real compiled UI renders: MobileModelPickerSheet, MobileCommandCard, MobileProjectBotProxyCard, Md/Mermaid, ChatView & Composer", () => {
  test("MobileModelPickerSheet renders PocketSheet, pinned 当前模型, honest badge, EffortMeter, >=44pt rows, and Retry button", () => {
    const RenderSheet = MobileModelPickerSheet as unknown as (props: Record<string, unknown>) => unknown;
    let retried = 0;
    const sampleData: AgentModelsResult = {
      harness: "claude",
      currentModel: "anthropic/claude-sonnet-5",
      currentThinking: "high",
      thinkingLevels: ["low", "medium", "high"],
      canSwitch: true,
      models: [
        { id: "anthropic/claude-sonnet-5", label: "Claude Sonnet 5", source: "current", contextWindow: 200_000 },
        { id: "anthropic/claude-opus-4", label: "Claude Opus 4", source: "catalog", contextWindow: 1_000_000 },
      ],
    };

    for (const dark of [false, true]) {
      host.reset();
      host.setDark(dark);
      const tree = host.render(RenderSheet, {
        visible: true,
        harness: "claude",
        isOmp: false,
        isCodex: false,
        activeModelData: sampleData,
        effectiveCurrentModel: "anthropic/claude-sonnet-5",
        resolvedLookupModel: "anthropic/claude-sonnet-5",
        effectiveCurrentThinking: "high",
        thinkingLevels: ["low", "medium", "high"],
        modelLoading: false,
        modelSwitching: false,
        modelError: null,
        switchOutcome: classifyModelSwitchResponse(
          { modelId: "anthropic/claude-opus-4" },
          { status: "rejected", reason: "模型暂不可用" },
        ),
        modelFilter: "",
        ompTab: "session",
        editingRole: null,
        onFilterChange: () => {},
        onOmpTabChange: () => {},
        onEditingRoleChange: () => {},
        onSelectModel: () => {},
        onSelectThinking: () => {},
        onSelectRoleModel: () => {},
        onRetry: () => { retried += 1; },
        onRefresh: () => {},
        onDismiss: () => {},
      });

      assert.ok(findNodes(tree, (n) => n.tag === "PocketSheet").length === 1, "must render inside PocketSheet");
      const text = collectText(tree);
      assert.ok(text.includes("当前模型"), "must pin 当前模型 at top");
      assert.ok(text.includes("切换被拒绝"), "must render honest rejection verification badge");
      assert.ok(text.includes("重试"), "must render Retry button on error");
      assert.equal(EMOJI_RE.test(text), false, "zero emojis allowed");

      const radios = findNodes(tree, (n) => n.tag === "Pressable" && n.props.accessibilityRole === "radio");
      assert.ok(radios.length >= 5, "expected effort + model radio rows");
      for (const radio of radios) {
        const styleFn = radio.props.style;
        const resolved = flattenStyle(typeof styleFn === "function" ? styleFn({ pressed: false }) : styleFn);
        assert.ok(Number(resolved.minHeight) >= 44, `touch target minHeight (${resolved.minHeight}) must be >= 44pt`);
      }

      const retryBtn = findNodes(tree, (n) => n.tag === "Pressable" && n.props.accessibilityLabel === "重试")[0];
      assert.ok(retryBtn);
      (retryBtn.props.onPress as () => void)();
    }
    assert.equal(retried, 2);
  });

  test("useSmoothStreamText resets cleanly when FlashList recycles a cell to a new streamKey", () => {
    resetConsumedStreamKeysForTest();
    const origRaf = globalThis.requestAnimationFrame;
    const origCaf = globalThis.cancelAnimationFrame;
    let nextId = 1;
    const frames = new Map<number, FrameRequestCallback>();
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      const id = nextId++;
      frames.set(id, cb);
      return id;
    }) as typeof requestAnimationFrame;
    globalThis.cancelAnimationFrame = ((id: number) => {
      frames.delete(id);
    }) as typeof cancelAnimationFrame;
    try {
      let latest = { displayedText: "", isAnimating: false };
      function Probe(props: { text: string; streaming: boolean; streamKey: string }) {
        latest = useSmoothStreamText(props.text, props.streaming, {
          animateFromStart: true,
          commitIntervalMs: 64,
          streamKey: props.streamKey,
        });
        return null;
      }
      host.reset();
      host.render(Probe as unknown as (p: Record<string, unknown>) => unknown, {
        text: "第一条正在流式输出的长消息内容测试",
        streaming: true,
        streamKey: "conv:msg-1",
      });
      host.flushEffects();
      assert.equal(latest.displayedText, "");
      assert.equal(frames.size, 1);

      host.render(Probe as unknown as (p: Record<string, unknown>) => unknown, {
        text: "历史消息 B",
        streaming: false,
        streamKey: "conv:msg-2",
      });
      host.flushEffects();
      assert.equal(latest.displayedText, "历史消息 B", "recycled cell must immediately display new streamKey text without stale length");
      assert.equal(latest.isAnimating, false);
      assert.equal(frames.size, 0, "recycling to non-streaming streamKey must cancel old rAF");
    } finally {
      globalThis.requestAnimationFrame = origRaf;
      globalThis.cancelAnimationFrame = origCaf;
    }
  });

  test("MobileCommandCard resets expanded/showRaw/copiedKey across FlashList row.id recycling and fires interactive terminal callbacks", async () => {
    const RenderCard = MobileCommandCard as unknown as (props: Record<string, unknown>) => unknown;
    const longStructuredOutput = [
      "Model: claude-sonnet-5",
      "Session: sess-alpha",
      "1. Option One",
      "2. Option Two",
      "3. Option Three",
      "4. Option Four",
      "5. Option Five",
      "6. Option Six",
      "7. Option Seven",
      "8. Option Eight",
    ].join("\n");

    let switchedToTerminal = 0;
    rpcLog.length = 0;
    clipboardLog.length = 0;
    host.reset();
    host.setDark(false);

    const row1 = {
      type: "command_result" as const,
      id: "cmd-row-1",
      captureId: "cap-1",
      command: "/model",
      text: longStructuredOutput,
      ts: 1_700_000_000_000,
      panelState: "interactive_open" as const,
    };
    const row2 = {
      type: "command_result" as const,
      id: "cmd-row-2",
      captureId: "cap-2",
      command: "/status",
      text: longStructuredOutput,
      ts: 1_700_000_060_000,
      panelState: "closed" as const,
    };

    const tree1 = host.render(RenderCard, {
      row: row1,
      agentKey: "dev1/hc:a1",
      deviceId: "dev1",
      onSwitchToTerminal: () => { switchedToTerminal += 1; },
    });
    host.flushEffects();
    const text1 = collectText(tree1);
    assert.equal(EMOJI_RE.test(text1), false);
    assert.ok(text1.includes("原文"));
    assert.ok(text1.includes("展开全部"));

    // Toggle raw view, expand, copy, switch to terminal, send nav key
    const rawBtn = findNodes(tree1, (n) => n.tag === "Pressable" && n.props.accessibilityLabel === "查看原始输出")[0];
    const copyBtn = findNodes(tree1, (n) => n.tag === "Pressable" && n.props.accessibilityLabel === "复制命令输出")[0];
    const termBtn = findNodes(tree1, (n) => n.tag === "Pressable" && n.props.accessibilityLabel === "切到终端继续操作")[0];
    const upBtn = findNodes(tree1, (n) => n.tag === "Pressable" && n.props.accessibilityLabel === "上移")[0];
    assert.ok(rawBtn && copyBtn && termBtn && upBtn);

    (rawBtn.props.onPress as () => void)();
    (copyBtn.props.onPress as () => void)();
    (termBtn.props.onPress as () => void)();
    (upBtn.props.onPress as () => void)();
    await new Promise((r) => setTimeout(r, 10));

    assert.equal(switchedToTerminal, 1);
    assert.equal(clipboardLog[clipboardLog.length - 1], longStructuredOutput);
    assert.ok(rpcLog.some((c) => c.method === "terminal.keys" && JSON.stringify(c.params) === JSON.stringify({ agent: "dev1/hc:a1", keys: ["up"] })));

    const mutatedTree1 = host.render(RenderCard, { row: row1, agentKey: "dev1/hc:a1", deviceId: "dev1" });
    assert.ok(collectText(mutatedTree1).includes("卡片"), "showRaw should flip button to 卡片");
    assert.ok(findNodes(mutatedTree1, (n) => n.tag === "MaterialCommunityIcons" && n.props.name === "check").length >= 1);

    // FlashList v2 recycles the SAME cell to row2 (different row.id) -> state MUST reset cleanly & cancel timer!
    host.render(RenderCard, { row: row2, agentKey: "dev1/hc:a1", deviceId: "dev1" });
    host.flushEffects();
    const recycledTree = host.render(RenderCard, { row: row2, agentKey: "dev1/hc:a1", deviceId: "dev1" });
    const recycledText = collectText(recycledTree);
    assert.ok(recycledText.includes("原文"), "recycled row.id must reset showRaw back to structured card view");
    assert.ok(recycledText.includes("展开全部"), "recycled row.id must reset expanded back to collapsed");
    assert.equal(
      findNodes(recycledTree, (n) => n.tag === "MaterialCommunityIcons" && n.props.name === "check").length,
      0,
      "recycled row.id must reset copiedKey and clear pending copy timer",
    );
    host.reset();
  });

  test("MobileProjectOverviewStrip returns null when empty, auto-collapses on keyboardWillShow, and MobileProjectBotProxyCard resets across itemId recycling with zero '6 要素' copy", async () => {
    const RenderStrip = MobileProjectOverviewStrip as unknown as (props: Record<string, unknown>) => unknown;
    const RenderProxy = MobileProjectBotProxyCard as unknown as (props: Record<string, unknown>) => unknown;
    const palette = makePalette(false);

    // Empty projects -> returns null
    useMobileProjectBots.setState({ overview: { generatedAt: 1, llmCalls: 0, activeProjectId: null, totalProjects: 0, totals: { needs_you: 0, working: 0, waiting: 0, planned: 0, done: 0, canceled: 0 }, projects: [] } });
    host.reset();
    assert.equal(host.render(RenderStrip, { palette }).length, 0, "MobileProjectOverviewStrip must return null when projects is empty");

    const bot: ProjectBotRecord = {
      projectId: "proj-1",
      name: "移动端经理",
      repoPath: "/workspace/demo",
      color: "#E11D48",
      soulSummary: "",
      memorySummary: "",
      secretGrants: [],
      advisorEnabled: true,
      createdAt: 1,
      updatedAt: 1,
    };
    const completeAlignment = {
      goal: "消除卡顿",
      users: "手机端用户",
      happyPath: "打开会话并滚动消息",
      constraints: "零 emoji",
      acceptance: "单测与实机验证通过",
      outOfScope: "不改中继协议",
    };
    const itemA: ProjectItemRecord = {
      itemId: "item-a",
      projectId: "proj-1",
      title: "验证首屏流畅度",
      summary: "确认边界",
      status: "needs_you",
      cardKind: "pm_alignment",
      alignment: completeAlignment,
      replies: [],
      premiseAttackCount: 0,
      sameErrorFailureCount: 0,
      reviewRounds: 0,
      createdAt: 1,
      updatedAt: 2,
    };

    useMobileProjectBots.setState({
      overview: {
        generatedAt: 2,
        llmCalls: 0,
        activeProjectId: "proj-1",
        totalProjects: 1,
        totals: { needs_you: 1, working: 0, waiting: 0, planned: 0, done: 0, canceled: 0 },
        projects: [{ bot, counts: { needs_you: 1, working: 0, waiting: 0, planned: 0, done: 0, canceled: 0 }, totalItems: 1, latestNeedsYouItem: itemA, latestUpdatedAt: 2 }],
      },
    });

    kbListeners.clear();
    host.reset();
    const stripCollapsed = host.render(RenderStrip, { palette });
    host.flushEffects();
    assert.equal(findNodes(stripCollapsed, (n) => n.props.testID === "mobile-project-overview-strip").length, 1);
    assert.equal(findNodes(stripCollapsed, (n) => n.props.testID === "mobile-project-bot-proxy-card").length, 0);

    // Expand strip -> shows proxy card
    const toggleBtn = findNodes(stripCollapsed, (n) => n.props.testID === "mobile-project-overview-toggle")[0];
    (toggleBtn!.props.onPress as () => void)();
    const stripExpanded = host.render(RenderStrip, { palette });
    assert.equal(findNodes(stripExpanded, (n) => n.props.testID === "mobile-project-bot-proxy-card").length, 1);
    const expandedText = collectText(stripExpanded);
    assert.equal(expandedText.includes("6 要素"), false, "must NOT show raw jargon '6 要素'");
    assert.equal(EMOJI_RE.test(expandedText), false);

    // keyboardWillShow auto-collapses expanded strip
    const willShowSet = kbListeners.get("keyboardWillShow");
    assert.ok(willShowSet && willShowSet.size > 0, "MobileProjectOverviewStrip must subscribe to keyboardWillShow");
    for (const cb of willShowSet) cb();
    const stripAfterKb = host.render(RenderStrip, { palette });
    assert.equal(findNodes(stripAfterKb, (n) => n.props.testID === "mobile-project-bot-proxy-card").length, 0, "keyboardWillShow must auto-collapse overview strip");

    // Direct MobileProjectBotProxyCard accept flow + recycle to new itemId
    host.reset();
    let submittedMode = "";
    const proxyTree = host.render(RenderProxy, {
      bot,
      item: itemA,
      palette,
      onReplySubmit: async (payload: { mode: string }) => {
        submittedMode = payload.mode;
        return { ...itemA, status: "working" };
      },
    });
    const acceptBtn = findNodes(proxyTree, (n) => n.props.testID === "mobile-proxy-accept-btn")[0];
    await (acceptBtn!.props.onPress as () => Promise<void>)();
    assert.equal(submittedMode, "accept_all");
    const afterAccept = host.render(RenderProxy, { bot, item: itemA, palette });
    assert.ok(collectText(afterAccept).includes("已采纳执行中"));

    // Recycle same cell to itemB with different alignment
    const itemB: ProjectItemRecord = { ...itemA, itemId: "item-b", title: "第二项对齐", status: "needs_you", alignment: { goal: "新目标" } };
    host.render(RenderProxy, { bot, item: itemB, palette });
    host.flushEffects();
    const recycledProxy = host.render(RenderProxy, { bot, item: itemB, palette });
    assert.ok(collectText(recycledProxy).includes("新目标"));
    assert.equal(collectText(recycledProxy).includes("6 要素"), false);
  });

  test("Md passes streaming prop to MobileMermaidBlock (double-buffering valid SVG) and skips LRU cache while streaming", () => {
    const RenderMd = Md as unknown as (props: Record<string, unknown>) => unknown;
    const style = mdStyles(makePalette(false), 1);

    for (const dark of [false, true]) {
      clearMobileMarkdownCaches();
      host.reset();
      host.setDark(dark);

      // Streaming unclosed mermaid fence -> auto-closed by closeStreamingMarkdown, renders SVG, skips LRU cache
      const streamingTree1 = host.render(RenderMd, {
        style,
        streaming: true,
        children: "```mermaid\nflowchart TD\n  A[Start] --> B[Done]",
      });
      host.flushEffects();
      assert.equal(getMobileMarkdownCacheStats().preparedEntries, 0, "streaming Md must skip prepared LRU cache");
      assert.ok(findNodes(streamingTree1, (n) => n.tag === "SvgXml").length >= 1, "valid streaming mermaid fence must render SVG");

      // Next streaming frame with transient broken mermaid syntax -> MobileMermaidBlock retains lastValid SVG while streaming=true!
      host.render(RenderMd, {
        style,
        streaming: true,
        children: "```mermaid\nflowchart TD\n  %%%invalid",
      });
      host.flushEffects();
      const streamingBrokenTree = host.render(RenderMd, {
        style,
        streaming: true,
        children: "```mermaid\nflowchart TD\n  %%%invalid",
      });
      assert.equal(getMobileMarkdownCacheStats().preparedEntries, 0, "streaming Md must still skip LRU cache");
      assert.ok(
        findNodes(streamingBrokenTree, (n) => n.tag === "SvgXml").length >= 1,
        "MobileMermaidBlock must double-buffer last valid SVG while streaming={true}",
      );

      // Finalized non-streaming Markdown populates LRU cache cleanly
      const finalTree = host.render(RenderMd, {
        style,
        streaming: false,
        children: "已完成 **加粗** 与 `code`",
      });
      assert.ok(getMobileMarkdownCacheStats().preparedEntries >= 1, "finalized Md must populate prepared LRU cache");
      assert.ok(collectText(finalTree).includes("已完成"));
    }
  });

  test("ChatView & Composer render real SSE/clearBoundary/recycling/scroll-safety and V3 model·effort pill without mic redirect", async () => {
    const RenderChat = ChatView as unknown as (props: Record<string, unknown>) => unknown;
    const RenderComposer = Composer as unknown as (props: Record<string, unknown>) => unknown;

    const baseAgent: Agent = {
      key: "dev1/hc:chat-1",
      deviceId: "dev1",
      localId: "chat-1",
      source: "hc",
      harness: "claude",
      status: "idle",
      isShell: false,
      model: "anthropic/claude-sonnet-5",
      thinkingLevel: "high",
      sessionKey: "claude:s-live-1",
      programPid: 101,
      updatedAt: 20_000,
    };

    useLive.setState({
      link: "online",
      devices: { dev1: { id: "dev1", name: "Mac Studio", kind: "host", online: true, createdAt: 1, lastSeenAt: 1 } },
      agents: { dev1: [baseAgent] },
    });
    useSettings.setState({ mobileUiV3: true, chatDisplayMode: "standard", textScale: 1 });
    usePending.setState({ byAgent: {} });
    useMobileQueue.getState().clearAgent(baseAgent.key);

    // (a) ChatView: live SSE `session` & `session_event`, `session_replace` clear + clearBoundaryRef, PeerMessageRow no manual key, FoldChip recycling, keyboard scroll safety
    subHandlers.length = 0;
    scrollLog.length = 0;
    kbState.keyboardOpen = false;
    queryState.data = { events: [], more: false, sessionKey: "claude:s-live-1" };
    queryState.isLoading = false;
    queryState.isFetching = false;
    queryState.isError = false;
    queryState.cache.clear();

    host.reset();
    host.setDark(false);
    const tree0 = host.render(RenderChat, { agent: baseAgent, active: true, bottomInset: 0 });
    host.flushEffects();

    const sub = subHandlers.find((s) => s.topic === "session");
    assert.ok(sub, "ChatView must subscribe to live session SSE stream");

    // Push BOTH `session` and `session_event` frames
    sub.onEvent({
      kind: "session",
      event: { id: "ev-1", session: "claude:s-live-1", ts: 30_000, pos: "1", kind: "user_message", text: "第一条消息" },
    });
    sub.onEvent({
      kind: "session_event",
      event: { id: "ev-2", session: "claude:s-live-1", ts: 31_000, pos: "2", kind: "assistant_message", text: "收到第一条消息" },
    });
    await new Promise((r) => setTimeout(r, 35));

    const liveTree = host.render(RenderChat, { agent: baseAgent, active: true, bottomInset: 0 });
    const liveText = collectText(liveTree);
    assert.ok(liveText.includes("第一条消息") && liveText.includes("收到第一条消息"), "ChatView must render both session and session_event live frames");

    // Verify FlashList renderItem returns PeerMessageRow WITHOUT manual key (FlashList v2 recycling)
    const flashNode = findNodes(liveTree, (n) => n.tag === "FlashList")[0];
    assert.ok(flashNode);
    const renderItem = flashNode.props.renderItem as (arg: { item: unknown; index: number }) => { key?: unknown };
    const peerItem: PeerRow & { type: "peer" } = {
      type: "peer",
      id: "peer-1",
      ts: 32_000,
      session: "claude:s-live-1",
      peer: {
        id: "p1",
        sender: { agent: "dev1/hc:chat-1" },
        isReply: false,
      },
      messages: [{ id: "pm-1", text: "协作消息" }],
    };
    const peerEl = renderItem({ item: peerItem, index: 0 });
    assert.equal(peerEl.key, undefined, "FlashList renderItem must NOT attach manual key prop to PeerMessageRow");

    // Verify FoldChip (system row) resets expanded state when FlashList recycles cell across item.id
    const sys1 = { type: "system", id: "sys-1", summary: "系统提示 A", text: "详细内容 ALPHA" };
    const sys2 = { type: "system", id: "sys-2", summary: "系统提示 B", text: "详细内容 BETA" };
    function RecycleProbe(props: { item: unknown }) {
      return renderItem({ item: props.item, index: 0 });
    }
    const probeTree1 = host.render(RecycleProbe as unknown as (p: Record<string, unknown>) => unknown, { item: sys1 });
    assert.equal(collectText(probeTree1).includes("详细内容 ALPHA"), false);
    const foldBtn = findNodes(probeTree1, (n) => n.tag === "Pressable")[0];
    (foldBtn!.props.onPress as () => void)();
    const probeOpen1 = host.render(RecycleProbe as unknown as (p: Record<string, unknown>) => unknown, { item: sys1 });
    assert.ok(collectText(probeOpen1).includes("详细内容 ALPHA"));

    host.render(RecycleProbe as unknown as (p: Record<string, unknown>) => unknown, { item: sys2 });
    host.flushEffects();
    const probeRecycled = host.render(RecycleProbe as unknown as (p: Record<string, unknown>) => unknown, { item: sys2 });
    assert.equal(collectText(probeRecycled).includes("详细内容 BETA"), false, "FoldChip must reset open=false when FlashList recycles to new item.id");

    // Verify session_replace (reason: "clear") clears list & clearBoundaryRef suppresses stale pre-clear events
    host.reset();
    subHandlers.length = 0;
    host.render(RenderChat, { agent: baseAgent, active: true, bottomInset: 0 });
    host.flushEffects();
    const sub2 = subHandlers.find((s) => s.topic === "session")!;
    sub2.onEvent({ kind: "session_replace", reason: "clear", boundaryTs: 50_000, events: [], sessionKey: "claude:s-live-2" });
    const clearedTree = host.render(RenderChat, { agent: baseAgent, active: true, bottomInset: 0 });
    assert.ok(collectText(clearedTree).includes("已开启新对话"));

    // Stale pre-clear event (ts: 10_000 < 50_000) MUST be dropped by clearBoundaryRef
    sub2.onEvent({
      kind: "session_event",
      event: { id: "stale-pre-clear", session: "claude:s-live-1", ts: 10_000, pos: "0", kind: "assistant_message", text: "陈旧幽灵消息" },
    });
    await new Promise((r) => setTimeout(r, 35));
    const afterStaleTree = host.render(RenderChat, { agent: baseAgent, active: true, bottomInset: 0 });
    assert.equal(collectText(afterStaleTree).includes("陈旧幽灵消息"), false, "clearBoundaryRef must drop stale pre-clear SSE events");

    // Keyboard open MUST NOT hijack scroll back to offset 0 when user scrolled away (!stick.current)
    scrollLog.length = 0;
    const fl2 = findNodes(afterStaleTree, (n) => n.tag === "FlashList")[0]!;
    (fl2.props.onScrollBeginDrag as () => void)();
    (fl2.props.onScroll as (e: unknown) => void)({
      nativeEvent: { contentOffset: { y: 240 }, layoutMeasurement: { height: 600 }, contentSize: { height: 1400 } },
    });
    (fl2.props.onScrollEndDrag as (e: unknown) => void)({
      nativeEvent: { contentOffset: { y: 240 }, layoutMeasurement: { height: 600 }, contentSize: { height: 1400 } },
    });
    kbState.keyboardOpen = true;
    host.render(RenderChat, { agent: baseAgent, active: true, bottomInset: 0 });
    host.flushEffects();
    assert.equal(scrollLog.length, 0, "opening keyboard while scrolled away (!stick.current) must NOT force scrollToOffset(0)");
    kbState.keyboardOpen = false;

    // Exited-to-shell banner stays intact and invokes onSwitchToTerminal
    host.reset();
    let switchCalled = 0;
    const exitedTree = host.render(RenderChat, {
      agent: { ...baseAgent, exitedToShell: true, sessionKey: undefined },
      active: true,
      bottomInset: 0,
      onSwitchToTerminal: () => { switchCalled += 1; },
    });
    assert.ok(collectText(exitedTree).includes("终端会话已退出，旧记录已清空"));
    const viewTermBtn = findNodes(exitedTree, (n) => n.tag === "Pressable" && n.props.accessibilityLabel === "查看终端")[0];
    assert.ok(viewTermBtn);
    (viewTermBtn.props.onPress as () => void)();
    assert.equal(switchCalled, 1);

    // (b) Composer (detail.tsx): V3 model·effort pill, MobileModelPickerSheet integration, zero misleading mic redirect
    for (const dark of [false, true]) {
      host.reset();
      host.setDark(dark);
      const compTree = host.render(RenderComposer, {
        agent: baseAgent,
        bottomInset: 0,
        mode: "chat",
      });
      const compText = collectText(compTree);
      assert.ok(compText.includes("claude-sonnet-5 · 高"), `expected V3 model·effort pill, got: ${compText}`);
      assert.equal(compText.includes("打开小羊语音助理"), false, "misleading mic redirect to /(tabs) must not exist in V3 composer");
      assert.equal(
        findNodes(compTree, (n) => n.props.accessibilityLabel === "打开小羊语音助理").length,
        0,
        "misleading mic button must be absent",
      );
      assert.equal(EMOJI_RE.test(compText), false);

      // Tap Model·Effort pill -> opens real MobileModelPickerSheet inside PocketSheet
      const modelPill = findNodes(
        compTree,
        (n) => n.tag === "Pressable" && typeof n.props.accessibilityLabel === "string" && n.props.accessibilityLabel.includes("模型与思考强度"),
      )[0];
      assert.ok(modelPill, "expected V3 Model·Effort pill button");
      (modelPill.props.onPress as () => void)();
      const pickerOpenTree = host.render(RenderComposer, { agent: baseAgent, bottomInset: 0, mode: "chat" });
      assert.equal(findNodes(pickerOpenTree, (n) => n.tag === "PocketSheet").length, 1, "tapping V3 model pill must open MobileModelPickerSheet");
      assert.ok(collectText(pickerOpenTree).includes("当前模型"));
    }
    host.reset();
  });
});
