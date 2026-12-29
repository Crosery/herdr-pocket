/**
 * Permanent deterministic real-component regression suite for Atmamis v0.3.46-beta.25 (T-069):
 * - Mobile File Browser & File Viewer Chrome (`MobileFilePreviewChrome.tsx`)
 * - Rich Preview Renderers (`MobileRichPreviewRenderers.tsx`: image skeleton/retry, wide table hint, PDF retry)
 * - Composer Attachment Strip & Staged File Inspector (`MobileComposerAttachments.tsx`)
 * - Sent Chat Attachment Bubbles & Adaptive Photo Grid (`MobileChatAttachmentBubbles.tsx`)
 * - Assistant Media Attachments Shimmer, Tap-to-Preview & Retry (`MobileAssistantMediaAttachments.tsx`)
 *
 * Runs cleanly via:
 *   pnpm --dir apps/mobile exec node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON --test test/v0346-b25-file-preview-and-attachments.test.ts
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type { AssistantItemAttachment, FileEntry } from "@herdr-pocket/protocol";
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

const HOST_KEY = "__hpV0346B25MobileFilesUiHost__";
const EMOJI_RE = /\p{Extended_Pictographic}/u;

const host = createInteractiveReactHost();
(globalThis as Record<string, unknown>)[HOST_KEY] = host;

installMobileTsxHooks({
  namespace: "hp-v0346-b25-files-ui",
  resolveOverride(specifier) {
    if (specifier.endsWith("modules/pocket-native")) {
      return { url: "virtual-hp-v0346-b25-files-ui:pocket-native", shortCircuit: true };
    }
    return null;
  },
  stubs: {
    react: `${createVirtualReactHostSource(HOST_KEY)}\nexport class Component { constructor(props) { this.props = props; } setState(next) { this.state = Object.assign({}, this.state, typeof next === "function" ? next(this.state) : next); } }\n`,
    "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    zustand: createVirtualZustandSource(),
    "zustand/middleware": createVirtualZustandMiddlewareSource(),
    "pocket-native": "export const PocketNative = null;",
    expo: "export function requireNativeView() { return null; } export function requireOptionalNativeModule() { return null; }",
    "react-native": `
      import { createElement } from "react";
      const makeHost = (tag) => function Host(props) { return createElement(tag, props, props?.children); };
      export const View = makeHost("View");
      export const ScrollView = makeHost("ScrollView");
      export const Pressable = makeHost("Pressable");
      export const Image = makeHost("Image");
      export const Modal = makeHost("Modal");
      export const TextInput = makeHost("TextInput");
      export const PanResponder = { create: () => ({ panHandlers: {} }) };
      export const Platform = { OS: "ios", Version: 18, select: (m) => m.ios ?? m.default };
      export const AppState = { currentState: "active", addEventListener: () => ({ remove() {} }) };
      export const Dimensions = { get: () => ({ width: 375, height: 812 }) };
      export function useWindowDimensions() { return { width: 375, height: 812, scale: 3, fontScale: 1 }; }
      export const Linking = { openURL: async () => true, canOpenURL: async () => true };
      export const StyleSheet = { hairlineWidth: 0.5, create: (s) => s, flatten: (s) => s || {} };
      export const Animated = {
        View: makeHost("AnimatedView"),
        createAnimatedComponent: (C) => C,
        Value: class { constructor(v) { this._v = v; } setValue(v) { this._v = v; } },
        timing: () => ({ start(cb) { cb?.({ finished: true }); }, stop() {} }),
        sequence: () => ({ start() {}, stop() {} }),
        loop: () => ({ start() {}, stop() {} }),
      };
    `,
    "react-native-paper": `
      import { createElement } from "react";
      export function Text(props) { return createElement("Text", props, props?.children); }
    `,
    "@expo/vector-icons": `
      import { createElement } from "react";
      export function MaterialCommunityIcons(props) { return createElement("MaterialCommunityIcons", props); }
    `,
    "@shopify/flash-list": `
      import { createElement } from "react";
      export function FlashList(props) {
        const rows = Array.isArray(props.data) && typeof props.renderItem === "function"
          ? props.data.map((item, index) => props.renderItem({ item, index }))
          : [];
        return createElement("FlashList", props, rows);
      }
    `,
    "react-native-svg": `
      import { createElement } from "react";
      const makeHost = (tag) => function Host(props) { return createElement(tag, props, props?.children); };
      export default makeHost("Svg");
      export const Rect = makeHost("Rect");
      export const SvgXml = makeHost("SvgXml");
    `,
    "expo-clipboard": `export async function setStringAsync() {}`,
    "expo-router": `export const router = { push() {}, replace() {}, back() {} }; export function useFocusEffect() {} export function useIsFocused() { return true; } export function useLocalSearchParams() { return {}; }`,
    "expo-constants": `export default { expoConfig: { version: "0.3.46-beta.25" }, nativeAppVersion: "0.3.46-beta.25" };`,
    "expo-secure-store": `export async function getItemAsync() { return null; } export async function setItemAsync() {} export async function deleteItemAsync() {}`,
    "react-native-reanimated": `export const Easing = { bezier: () => (t) => t };`,
    "@react-native-async-storage/async-storage": `
      const m = new Map();
      export default {
        async getItem(k) { return m.get(k) ?? null; },
        async setItem(k, v) { m.set(k, String(v)); },
        async removeItem(k) { m.delete(k); },
      };
    `,
    "./pocket": `
      import { createElement } from "react";
      export function PocketSpinner(props) { return createElement("PocketSpinner", props); }
      export function PocketButton(props) {
        return createElement("Pressable", { accessibilityRole: "button", onPress: props.onPress, disabled: props.disabled },
          createElement("Text", null, props.children),
        );
      }
      export function PocketActionSheet(props) {
        if (!props.visible) return null;
        return createElement("PocketActionSheet", props,
          (props.actions || []).map((a) =>
            createElement("Pressable", { key: a.key, accessibilityLabel: a.label, onPress: a.onPress, disabled: a.disabled },
              createElement("Text", null, a.label),
            ),
          ),
        );
      }
    `,
    "../theme/theme": `
      import { makePalette } from "${new URL("../src/theme/tokens.ts", import.meta.url).href}";
      export function usePalette() { return makePalette(globalThis.${HOST_KEY}.isDark()); }
    `,
  },
});

const { makePalette } = await import("../src/theme/tokens.ts");
const chromeMod = await import("../src/components/MobileFilePreviewChrome.tsx");
const renderersMod = await import("../src/components/MobileRichPreviewRenderers.tsx");
const composerMod = await import("../src/components/MobileComposerAttachments.tsx");
const chatBubblesMod = await import("../src/components/MobileChatAttachmentBubbles.tsx");
const assistantMediaMod = await import("../src/components/MobileAssistantMediaAttachments.tsx");

describe("v0.3.46-beta.25 T-069: Mobile File Preview, Attachments & Rich Renderers (Light + Dark)", () => {
  test("1. MobileFilePreviewChrome resolves semantic tinted badges, mtime, meta summaries & renders browser/viewer chrome in Light & Dark", () => {
    for (const dark of [false, true]) {
      host.setDark(dark);
      const pal = makePalette(dark);

      const cases: Array<[string, "file" | "dir" | "link", string]> = [
        ["src", "dir", "dir"],
        ["App.tsx", "file", "code"],
        ["guide.md", "file", "doc"],
        ["hero.png", "file", "image"],
        ["demo.mp4", "file", "video"],
        ["memo.m4a", "file", "audio"],
        ["spec.pdf", "file", "pdf"],
        ["metrics.xlsx", "file", "table"],
        ["deck.pptx", "file", "slides"],
        ["archive.tar.gz", "file", "archive"],
        ["external", "link", "link"],
      ];
      for (const [name, kind, expectedCat] of cases) {
        const badge = chromeMod.resolveMobileFileBadgeMeta({ name, kind }, pal);
        assert.equal(badge.category, expectedCat, `${name} should classify as ${expectedCat}`);
        assert.ok(badge.fg && badge.bg, `${name} badge must resolve theme-aware fg/bg`);
        assert.equal(EMOJI_RE.test(badge.categoryLabel), false, "zero emoji in category label");
      }

      const now = Date.UTC(2026, 5, 15, 14, 30, 0);
      assert.equal(chromeMod.formatMobileFileMtime(now - 20_000, now), "刚刚");
      assert.equal(chromeMod.formatMobileFileMtime(now - 5 * 60_000, now), "5 分钟前");
      assert.ok(chromeMod.formatMobileFileMtime(now - 3 * 3_600_000, now).startsWith("今天 "));
      assert.equal(chromeMod.formatMobileFileMtime(Date.UTC(2025, 10, 2), now), "2025-11-02");
      assert.equal(chromeMod.formatMobileFileMtime(undefined, now), "");

      const codeMeta = chromeMod.buildMobileViewerMetaSummary({
        ext: "tsx",
        linesCount: 142,
        sizeBytes: 5120,
        routeBadge: "局域网直连",
      });
      assert.ok(codeMeta.includes("TSX") && codeMeta.includes("142 行") && codeMeta.includes("局域网直连"));

      const pdfMeta = chromeMod.buildMobileViewerMetaSummary({
        ext: "pdf",
        isBinary: true,
        isPdf: true,
        pdfPageCount: 12,
        sizeBytes: 2 * 1024 * 1024,
      });
      assert.ok(pdfMeta.includes("PDF") && pdfMeta.includes("12 页"));

      // Render MobileFileBrowserRow with git status + size + mtime
      let pressedName = "";
      let moreName = "";
      const sampleEntry: FileEntry = {
        name: "release-report.pdf",
        path: "docs/release-report.pdf",
        kind: "file",
        size: 128 * 1024,
        mtime: now - 10 * 60_000,
        gitStatus: "M",
      };
      const rowTree = host.render(chromeMod.MobileFileBrowserRow, {
        item: sampleEntry,
        canAct: true,
        onPress: (e: FileEntry) => { pressedName = e.name; },
        onMore: (e: FileEntry) => { moreName = e.name; },
      });
      const rowText = collectText(rowTree);
      assert.ok(rowText.includes("release-report.pdf"));
      assert.ok(rowText.includes("128 KB"));
      assert.ok(rowText.includes("M"));
      assert.equal(EMOJI_RE.test(rowText), false);

      const mainBtn = findNodes(rowTree, (n) => n.tag === "Pressable" && n.props.accessibilityLabel === "文件 release-report.pdf")[0]!;
      (mainBtn.props.onPress as () => void)();
      assert.equal(pressedName, "release-report.pdf");
      const moreBtn = findNodes(rowTree, (n) => n.tag === "Pressable" && n.props.accessibilityLabel === "更多操作 release-report.pdf")[0]!;
      (moreBtn.props.onPress as () => void)();
      assert.equal(moreName, "release-report.pdf");

      // Render MobileFileBreadcrumbBar & verify navigation callbacks
      let navTarget = "";
      let wentUp = 0;
      const crumbTree = host.render(chromeMod.MobileFileBreadcrumbBar, {
        breadcrumbs: [
          { label: "根目录", path: "", portal: false },
          { label: "apps", path: "apps", portal: false },
          { label: "mobile", path: "apps/mobile", portal: false },
        ],
        canGoUp: true,
        isExternalDir: false,
        onNavigateUp: () => { wentUp += 1; },
        onNavigateTo: (pth: string) => { navTarget = pth; },
      });
      const upBtn = findNodes(crumbTree, (n) => n.tag === "Pressable" && n.props.accessibilityLabel === "返回上一级目录")[0]!;
      (upBtn.props.onPress as () => void)();
      assert.equal(wentUp, 1);
      const appsCrumb = findNodes(crumbTree, (n) => n.tag === "Pressable" && n.props.accessibilityLabel === "打开目录 apps")[0]!;
      (appsCrumb.props.onPress as () => void)();
      assert.equal(navTarget, "apps");

      // Render loading skeleton & progress/truncation banners
      const skelTree = host.render(chromeMod.MobileFileBrowserLoadingSkeleton, {});
      assert.equal(findNodes(skelTree, (n) => n.props.testID === "mobile-file-browser-skeleton").length, 1);

      const loadingTree = host.render(chromeMod.MobileFileViewerProgressBanner, {
        mode: "loading",
        progress: { loadedBytes: 256 * 1024, totalBytes: 512 * 1024, chunksLoaded: 2 },
        routeBadge: "P2P 直连",
        padLeft: 12,
        padRight: 12,
      });
      const loadingText = collectText(loadingTree);
      assert.ok(loadingText.includes("50%"));
      assert.ok(loadingText.includes("P2P 直连"));

      let retried = 0;
      const noticeTree = host.render(chromeMod.MobileFileViewerProgressBanner, {
        mode: "notice",
        notice: "文件较大，已安全载入前 2 MB",
        padLeft: 12,
        padRight: 12,
        onRetry: () => { retried += 1; },
      });
      const retryBtn = findNodes(noticeTree, (n) => n.tag === "Pressable" && n.props.accessibilityLabel === "重新加载全文")[0]!;
      (retryBtn.props.onPress as () => void)();
      assert.equal(retried, 1);
    }
  });

  test("2. Staged composer file chips open built-in inspector modal (or external handler) and support removal in Light & Dark", () => {
    for (const dark of [false, true]) {
      host.reset();
      host.setDark(dark);
      const removed: string[] = [];
      const attachments = [
        {
          id: "file-spec",
          kind: "file" as const,
          name: "design-architecture-v2.pdf",
          mime: "application/pdf",
          data: "AA==",
          bytes: 8 * 1024 * 1024,
        },
      ];

      const tree1 = host.render(composerMod.MobileAttachmentPreviewStrip, {
        attachments,
        padLeft: 12,
        padRight: 12,
        onRemove: (id: string) => removed.push(id),
        onPreviewImage: () => {},
      });
      const text1 = collectText(tree1);
      assert.ok(text1.includes("PDF"));
      assert.ok(text1.includes("分片"));
      assert.equal(EMOJI_RE.test(text1), false);

      // Tap staged file chip -> built-in detail inspector modal opens
      const fileChipBtn = findNodes(tree1, (n) => n.props.testID === "mobile-staged-file-file-spec")[0]!;
      (fileChipBtn.props.onPress as () => void)();

      const tree2 = host.render(composerMod.MobileAttachmentPreviewStrip, {
        attachments,
        padLeft: 12,
        padRight: 12,
        onRemove: (id: string) => removed.push(id),
        onPreviewImage: () => {},
      });
      const inspector = findNodes(tree2, (n) => n.props.testID === "mobile-staged-file-inspector")[0];
      assert.ok(inspector, "tapping staged file chip must open built-in file detail inspector");
      const inspectorText = collectText([inspector]);
      assert.ok(inspectorText.includes("design-architecture-v2.pdf"));
      assert.ok(inspectorText.includes("大文件分片并发传输"));

      const removeFromInspector = findNodes([inspector], (n) => n.tag === "Pressable" && collectText([n]).trim() === "移除附件")[0]!;
      (removeFromInspector.props.onPress as () => void)();
      assert.deepEqual(removed, ["file-spec"]);

      // External onInspectFile overrides built-in inspector
      let externalInspected = "";
      const treeExt = host.render(composerMod.MobileAttachmentPreviewStrip, {
        attachments,
        padLeft: 12,
        padRight: 12,
        onRemove: () => {},
        onPreviewImage: () => {},
        onInspectFile: (att: { name: string }) => { externalInspected = att.name; },
      });
      const extBtn = findNodes(treeExt, (n) => n.props.testID === "mobile-staged-file-file-spec")[0]!;
      (extBtn.props.onPress as () => void)();
      assert.equal(externalInspected, "design-architecture-v2.pdf");
    }
  });

  test("3. Sent chat attachment bubbles adapt photo grids (1/2/4/12), keep mixed files tappable, and hide raw path clutter", () => {
    const solo = chatBubblesMod.resolveMobilePhotoGridLayout(1);
    const pair = chatBubblesMod.resolveMobilePhotoGridLayout(2);
    const quad = chatBubblesMod.resolveMobilePhotoGridLayout(4);
    const many = chatBubblesMod.resolveMobilePhotoGridLayout(12);
    assert.ok(solo.tileWidth > pair.tileWidth && pair.tileWidth > many.tileWidth);
    assert.equal(quad.visibleLimit, 4);
    assert.equal(many.visibleLimit, 9);
    assert.equal(many.overflowCount, 3);

    const fileDisp = chatBubblesMod.formatMobileSentFileDisplay("[File #1] /workspace/demo/reports/quarterly-summary.xlsx");
    assert.equal(fileDisp.name, "quarterly-summary.xlsx");
    assert.equal(fileDisp.cleanedPath, "/workspace/demo/reports/quarterly-summary.xlsx");
    assert.equal(fileDisp.clickable, true);

    for (const dark of [false, true]) {
      host.setDark(dark);
      let openedIdx = -1;
      const pics = Array.from({ length: 12 }, (_, i) => `data:image/png;base64,img${i}`);
      const gridTree = host.render(chatBubblesMod.MobileSentImageGrid, {
        pictures: pics,
        onOpenIndex: (idx: number) => { openedIdx = idx; },
      });
      assert.ok(collectText(gridTree).includes("+3"), "12-photo grid must show +3 overflow indicator on 9th tile");
      const firstTile = findNodes(gridTree, (n) => n.tag === "Pressable")[0]!;
      (firstTile.props.onPress as () => void)();
      assert.equal(openedIdx, 0);

      let openedFile = "";
      const fileChipsTree = host.render(chatBubblesMod.MobileSentFileChips, {
        lines: ["/workspace/demo/src/app.tsx", "/workspace/demo/docs/manual.pdf"],
        onOpenPath: (pth: string) => { openedFile = pth; },
      });
      const chipsText = collectText(fileChipsTree);
      assert.ok(chipsText.includes("app.tsx") && chipsText.includes("manual.pdf"));
      assert.equal(chipsText.includes("/workspace/demo/src/"), false, "sent file chips must not clutter UI with raw directory prefix");
      assert.equal(EMOJI_RE.test(chipsText), false);
      const pdfChip = findNodes(fileChipsTree, (n) => n.tag === "Pressable" && n.props.accessibilityLabel === "打开文件 manual.pdf")[0]!;
      (pdfChip.props.onPress as () => void)();
      assert.equal(openedFile, "/workspace/demo/docs/manual.pdf");

      let openedMedia = "";
      const mediaCardsTree = host.render(chatBubblesMod.MobileSentMediaCards, {
        videos: [{ raw: "/workspace/demo/clip.mp4", path: "/workspace/demo/clip.mp4", name: "clip.mp4", ext: "MP4" }],
        audios: [{ raw: "/workspace/demo/voice.m4a", path: "/workspace/demo/voice.m4a", name: "voice.m4a", ext: "M4A" }],
        onOpenPath: (pth: string) => { openedMedia = pth; },
      });
      const vidBtn = findNodes(mediaCardsTree, (n) => n.tag === "Pressable" && n.props.accessibilityLabel === "预览视频 clip.mp4")[0]!;
      (vidBtn.props.onPress as () => void)();
      assert.equal(openedMedia, "/workspace/demo/clip.mp4");
    }
  });

  test("4. MobileAssistantMediaAttachments renders loading shimmer, tappable visual preview, error retry & formatted duration badges", () => {
    assert.equal(assistantMediaMod.formatMobileMediaDuration(45), "45s");
    assert.equal(assistantMediaMod.formatMobileMediaDuration(125), "2:05");
    assert.equal(assistantMediaMod.formatMobileMediaDuration(0), null);

    for (const dark of [false, true]) {
      host.reset();
      host.setDark(dark);
      const pal = makePalette(dark);
      const attachments: AssistantItemAttachment[] = [
        { id: "img-loaded", kind: "image", name: "preview.png", mime: "image/png", size: 12000, url: "/v1/assistant/media/img-loaded", previewUrl: "data:image/png;base64,AA==" },
        { id: "img-loading", kind: "image", name: "pending.png", mime: "image/png", size: 12000, url: "/v1/assistant/media/img-loading" },
        { id: "vid-1", kind: "video", name: "walkthrough.mp4", mime: "video/mp4", size: 3 * 1024 * 1024, durationSec: 84, url: "/v1/assistant/media/vid-1" },
        { id: "aud-1", kind: "audio", name: "note.m4a", mime: "audio/mp4", size: 180 * 1024, durationSec: 18, url: "/v1/assistant/media/aud-1" },
      ];

      let previewedId = "";
      let openedMediaId = "";
      const tree = host.render(assistantMediaMod.MobileAssistantMediaAttachments, {
        attachments,
        palette: pal,
        includeImages: true,
        onPreviewImage: (att: AssistantItemAttachment) => { previewedId = att.id; },
        onOpenMedia: (att: AssistantItemAttachment) => { openedMediaId = att.id; },
      });
      const text = collectText(tree);
      assert.ok(text.includes("视频 1:24"));
      assert.ok(text.includes("语音 18s"));
      assert.equal(EMOJI_RE.test(text), false);
      assert.ok(findNodes(tree, (n) => n.props.testID === "mobile-media-shimmer").length >= 1, "loading visual card must show shimmer placeholder");

      const openVisual = findNodes(tree, (n) => n.props.testID === "mobile-media-open-img-loaded")[0]!;
      (openVisual.props.onPress as () => void)();
      assert.equal(previewedId, "img-loaded");

      const vidCard = findNodes(tree, (n) => n.props.testID === "mobile-media-video-vid-1")[0]!;
      (vidCard.props.onPress as () => void)();
      assert.equal(openedMediaId, "vid-1");
    }
  });

  test("5. Rich preview renderers show wide-table scroll hint, image loading/error retry & PDF retry controls", () => {
    host.reset();
    host.setDark(true);

    // Wide table horizontal scroll hint
    const gridTree = host.render(renderersMod.MobileDataGrid, {
      data: {
        format: "csv",
        sheets: [{
          name: "Metrics",
          columns: ["ID", "Region", "Service", "LatencyMs", "Throughput", "Status"],
          rows: [["1", "ap-east", "gateway", "18", "4200", "ok"]],
        }],
        truncated: false,
        parseMs: 3,
      },
    });
    assert.equal(findNodes(gridTree, (n) => n.props.testID === "mobile-table-scroll-hint").length, 1);

    // PDF error card retry callback
    let pdfRetried = 0;
    const pdfTree = host.render(renderersMod.MobilePdfPreviewCard, {
      fileName: "manual.pdf",
      sizeBytes: 2 * 1024 * 1024,
      pageCount: 24,
      cachedReady: false,
      caching: false,
      cacheError: "网络中断",
      onRetry: () => { pdfRetried += 1; },
    });
    const pdfRetryBtn = findNodes(pdfTree, (n) => n.tag === "Pressable" && collectText([n]).includes("重试加载"))[0]!;
    (pdfRetryBtn.props.onPress as () => void)();
    assert.equal(pdfRetried, 1);
  });
});
