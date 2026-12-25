/**
 * Permanent real-component rendering tests (Light & Dark themes, zero `.tsx` fs-grep) for Issue #116:
 * - `MobileAttachmentPreviewStrip`, `MobileQueuedAttachmentsSummary`, `MobileAttachPickerSheet`, `MobilePendingFileChips`
 * - `SendMark` upload progress bar & cancel button
 * - `TermKeyboard` Alt modifier, CSI u toggle, Shift+Enter & Ctrl+Enter
 * - `MobileCommandCard` structured `/session` fields, list items, raw toggle & interactive panel buttons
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

const HOST_KEY = "__hpIssue116UiHost__";
const FORGET_CALLS_KEY = "__hpIssue116ForgetCalls__";
const RPC_CALLS_KEY = "__hpIssue116UiRpcCalls__";
const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;

const host = createInteractiveReactHost();
(globalThis as Record<string, unknown>)[HOST_KEY] = host;
(globalThis as Record<string, unknown>)[FORGET_CALLS_KEY] = [] as Array<{ agentKey: string; ids: string[] }>;
(globalThis as Record<string, unknown>)[RPC_CALLS_KEY] = [] as Array<{ to: string; method: string; params: unknown }>;

installMobileTsxHooks({
  namespace: "hp-issue116-ui",
  resolveOverride(specifier) {
    if (specifier.endsWith("modules/pocket-native")) {
      return { url: "virtual-hp-issue116-ui:pocket-native", shortCircuit: true };
    }
    return null;
  },
  stubs: {
    react: createVirtualReactHostSource(HOST_KEY),
    "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    zustand: createVirtualZustandSource(),
    "zustand/middleware": createVirtualZustandMiddlewareSource(),
    "pocket-native": "export const PocketNative = null;",
    "@react-native-async-storage/async-storage": `
      const m = new Map();
      export default {
        async getItem(k) { return m.get(k) ?? null; },
        async setItem(k, v) { m.set(k, String(v)); },
        async removeItem(k) { m.delete(k); },
      };
    `,
    "react-native": `
      import { createElement } from "react";
      const makeHost = (tag) => function Host(props) { return createElement(tag, props, props?.children); };
      export const View = makeHost("View");
      export const ScrollView = makeHost("ScrollView");
      export const Pressable = makeHost("Pressable");
      export const Image = makeHost("Image");
      export const Modal = makeHost("Modal");
      export const Alert = { alert() {} };
      export const BackHandler = { addEventListener() { return { remove() {} }; } };
      export const PanResponder = { create: () => ({ panHandlers: {} }) };
      export const Platform = { OS: "android", Version: 35, select: (m) => m.android ?? m.default };
      export const AppState = { currentState: "active", addEventListener() { return { remove() {} }; } };
      export const Dimensions = { get: () => ({ width: 390, height: 844 }) };
      export const PixelRatio = { get: () => 3 };
      export const Linking = { openURL: async () => true, canOpenURL: async () => true };
    `,
    "react-native-paper": `
      import { createElement } from "react";
      export function Text(props) { return createElement("Text", props, props?.children); }
    `,
    "@expo/vector-icons": `
      import { createElement } from "react";
      export function MaterialCommunityIcons(props) { return createElement("MaterialCommunityIcons", props); }
    `,
    "expo-haptics": `export async function selectionAsync() {} export async function impactAsync() {}`,
    "expo-clipboard": `export async function setStringAsync() {}`,
    "expo-secure-store": `export async function getItemAsync() { return null; } export async function setItemAsync() {} export async function deleteItemAsync() {}`,
    "expo-constants": `export default { expoConfig: { version: "0.3.46-beta.16" }, nativeAppVersion: "0.3.46-beta.16" };`,
    "expo-router": `export const router = { push() {}, replace() {}, back() {} }; export function useFocusEffect() {} export function useIsFocused() { return true; } export function useLocalSearchParams() { return {}; }`,
    "expo-linking": `export function openURL() { return Promise.resolve(true); } export function addEventListener() { return { remove() {} }; } export function getInitialURL() { return null; }`,
    "react-native-reanimated": `
      import { createElement } from "react";
      export const FadeIn = { duration: () => ({}) };
      export const Easing = { bezier: () => (t) => t };
      export default { View: (props) => createElement("AnimatedView", props, props?.children) };
    `,
    "./pocket": `
      import { createElement } from "react";
      export function PocketActionSheet(props) {
        if (!props.visible) return null;
        return createElement("PocketActionSheet", props,
          (props.actions || []).map((a) =>
            createElement("Pressable", { key: a.key, accessibilityLabel: a.label, onPress: a.onPress, disabled: a.disabled },
              createElement("Text", null, a.label),
              a.sub ? createElement("Text", null, a.sub) : null,
            ),
          ),
        );
      }
      export function PocketButton(props) {
        return createElement("Pressable", { accessibilityRole: "button", onPress: props.onPress, disabled: props.disabled },
          createElement("Text", null, props.children),
        );
      }
    `,
    "./ui": `
      import { createElement } from "react";
      export function TypingDots(props) { return createElement("TypingDots", props); }
    `,
    "../lib/outbox": `
      export function forget(agentKey, ids) {
        globalThis.${FORGET_CALLS_KEY}.push({ agentKey, ids });
      }
      export async function resend() { return { ok: true }; }
      export const useCapturedCommands = {
        getState: () => ({
          dismiss() {},
          markPanelClosed() {},
        }),
      };
    `,
    "../lib/relay": `
      export async function call(to, method, params) {
        globalThis.${RPC_CALLS_KEY}.push({ to, method, params });
        return { ok: true };
      }
    `,
    "./relay": `
      export class RelayError extends Error {
        constructor(code, message, uncertain = false) { super(message); this.code = code; this.uncertain = uncertain; }
      }
      export async function call(to, method, params) {
        globalThis.${RPC_CALLS_KEY}.push({ to, method, params });
        return { ok: true };
      }
      export function getDirectEndpoint() { return null; }
      export function ensureDirectLinkNow() {}
    `,
    "./applog": `export function applog() {}`,
    "../theme/theme": `
      import { makePalette } from "${new URL("../src/theme/tokens.ts", import.meta.url).href}";
      export function usePalette() { return makePalette(globalThis.${HOST_KEY}.isDark()); }
    `,
  },
});

const {
  MobileAttachPickerSheet,
  MobileAttachmentPreviewStrip,
  MobilePendingFileChips,
  MobileQueuedAttachmentsSummary,
  fileAttachmentIcon,
  formatQueuedAttachmentBadge,
  formatQueuedAttachmentFallbackText,
} = await import("../src/components/MobileComposerAttachments.tsx");
const { SendMark } = await import("../src/components/outbox.tsx");
const { TermKeyboard } = await import("../src/components/TermKeyboard.tsx");
const { MobileCommandCard } = await import("../src/components/MobileCommandCard.tsx");
const { useSettings } = await import("../src/lib/store.ts");

describe("Issue #116 UI: Real component rendering in Light & Dark themes (zero emoji)", () => {
  test("MobileAttachmentPreviewStrip, MobileQueuedAttachmentsSummary & MobileAttachPickerSheet render mixed attachments and fire callbacks", () => {
    for (const dark of [false, true]) {
      host.setDark(dark);
      const removed: string[] = [];
      const previewed: number[] = [];
      const attachments = [
        {
          id: "img-1",
          kind: "image" as const,
          name: "shot.jpg",
          mime: "image/jpeg" as const,
          data: "AA==",
          width: 400,
          height: 300,
          bytes: 50_000,
        },
        {
          id: "file-1",
          kind: "file" as const,
          name: "architecture.pdf",
          mime: "application/pdf",
          data: "AA==",
          bytes: 204_800,
        },
        {
          id: "file-2",
          kind: "file" as const,
          name: "release-bundle.zip",
          mime: "application/zip",
          data: "",
          uri: "file:///cache/picked-files/release-bundle.zip",
          bytes: 12 * 1024 * 1024,
        },
      ];

      const stripTree = host.render(MobileAttachmentPreviewStrip, {
        attachments,
        padLeft: 12,
        padRight: 12,
        onRemove: (id: string) => removed.push(id),
        onPreviewImage: (_list: unknown, idx: number) => previewed.push(idx),
      });
      const stripText = collectText(stripTree);
      assert.ok(stripText.includes("architecture.pdf"));
      assert.ok(stripText.includes("release-bundle.zip"));
      assert.ok(stripText.includes("分片"), "large >5 MiB file chip must show chunked badge");
      assert.ok(stripText.includes("3/6"));
      assert.equal(EMOJI_RE.test(stripText), false, "attachment strip must remain emoji-free");

      const removeBtns = findNodes(
        stripTree,
        (n) => n.tag === "Pressable" && String(n.props.accessibilityLabel || "").includes("移除文件 architecture.pdf"),
      );
      assert.equal(removeBtns.length, 1);
      (removeBtns[0]!.props.onPress as () => void)();
      assert.deepEqual(removed, ["file-1"]);

      const previewBtns = findNodes(
        stripTree,
        (n) => n.tag === "Pressable" && String(n.props.accessibilityLabel || "").includes("预览要发送的第 1 张图片"),
      );
      assert.equal(previewBtns.length, 1);
      (previewBtns[0]!.props.onPress as () => void)();
      assert.deepEqual(previewed, [0]);

      // Queued summary for files-only and mixed
      const filesOnly = attachments.slice(1);
      assert.equal(formatQueuedAttachmentFallbackText(filesOnly), "（仅文件）");
      assert.equal(formatQueuedAttachmentBadge(filesOnly), "+2文件");
      assert.equal(formatQueuedAttachmentFallbackText(attachments), "（仅图片与文件）");
      assert.equal(formatQueuedAttachmentBadge(attachments), "+3附件");
      assert.equal(fileAttachmentIcon("report.pdf", "application/pdf"), "file-pdf-box");
      assert.equal(fileAttachmentIcon("app.tsx", "text/typescript"), "file-code-outline");
      assert.equal(fileAttachmentIcon("data.csv", "text/csv"), "file-table-outline");
      assert.equal(fileAttachmentIcon("bundle.zip", "application/zip"), "folder-zip-outline");

      const queuedTree = host.render(MobileQueuedAttachmentsSummary, {
        attachments: filesOnly,
        text: "",
        onPreviewImages: () => {},
      });
      assert.ok(collectText(queuedTree).includes("（仅文件）"));
      assert.ok(collectText(queuedTree).includes("+2文件"));

      // Pending bubble file chips
      const pendingChips = host.render(MobilePendingFileChips, {
        attachments: [
          { id: "file-1", kind: "file", name: "notes.md", mime: "text/markdown", bytes: 4096 },
        ],
      });
      assert.ok(collectText(pendingChips).includes("notes.md"));

      // Attach picker sheet
      let pickedImg = 0;
      let pickedFile = 0;
      const sheetTree = host.render(MobileAttachPickerSheet, {
        visible: true,
        count: 1,
        disabled: false,
        onDismiss: () => {},
        onPickImages: () => { pickedImg += 1; },
        onPickFiles: () => { pickedFile += 1; },
      });
      const sheetText = collectText(sheetTree);
      assert.ok(sheetText.includes("添加图片"));
      assert.ok(sheetText.includes("添加文件"));
      assert.equal(EMOJI_RE.test(sheetText), false);
      const addFileBtn = findNodes(sheetTree, (n) => n.tag === "Pressable" && n.props.accessibilityLabel === "添加文件")[0];
      assert.ok(addFileBtn);
      (addFileBtn.props.onPress as () => void)();
      assert.equal(pickedFile, 1);
      assert.equal(pickedImg, 0);
    }
  });

  test("SendMark renders live upload progress & cancel button and invokes forget() on cancel", () => {
    const forgetCalls = (globalThis as Record<string, unknown>)[FORGET_CALLS_KEY] as Array<{ agentKey: string; ids: string[] }>;
    forgetCalls.length = 0;

    const tree = host.render(SendMark, {
      agentKey: "dev1:a1",
      time: "12:00",
      send: {
        id: "pending-upload-1",
        text: "分析文档",
        ts: 1700000000000,
        state: "sending",
        uploadProgress: { pct: 64, fileName: "report.pdf", fileIndex: 1, fileCount: 1, mode: "direct" },
      },
    });
    const text = collectText(tree);
    assert.ok(text.includes("report.pdf"));
    assert.ok(text.includes("64%"));
    assert.ok(text.includes("直连"));
    assert.ok(text.includes("取消"));

    const cancelBtn = findNodes(tree, (n) => n.tag === "Pressable" && n.props.accessibilityLabel === "取消当前文件上传")[0];
    assert.ok(cancelBtn);
    (cancelBtn.props.onPress as () => void)();
    assert.deepEqual(forgetCalls, [{ agentKey: "dev1:a1", ids: ["pending-upload-1"] }]);
  });

  test("TermKeyboard renders Alt, Shift+Enter, Ctrl+Enter and CSI u toggle and emits exact byte sequences", () => {
    useSettings.setState({ termKittyKeys: true, termPadRow: 34 });
    const sent: string[] = [];
    const named: string[] = [];

    let tree = host.render(TermKeyboard, {
      onSend: (d: string) => sent.push(d),
      onNamedKey: (k: string) => named.push(k),
      onSystem: () => {},
      onClose: () => {},
    });
    const text = collectText(tree);
    assert.ok(text.includes("Alt"));
    assert.ok(text.includes("换行"));
    assert.ok(text.includes("^↵"));
    assert.ok(text.includes("CSI u"));
    assert.equal(EMOJI_RE.test(text), false);

    // Press Shift+Enter (CSI u enabled -> \x1b[13;2u) and Ctrl+Enter (\x1b[13;5u)
    const nlBtn = findNodes(tree, (n) => n.tag === "Pressable" && String(n.props.accessibilityLabel || "").includes("Shift+Enter"))[0]!;
    (nlBtn.props.onPress as () => void)();
    const ctrlEnterBtn = findNodes(tree, (n) => n.tag === "Pressable" && String(n.props.accessibilityLabel || "").includes("Ctrl+Enter"))[0]!;
    (ctrlEnterBtn.props.onPress as () => void)();
    assert.deepEqual(sent, ["\x1b[13;2u", "\x1b[13;5u"]);

    // Toggle CSI u off -> persisted in useSettings, Shift+Enter switches to legacy \x1b[27;2;13~
    const csiBtn = findNodes(tree, (n) => n.tag === "Pressable" && collectText([n]) === "CSI u")[0]!;
    (csiBtn.props.onPress as () => void)();
    assert.equal(useSettings.getState().termKittyKeys, false);

    tree = host.render(TermKeyboard, {
      onSend: (d: string) => sent.push(d),
      onNamedKey: (k: string) => named.push(k),
      onSystem: () => {},
      onClose: () => {},
    });
    const nlBtnLegacy = findNodes(tree, (n) => n.tag === "Pressable" && String(n.props.accessibilityLabel || "").includes("Shift+Enter"))[0]!;
    (nlBtnLegacy.props.onPress as () => void)();
    assert.equal(sent[sent.length - 1], "\x1b[27;2;13~");
  });

  test("MobileCommandCard renders structured /session metadata, interactive list controls & raw toggle", () => {
    const rpcCalls = (globalThis as Record<string, unknown>)[RPC_CALLS_KEY] as Array<{ to: string; method: string; params: unknown }>;
    rpcCalls.length = 0;

    const row = {
      type: "command_result" as const,
      id: "cmd-1",
      captureId: "cap-1",
      command: "/session",
      text: [
        "Session ID: sess_42",
        "Path: /workspace/demo",
        "▸ 1. Active Session · running",
        "2. Backup Session · idle",
      ].join("\n"),
      isError: false,
      panelState: "interactive_open" as const,
      ts: 1700000000000,
    };

    const tree = host.render(MobileCommandCard, {
      row,
      agentKey: "dev1:a1",
      deviceId: "dev1",
      onSwitchToTerminal: () => {},
    });
    const text = collectText(tree);
    assert.ok(text.includes("Session ID"));
    assert.ok(text.includes("sess_42"));
    assert.ok(text.includes("Active Session"));
    assert.ok(text.includes("当前"));
    assert.ok(text.includes("原文"));
    assert.ok(text.includes("上移"));
    assert.ok(text.includes("下移"));
    assert.ok(text.includes("确认"));
    assert.equal(EMOJI_RE.test(text), false);

    const downBtn = findNodes(tree, (n) => n.tag === "Pressable" && collectText([n]) === "下移")[0]!;
    (downBtn.props.onPress as () => void)();
    assert.equal(rpcCalls.length, 1);
    assert.equal(rpcCalls[0]!.method, "terminal.keys");
    assert.deepEqual(rpcCalls[0]!.params, { agent: "dev1:a1", keys: ["down"] });
  });
});
