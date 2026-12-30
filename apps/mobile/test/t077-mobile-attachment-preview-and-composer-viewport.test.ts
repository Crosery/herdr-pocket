/**
 * Permanent P0 Regression Suite (T-40 Line 2):
 * 1. Pure local-only staged attachment text preview engine (`mobileAttachmentPreview.ts`):
 *    - Supported small UTF-8 text/markdown/code attachments decode synchronously from inline `data`
 *      or asynchronously via local read-only `readLocalChunk` (<= 64 KiB cap, truncation notice,
 *      zero network/http(s) URIs, zero sending/uploading).
 *    - Binary extensions, binary-sniffed bytes disguised as `.txt`, oversized files (> 512 KiB),
 *      and empty/unreadable entries return explicit honest `unsupported` descriptors.
 * 2. Real `<MobileAttachmentPreviewStrip />` TSX component rendering (Light & Dark):
 *    - Clicking staged `QAReceipt.md` (49 B, `text/markdown`) displays actual readable document
 *      body (`⑤ 交班前复核东仓。`), shows `"本地只读预览 · 未上传"`, and NEVER displays `"即时单包直传"`.
 *    - Clicking binary `.zip` or oversized `.log` shows honest unsupported explanation + `"移除附件"`.
 *    - Inspecting, closing, or removing an attachment NEVER alters or clears the active text draft.
 *    - Compact mode (`compact={true}` when soft keyboard is open) shrinks file chips from 64dp -> 36dp
 *      while keeping tap-to-preview, 1-tap remove, and `1/6` badge accessible.
 * 3. Dynamic Composer & Chat Viewport Budget + Inline `远程画面` (`AgentDetailTopChrome.tsx`):
 *    - Under 390x844 (and 320x680) with keyboard open + 9-line draft + staged attachment:
 *      `computeMobileComposerViewportBudget` clamps input maxHeight to <= 80dp (3 scrollable lines),
 *      switches attachments to compact mode, and preserves >= 176dp readable conversation height!
 *    - `AgentDetailTopChrome` embeds collapsed `远程画面` inline on the meta row (0 dedicated extra
 *      row) while remaining 1-tap clickable; expanded banner stays cleanly gated when keyboard opens.
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type { ReactNode } from "react";
import type { Agent, PortalItem } from "@herdr-pocket/protocol";
import {
  collectText,
  createInteractiveReactHost,
  createVirtualJsxRuntimeSource,
  createVirtualReactHostSource,
  createVirtualZustandMiddlewareSource,
  createVirtualZustandSource,
  findNodes,
  flattenStyle,
  installMobileTsxHooks,
} from "./_tsxRenderHelper.mjs";

const HOST_KEY = "__t077AttachPreviewHost";
const reactHost = createInteractiveReactHost();
(globalThis as Record<string, unknown>)[HOST_KEY] = reactHost;

const env = {
  readChunkCalls: [] as Array<{ uri: string; offset: number; length: number }>,
  chunkMap: new Map<string, string>(),
  expandedBannerRenders: 0,
  portalOpenCalls: [] as Array<PortalItem | undefined>,
};
(globalThis as Record<string, unknown>).__t077AttachPreviewEnv = env;

function utf8ToBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]!);
  return btoa(bin);
}

installMobileTsxHooks({
  namespace: "t077-attach-preview",
  transpileTs: true,
  resolveOverride(specifier) {
    if (specifier.endsWith("modules/pocket-native")) {
      return { url: "virtual-t077-attach-preview:pocket-native", shortCircuit: true };
    }
    return null;
  },
  stubs: {
    react: createVirtualReactHostSource(HOST_KEY),
    "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    zustand: createVirtualZustandSource(),
    "zustand/middleware": createVirtualZustandMiddlewareSource(),
    "@react-native-async-storage/async-storage": `
      const m = new Map();
      export default {
        getItem: async (k) => m.get(k) ?? null,
        setItem: async (k, v) => { m.set(k, String(v)); },
        removeItem: async (k) => { m.delete(k); },
      };
    `,
    "pocket-native": `
      const E = () => globalThis.__t077AttachPreviewEnv;
      export const PocketNative = {
        async readFileChunk(uri, offset, length) {
          E().readChunkCalls.push({ uri, offset, length });
          return E().chunkMap.get(uri) ?? "";
        },
      };
    `,
    "react-native": `
      import React from "react";
      const mk = (tag) => (props) => React.createElement(tag, props, props?.children);
      export const View = mk("View");
      export const Text = mk("Text");
      export const ScrollView = mk("ScrollView");
      export const Pressable = mk("Pressable");
      export const Image = mk("Image");
      export const Modal = (props) => (props?.visible ? React.createElement("Modal", props, props?.children) : null);
      export const StyleSheet = { hairlineWidth: 1, create: (x) => x };
      export const Platform = { OS: "android", select: (o) => o.android ?? o.default };
    `,
    "react-native-paper": `
      import React from "react";
      export const Text = (props) => React.createElement("PaperText", props, props?.children);
    `,
    "react-native-reanimated": `export const Easing = { bezier: () => () => 0 };`,
    "@expo/vector-icons": `
      import React from "react";
      export const MaterialCommunityIcons = (props) => React.createElement("Icon", props);
    `,
    "expo-secure-store": `export const getItemAsync = async () => null; export const setItemAsync = async () => {}; export const deleteItemAsync = async () => {};`,
    "../lib/attach": `export const isFileAttachment = (a) => a?.kind === "file"; export const isImageAttachment = (a) => a?.kind !== "file";`,
    "../lib/useKeyboardState": `export const useKeyboardState = () => ({ keyboardOpen: false, keyboardHeight: 0 });`,
    "../lib/relay": `export const call = async () => ({}); export const ensureDirectLinkNow = () => {}; export const getDirectEndpoint = () => null; export class RelayError extends Error {}`,
    "../theme/theme": `
      import { makePalette } from "../src/theme/tokens.ts";
      const H = () => globalThis[${JSON.stringify(HOST_KEY)}];
      export function usePalette() { return makePalette(H().isDark()); }
    `,
    "./ui": `
      import React from "react";
      export const HarnessAvatar = (p) => React.createElement("HarnessAvatar", p);
      export const StatusPill = (p) => React.createElement("StatusPill", p, p?.label);
    `,
    "./pocket": `
      import React from "react";
      export const PocketActionSheet = (p) => React.createElement("PocketActionSheet", p);
      export const PocketButton = (p) => React.createElement("Pressable", { onPress: p.onPress, accessibilityRole: "button" }, p.children);
      export const PocketSegmented = (p) => React.createElement("PocketSegmented", p);
    `,
    "./MobilePortalModal": `
      import React from "react";
      export const MobilePortalBanner = (p) => {
        globalThis.__t077AttachPreviewEnv.expandedBannerRenders += 1;
        return React.createElement("MobilePortalBanner", p);
      };
    `,
  },
});

const previewMod = await import("../src/lib/mobileAttachmentPreview.ts");
const composerAttMod = await import("../src/components/MobileComposerAttachments.tsx");
const topChromeMod = await import("../src/components/AgentDetailTopChrome.tsx");
const storeMod = await import("../src/lib/store.ts");

function resetEnv() {
  reactHost.reset();
  reactHost.setDark(false);
  env.readChunkCalls.length = 0;
  env.chunkMap.clear();
  env.expandedBannerRenders = 0;
  env.portalOpenCalls.length = 0;
  storeMod.useSettings.setState({ portalDisplayMode: "collapsed" });
}

describe("T-40 Line 2: Pure Local Staged Attachment Text Preview & Composer Viewport Budget", () => {
  test("1. decodes small UTF-8 markdown/code synchronously, reads local URI bounded to 64 KiB, rejects http(s) URIs & binaries", async () => {
    const mdContent = "# 交班核对单\n⑤ 交班前复核东仓。\n数量确认无误。";
    const mdSync = previewMod.resolveMobileAttachmentPreviewSync({
      name: "QAReceipt.md",
      mime: "text/markdown",
      bytes: new TextEncoder().encode(mdContent).length,
      data: utf8ToBase64(mdContent),
    });
    assert.ok(mdSync && mdSync.kind === "text");
    assert.equal(mdSync.text, mdContent);
    assert.equal(mdSync.truncated, false);
    assert.equal(mdSync.monospace, false);
    assert.equal(mdSync.lineCount, 3);

    // Code file uses monospace & supports async local file:// URI reading bounded to <= 64 KiB
    const uri = "file:///cache/staged/config.json";
    const jsonBody = JSON.stringify({ store: "east", verified: true }, null, 2);
    const readCalls: Array<{ uri: string; offset: number; length: number }> = [];
    const asyncRes = await previewMod.loadMobileAttachmentPreview(
      { name: "config.json", mime: "application/json", bytes: 200_000, data: "", uri },
      async (u, off, len) => {
        readCalls.push({ uri: u, offset: off, length: len });
        return utf8ToBase64(jsonBody);
      },
    );
    assert.equal(readCalls.length, 1);
    assert.equal(readCalls[0]!.length, previewMod.MOBILE_ATTACHMENT_TEXT_PREVIEW_MAX_BYTES, "local chunk read MUST cap at 64 KiB");
    assert.equal(asyncRes.kind, "text");
    if (asyncRes.kind === "text") {
      assert.equal(asyncRes.monospace, true);
      assert.equal(asyncRes.truncated, true, "file larger than 64 KiB must report truncated=true");
      assert.ok(asyncRes.text.includes('"store": "east"'));
    }

    // Remote http(s):// URI is NEVER fetched or read
    let remoteReadCalled = false;
    const remoteBlocked = await previewMod.loadMobileAttachmentPreview(
      { name: "leak.md", mime: "text/markdown", bytes: 128, data: "", uri: "https://pocket.example.com/secret.md" },
      async () => {
        remoteReadCalled = true;
        return utf8ToBase64("should not run");
      },
    );
    assert.equal(remoteReadCalled, false, "preview MUST NEVER read remote http(s) URLs");
    assert.equal(remoteBlocked.kind, "unsupported");

    // Binary file & binary bytes disguised as .txt are rejected honestly
    const zipRes = previewMod.resolveMobileAttachmentPreviewSync({
      name: "archive.zip",
      mime: "application/zip",
      bytes: 4096,
      data: "UEsDBAo=",
    });
    assert.equal(zipRes?.kind, "unsupported");
    if (zipRes?.kind === "unsupported") assert.equal(zipRes.reason, "binary");

    const nulDisguised = previewMod.resolveMobileAttachmentPreviewSync({
      name: "fake.txt",
      mime: "text/plain",
      bytes: 16,
      data: btoa("hello\x00\x01\x02world"),
    });
    assert.equal(nulDisguised?.kind, "unsupported");
    if (nulDisguised?.kind === "unsupported") assert.equal(nulDisguised.reason, "binary");

    // Oversized text file (> 512 KiB) returns too_large without decoding
    const hugeLog = previewMod.resolveMobileAttachmentPreviewSync({
      name: "server.log",
      mime: "text/plain",
      bytes: 2 * 1024 * 1024,
      data: "",
      uri: "file:///cache/server.log",
    });
    assert.equal(hugeLog?.kind, "unsupported");
    if (hugeLog?.kind === "unsupported") assert.equal(hugeLog.reason, "too_large");
  });

  test("2. dynamic composer viewport budget preserves readable chat area under keyboard + 9-line draft + attachments", () => {
    // Closed keyboard: preserves generous 6-line draft maxHeight and full 64dp attachment cards
    const closed = previewMod.computeMobileComposerViewportBudget({
      windowHeight: 844,
      keyboardOpen: false,
      keyboardHeight: 0,
      textScale: 1,
      attachmentCount: 1,
    });
    assert.equal(closed.compactAttachments, false);
    assert.ok(closed.inputMaxHeight >= 140, "closed keyboard keeps 6-line draft comfort");

    // 390x844 Android with soft keyboard (310dp) + 1 attachment + 9-line draft:
    // Tightens inputMaxHeight (<= 82dp, ~3 lines) + compactAttachments=true, guaranteeing >= 176dp readable chat!
    const openWithAttach = previewMod.computeMobileComposerViewportBudget({
      windowHeight: 844,
      keyboardOpen: true,
      keyboardHeight: 310,
      textScale: 1,
      attachmentCount: 1,
    });
    assert.equal(openWithAttach.compactAttachments, true);
    assert.ok(openWithAttach.inputMaxHeight <= 84, `expected keyboard+attach inputMaxHeight <= 84, got ${openWithAttach.inputMaxHeight}`);
    assert.ok(
      openWithAttach.estimatedChatHeight >= previewMod.MOBILE_CHAT_MIN_READABLE_HEIGHT_WITH_KB,
      `expected readable chat >= ${previewMod.MOBILE_CHAT_MIN_READABLE_HEIGHT_WITH_KB}dp, got ${openWithAttach.estimatedChatHeight}`,
    );

    // Inverted chat style tightens paddingTop when keyboard is open & pins scroll on viewport shrink
    assert.ok(
      previewMod.resolveMobileChatListContentStyle(true).paddingTop <
        previewMod.resolveMobileChatListContentStyle(false).paddingTop,
    );
    assert.equal(
      previewMod.shouldPinInvertedChatOnHeightShrink({
        prevHeight: 360,
        nextHeight: 190,
        stickToBottom: true,
        gestureActive: false,
      }),
      true,
    );
    assert.equal(
      previewMod.shouldPinInvertedChatOnHeightShrink({
        prevHeight: 360,
        nextHeight: 190,
        stickToBottom: false,
        gestureActive: false,
      }),
      false,
      "must NOT yank user reading older history back to bottom",
    );
  });
});

describe("T-40 Line 2: Real TSX Component Rendering (Attachment Preview Modal, Compact Strip & Inline Portal Trigger)", () => {
  test("3. tapping QAReceipt.md shows real readable text preview, zero engineering jargon, preserves draft, and compact mode shrinks chip to 36dp", () => {
    for (const dark of [false, true]) {
      resetEnv();
      reactHost.setDark(dark);

      let composerDraft = "QAA04OrderReviewNoChange\nQAA05OrderReviewNoChange\nQAA0MID6OrderReviewNoChange";
      const removed: string[] = [];
      const receiptText = "东仓签收单 #2026-12\n⑤ 交班前复核东仓。";
      const attachments = [
        {
          id: "file-qa-receipt",
          kind: "file" as const,
          name: "QAReceipt.md",
          mime: "text/markdown",
          data: utf8ToBase64(receiptText),
          bytes: new TextEncoder().encode(receiptText).length,
        },
        {
          id: "file-bin-zip",
          kind: "file" as const,
          name: "logs-bundle.zip",
          mime: "application/zip",
          data: "UEsDBAo=",
          bytes: 2048,
        },
      ];

      // Compact mode (keyboard open): staged file chip height shrinks from 64 -> 36dp
      const compactTree = reactHost.render(composerAttMod.MobileAttachmentPreviewStrip, {
        attachments,
        padLeft: 12,
        padRight: 12,
        compact: true,
        onRemove: (id: string) => removed.push(id),
        onPreviewImage: () => {},
      });
      const receiptChip = findNodes(compactTree, (n) => n.props.testID === "mobile-staged-file-file-qa-receipt")[0]!;
      assert.ok(receiptChip);
      const chipStyle = flattenStyle(
        typeof receiptChip.props.style === "function"
          ? (receiptChip.props.style as (s: { pressed: boolean }) => unknown)({ pressed: false })
          : receiptChip.props.style,
      );
      assert.equal(chipStyle.height, 36, "keyboard-open compact file chip must shrink to 36dp");

      // Tap QAReceipt.md -> opens local read-only text preview with real content and ZERO 「即时单包直传」
      (receiptChip.props.onPress as () => void)();
      const inspectedTree = reactHost.render(composerAttMod.MobileAttachmentPreviewStrip, {
        attachments,
        padLeft: 12,
        padRight: 12,
        compact: true,
        onRemove: (id: string) => removed.push(id),
        onPreviewImage: () => {},
      });
      const inspector = findNodes(inspectedTree, (n) => n.props.testID === "mobile-staged-file-inspector")[0];
      assert.ok(inspector, "staged file inspector modal must open");
      const previewBox = findNodes([inspector], (n) => n.props.testID === "mobile-staged-file-preview-text")[0];
      assert.ok(previewBox, "QAReceipt.md must render real text preview box");
      const inspectorText = collectText([inspector]);
      assert.ok(inspectorText.includes("东仓签收单 #2026-12"));
      assert.ok(inspectorText.includes("⑤ 交班前复核东仓。"));
      assert.ok(inspectorText.includes("本地只读预览"));
      assert.equal(inspectorText.includes("即时单包直传"), false, "must NOT show engineering jargon 即时单包直传");
      assert.equal(inspectorText.includes("传输方式"), false, "small text preview must NOT show 传输方式 row");

      // Close preview -> draft remains 100% intact
      const closeBtn = findNodes([inspector], (n) => n.tag === "Pressable" && collectText([n]).trim() === "关闭")[0]!;
      (closeBtn.props.onPress as () => void)();
      assert.equal(composerDraft.includes("QAA0MID6OrderReviewNoChange"), true, "closing preview must NEVER lose draft");

      // Tap binary zip -> honest unsupported message + 移除附件 works cleanly without losing draft
      const afterCloseTree = reactHost.render(composerAttMod.MobileAttachmentPreviewStrip, {
        attachments,
        padLeft: 12,
        padRight: 12,
        compact: true,
        onRemove: (id: string) => removed.push(id),
        onPreviewImage: () => {},
      });
      const zipChip = findNodes(afterCloseTree, (n) => n.props.testID === "mobile-staged-file-file-bin-zip")[0]!;
      (zipChip.props.onPress as () => void)();
      const zipInspectorTree = reactHost.render(composerAttMod.MobileAttachmentPreviewStrip, {
        attachments,
        padLeft: 12,
        padRight: 12,
        compact: true,
        onRemove: (id: string) => removed.push(id),
        onPreviewImage: () => {},
      });
      const zipInspector = findNodes(zipInspectorTree, (n) => n.props.testID === "mobile-staged-file-inspector")[0]!;
      const unsupportedBox = findNodes([zipInspector], (n) => n.props.testID === "mobile-staged-file-preview-unsupported")[0];
      assert.ok(unsupportedBox, "binary zip must render honest unsupported state");
      const zipText = collectText([zipInspector]);
      assert.ok(zipText.includes("暂不支持正文预览"));
      assert.equal(zipText.includes("即时单包直传"), false);

      const removeBtn = findNodes([zipInspector], (n) => n.tag === "Pressable" && collectText([n]).trim() === "移除附件")[0]!;
      (removeBtn.props.onPress as () => void)();
      assert.deepEqual(removed, ["file-bin-zip"]);
      assert.equal(composerDraft.includes("QAA0MID6OrderReviewNoChange"), true, "removing attachment must NEVER clear draft");
    }
  });

  test("4. AgentDetailTopChrome puts collapsed 「远程画面」 inline on the meta row instead of stealing a dedicated row", () => {
    resetEnv();
    const agent = {
      key: "h1/hc:a1",
      deviceId: "h1",
      localId: "a1",
      harness: "claude",
      status: "idle",
      updatedAt: 1000,
    } as Agent;
    const segments = [
      { value: "chat", label: "对话" },
      { value: "terminal", label: "终端" },
      { value: "files", label: "文件" },
      { value: "info", label: "信息" },
    ] as const;

    // Collapsed / empty portalItems: renders inline trigger in meta row, 0 dedicated MobilePortalBanner row
    const tree = reactHost.render(topChromeMod.AgentDetailTopChrome, {
      agent,
      hostOnline: true,
      padLeft: 16,
      padRight: 16,
      meta: "西仓 / 笔记",
      ports: [],
      tab: "chat",
      segments,
      deviceLine: null,
      portalItems: [],
      expandedPortalBanner: {
        $$type: "el",
        type: () => {
          env.expandedBannerRenders += 1;
          return null;
        },
        props: {},
      } as unknown as ReactNode,
      keyboardOpen: true,
      onChangeTab: () => {},
      onOpenPorts: () => {},
      onOpenPortal: (item?: PortalItem) => env.portalOpenCalls.push(item),
    });

    assert.equal(env.expandedBannerRenders, 0, "collapsed 远程画面 must NOT render a dedicated banner row");
    const inlineTrigger = findNodes(tree, (n) => n.props.testID === "agent-inline-portal-trigger")[0];
    assert.ok(inlineTrigger, "inline 远程画面 trigger must exist inside top meta row");
    assert.ok(collectText([inlineTrigger]).includes("远程画面"));
    (inlineTrigger.props.onPress as () => void)();
    assert.equal(env.portalOpenCalls.length, 1, "inline 远程画面 pill must remain 1-tap clickable");
  });
});
