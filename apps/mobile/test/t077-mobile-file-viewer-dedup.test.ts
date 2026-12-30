/**
 * Behavioral & Compiled-JSX Regression Suite for T-40 Track 1 + P0-1 + P0-2:
 * 1. Deduplicated Mobile File Viewer Header & Toolbar (strictly 1x file meta, 1x Edit in view mode,
 *    1x Save in edit mode, 1x Read-Only badge when read-only, unambiguous close `×` vs `← 退出编辑`).
 * 2. Full-Screen `<Modal>` Android/iOS soft-keyboard avoidance (shrinks editor container above IME
 *    top Y without altering editor font size, restores cleanly on hide).
 * 3. Slow-save `NEXT` draft preservation + in-flight save close/exit protection.
 * 4. Safe `409` Conflict Resolution Sheet:
 *    - Primary safe default is 「返回继续编辑（保留草稿）」（0 reads, 0 writes）, NEVER force overwrite;
 *    - Read-only disk comparison loads latest disk text without mutating draft or `expectedMtime`,
 *      with 1-tap 「复制当前草稿」 backup;
 *    - Destructive reload & force overwrite both require explicit step-2 confirmation and execute
 *      strictly once under single-flight locking.
 *
 * Strictly compiled JSX execution via `_tsxRenderHelper.mjs` — zero `.tsx` source regex/grep.
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type { Agent } from "@herdr-pocket/protocol";
import {
  collectText,
  createInteractiveReactHost,
  createVirtualJsxRuntimeSource,
  createVirtualReactHostSource,
  createVirtualZustandSource,
  findNodes,
  installMobileTsxHooks,
} from "./_tsxRenderHelper.mjs";

const HOST_KEY = "__HP_T077_FILE_VIEWER_HOST__";
const ENV_KEY = "__HP_T077_FILE_VIEWER_ENV__";
const host = createInteractiveReactHost();

type KbHandler = (e?: { endCoordinates?: { height?: number; screenY?: number } }) => void;

const env = {
  platform: "android",
  windowHeight: 844,
  screenHeight: 844,
  bottomInset: 24,
  topInset: 44,
  kbListeners: new Map<string, Set<KbHandler>>(),
  clipboardLog: [] as string[],
  rpcLog: [] as Array<{ method: string; params: Record<string, unknown> }>,
  rpcHandler: null as null | ((method: string, params: Record<string, unknown>) => Promise<unknown>),
  hostOffline: false,
};

function emitKb(event: string, payload?: { endCoordinates?: { height?: number; screenY?: number } }) {
  const set = env.kbListeners.get(event);
  if (!set) return;
  for (const fn of [...set]) fn(payload);
}

const g = globalThis as Record<string, unknown>;
g[HOST_KEY] = host;
g[ENV_KEY] = env;
const NS = "hp-t077-file-viewer";

installMobileTsxHooks({
  namespace: NS,
  resolveOverride(specifier) {
    if (specifier === "@shopify/flash-list") return { url: `virtual-${NS}:flash-list`, shortCircuit: true };
    if (specifier === "expo-clipboard") return { url: `virtual-${NS}:clipboard`, shortCircuit: true };
    if (specifier === "../../modules/pocket-native") return { url: `virtual-${NS}:pocket-native`, shortCircuit: true };
    if (specifier === "../lib/relay") return { url: `virtual-${NS}:relay`, shortCircuit: true };
    if (specifier === "../lib/auth") return { url: `virtual-${NS}:auth`, shortCircuit: true };
    if (specifier === "../lib/session") return { url: `virtual-${NS}:session`, shortCircuit: true };
    if (specifier === "../lib/store" || specifier === "../src/lib/store") return { url: `virtual-${NS}:store`, shortCircuit: true };
    if (specifier === "../theme/theme") return { url: `virtual-${NS}:theme`, shortCircuit: true };
    if (specifier === "./md") return { url: `virtual-${NS}:md`, shortCircuit: true };
    if (specifier === "./DocumentImage") return { url: `virtual-${NS}:doc-image`, shortCircuit: true };
    if (specifier === "./MobileLightboxModal") return { url: `virtual-${NS}:lightbox`, shortCircuit: true };
    if (specifier === "./MobileRichPreviewRenderers") return { url: `virtual-${NS}:rich`, shortCircuit: true };
    if (specifier === "./pocket") return { url: `virtual-${NS}:pocket`, shortCircuit: true };
    if (specifier === "./ui") return { url: `virtual-${NS}:ui`, shortCircuit: true };
    if (specifier === "../lib/mediaReadQueue") return { url: `virtual-${NS}:media-queue`, shortCircuit: true };
    if (specifier === "../lib/mobileRtcFileBridge.ts" || specifier === "../lib/mobileRtcFileBridge") {
      return { url: `virtual-${NS}:rtc-bridge`, shortCircuit: true };
    }
    return null;
  },
  stubs: {
    react: createVirtualReactHostSource(HOST_KEY),
    "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    zustand: createVirtualZustandSource(),
    "react-native": `
      import { createElement } from "react";
      const env = globalThis[${JSON.stringify(ENV_KEY)}];
      const mk = (tag) => function Host(props) { return createElement(tag, props, props?.children); };
      export const View = mk("View");
      export const Modal = function Modal(props) { return props?.visible === false ? null : createElement("Modal", props, props?.children); };
      export const ScrollView = mk("ScrollView");
      export const Pressable = mk("Pressable");
      export const TextInput = mk("TextInput");
      export const RefreshControl = mk("RefreshControl");
      export const Image = mk("Image");
      export const Text = mk("Text");
      export const Linking = { openURL: async () => true };
      export const Platform = { get OS() { return env.platform; } };
      export const Dimensions = {
        get(kind) {
          return { width: 390, height: kind === "screen" ? env.screenHeight : env.windowHeight };
        },
      };
      export const Keyboard = {
        addListener(ev, cb) {
          let set = env.kbListeners.get(ev);
          if (!set) { set = new Set(); env.kbListeners.set(ev, set); }
          set.add(cb);
          return { remove() { set.delete(cb); } };
        },
        dismiss() {},
      };
      export const StyleSheet = { hairlineWidth: 1, absoluteFill: {}, create: (s) => s };
      export function useWindowDimensions() { return { width: 390, height: env.windowHeight }; }
    `,
    "react-native-paper": `import { createElement } from "react"; export function Text(props) { return createElement("Text", props, props?.children); }`,
    "react-native-reanimated": `export const Easing = { bezier: () => (t) => t }; export default {};`,
    "react-native-safe-area-context": `
      const env = globalThis[${JSON.stringify(ENV_KEY)}];
      export function useSafeAreaInsets() { return { top: env.topInset, bottom: env.bottomInset, left: 0, right: 0 }; }
    `,
    "@expo/vector-icons": `import { createElement } from "react"; export function MaterialCommunityIcons(props) { return createElement("MaterialCommunityIcons", props); }`,
    "flash-list": `import { createElement } from "react"; export function FlashList(props) { return createElement("FlashList", props); }`,
    clipboard: `
      const env = globalThis[${JSON.stringify(ENV_KEY)}];
      export async function setStringAsync(text) { env.clipboardLog.push(String(text)); }
    `,
    "pocket-native": `export const PocketNative = null;`,
    relay: `
      const env = globalThis[${JSON.stringify(ENV_KEY)}];
      export async function call(_dev, method, params) {
        env.rpcLog.push({ method, params: { ...(params ?? {}) } });
        if (env.rpcHandler) return await env.rpcHandler(method, params ?? {});
        return {};
      }
      export async function ensureDirectLinkNow() { return null; }
      export function getDirectEndpoint() { return null; }
    `,
    auth: `export async function loadToken() { return "tok_test"; }`,
    session: `
      export function friendlyError(e) { return e instanceof Error ? e.message : String(e ?? "error"); }
      export default {
        createMobileFilePreviewTrace() { return new Proxy({}, { get: () => () => {} }); },
        formatMobilePreviewRouteBadge(r) { return r === "http-p2p" ? "局域网直连" : "中继读取"; },
      };
    `,
    store: `
      const env = globalThis[${JSON.stringify(ENV_KEY)}];
      export function useLive(sel) {
        return sel({ devices: { dev_1: { online: !env.hostOffline } } });
      }
      export function useSettings(sel) {
        return sel({ textScale: 1, server: "https://pocket.example.com" });
      }
    `,
    theme: `
      import { makePalette } from "../src/theme/tokens.ts";
      export function usePalette() { return makePalette(globalThis[${JSON.stringify(HOST_KEY)}].isDark()); }
    `,
    md: `
      import { createElement } from "react";
      export const MdImageContext = { Provider: ({ children }) => children };
      export function Md(props) { return createElement("Md", props, props?.children); }
    `,
    "doc-image": `
      import { createElement } from "react";
      export function DocumentImage(props) { return createElement("DocumentImage", props); }
      export function useHtmlImageResolver() { return async () => null; }
    `,
    lightbox: `export function MobileLightboxModal() { return null; }`,
    rich: `
      export const MobileDataGrid = () => null;
      export const MobileDocViewer = () => null;
      export const MobileHtmlPreviewView = () => null;
      export const MobileInteractiveImageStage = () => null;
      export const MobilePdfPreviewCard = () => null;
      export const MobileSlideViewer = () => null;
      export const MobileSvgViewer = () => null;
    `,
    pocket: `
      import { createElement } from "react";
      export function PocketActionSheet() { return null; }
      export function PocketButton(props) { return createElement("PocketButton", props, props?.children); }
      export function PocketDialog(props) {
        if (!props?.visible) return null;
        return createElement("PocketDialog", { testID: "pocket-dialog", title: props.title }, [
          createElement("Text", null, props.title),
          createElement("Text", null, props.body),
          ...(props.actions ?? []).map((a, i) => createElement("Pressable", { key: i, onPress: a.onPress, accessibilityLabel: a.label }, createElement("Text", null, a.label))),
        ]);
      }
      export function PocketSpinner() { return null; }
    `,
    ui: `
      import { createElement } from "react";
      export function EmptyState(props) { return createElement("EmptyState", props); }
      export function PocketToast(props) {
        return props?.visible ? createElement("PocketToast", { testID: "mobile-file-toast" }, createElement("Text", null, props.message)) : null;
      }
    `,
    "media-queue": `
      export function makeMobileDirSwrKey() { return "k"; }
      export const sharedMobileDirSwrCache = { get() { return undefined; }, set() {}, delete() {}, invalidateWorkspacePath() {} };
      export async function withMobileFolderPriority(_d, fn) { return await fn(); }
    `,
    "rtc-bridge": `
      export async function downloadMobileBinaryPreviewWithRtcOrRelay() { throw new Error("unused"); }
      export async function downloadMobileMediaCacheWithRtcOrRelay() { throw new Error("unused"); }
    `,
  },
});

const {
  MOBILE_EDITOR_CARET_BREATHING_DP,
  MOBILE_EDITOR_MIN_VISIBLE_HEIGHT_DP,
  computeMobileEditorKeyboardBottomInset,
  createInitialFileConflictState,
  reduceFileConflictState,
  resolveMobileFileViewerChromePlan,
  summarizeConflictDiff,
} = await import("../src/lib/mobileFileEditorState.ts");
const { MobileFileViewerModal } = await import("../src/components/MobileFileViewer.tsx");
const { MobileFileViewerEditBar, MobileFileViewerHeader } = await import("../src/components/MobileFilePreviewChrome.tsx");

const SAMPLE_MD = [
  "# 西仓交接表",
  "",
  "**收货数**：2 件，等门店补单。",
  "",
  "| 收货点 | 货品 | 合计 | 状态 | 确认人 |",
  "|---|---|---:|---|---|",
  "| 门口 | 测试用纸 | 6 | 已到 | 测试员 |",
  "",
  "- [ ] 记得带蓝笔去现场。",
  "",
  "图例：",
  "",
  "![签收凭证](proof.png)",
  "",
  "[查看明细](memo.txt)",
  "",
  "最后一行：西仓·下班前交接。",
  "结尾备注。",
].join("\n");

const SAMPLE_AGENT = {
  key: "dev_1:ag_1",
  deviceId: "dev_1",
  localId: "ag_1",
  name: "Repo Agent",
  cwd: "/workspace/demo",
  status: "idle",
} as unknown as Agent;

const SAMPLE_TARGET = {
  path: "README.md",
  displayName: "README.md",
  dirPath: "",
  isAbsolute: false,
};

const utf8Len = (s: string) => new TextEncoder().encode(s).byteLength;

async function flush(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) {
    host.flushEffects();
    await new Promise((r) => setTimeout(r, 0));
  }
}

function renderViewer(props: Record<string, unknown>) {
  const tree = host.render(MobileFileViewerModal as unknown as (p: Record<string, unknown>) => unknown, props);
  host.flushEffects();
  return tree;
}

function resetEnv(dark = false) {
  env.platform = "android";
  env.windowHeight = 844;
  env.screenHeight = 844;
  env.bottomInset = 24;
  env.topInset = 44;
  env.kbListeners.clear();
  env.clipboardLog.length = 0;
  env.rpcLog.length = 0;
  env.rpcHandler = null;
  env.hostOffline = false;
  host.reset();
  host.setDark(dark);
}

describe("T-40 Mobile File Viewer Pure Invariants (Chrome Plan, IME Keyboard Inset & 409 Conflict Reducer)", () => {
  test("chrome plan forbids toolbar meta pill & toolbar primary action across view/edit/readonly states", () => {
    const viewPlan = resolveMobileFileViewerChromePlan({
      editing: false, dirty: false, saving: false, canEdit: true,
      hasReadOnlyReason: false, isImage: false, isMedia: false, isBinary: false,
    });
    assert.equal(viewPlan.headerPrimaryAction, "edit");
    assert.equal(viewPlan.showHeaderSearch, true);
    assert.equal(viewPlan.showToolbarMetaPill, false);
    assert.equal(viewPlan.showToolbarPrimaryAction, false);
    assert.equal(viewPlan.editBar.visible, false);

    const editClean = resolveMobileFileViewerChromePlan({
      editing: true, dirty: false, saving: false, canEdit: true,
      hasReadOnlyReason: false, isImage: false, isMedia: false, isBinary: false,
    });
    assert.equal(editClean.headerPrimaryAction, "save");
    assert.equal(editClean.showHeaderSearch, false);
    assert.equal(editClean.showToolbarMetaPill, false);
    assert.equal(editClean.showToolbarPrimaryAction, false);
    assert.equal(editClean.editBar.visible, true);
    assert.equal(editClean.editBar.exitLabel, "退出编辑");

    const editSaving = resolveMobileFileViewerChromePlan({
      editing: true, dirty: true, saving: true, canEdit: true,
      hasReadOnlyReason: false, isImage: false, isMedia: false, isBinary: false,
    });
    assert.equal(editSaving.closeDisabled, true);
    assert.equal(editSaving.editBar.exitDisabled, true);
    assert.equal(editSaving.editBar.exitLabel, "放弃修改");
  });

  test("keyboard inset lifts Android fullScreen Modal editor strictly above IME top Y without shrinking font size", () => {
    // Reproduces AVD file-edit-end-hidden.png (844dp tall screen, IME top at 545dp, height 299dp, nav 24dp)
    const shown = computeMobileEditorKeyboardBottomInset({
      platform: "android",
      keyboardVisible: true,
      keyboardHeight: 299,
      keyboardScreenY: 545,
      windowHeight: 844,
      screenHeight: 844,
      bottomInset: 24,
      containerBottomY: 820,
      containerHeight: 672,
      insideFullScreenModal: true,
    });
    assert.equal(shown.containerPaddingBottom, 275);
    assert.equal(shown.visibleBottomY, 545);
    assert.equal(shown.inputInnerPaddingBottom, MOBILE_EDITOR_CARET_BREATHING_DP);

    // Already resized by OS adjustResize or split-screen top half (containerBottomY <= keyboardScreenY) -> 0 padding (no double gap!)
    const alreadyCleared = computeMobileEditorKeyboardBottomInset({
      platform: "android",
      keyboardVisible: true,
      keyboardHeight: 299,
      keyboardScreenY: 545,
      windowHeight: 844,
      screenHeight: 844,
      bottomInset: 24,
      containerBottomY: 545,
      containerHeight: 397,
      insideFullScreenModal: true,
    });
    assert.equal(alreadyCleared.containerPaddingBottom, 0, "must NOT double-pad when container already sits above IME");
    assert.equal(alreadyCleared.visibleBottomY, 545);

    // Fallback without screenY produces identical lift
    const fallback = computeMobileEditorKeyboardBottomInset({
      platform: "android",
      keyboardVisible: true,
      keyboardHeight: 299,
      windowHeight: 844,
      screenHeight: 844,
      bottomInset: 24,
      insideFullScreenModal: true,
    });
    assert.equal(fallback.containerPaddingBottom, 275);

    // Hidden restores to 0
    const hidden = computeMobileEditorKeyboardBottomInset({
      platform: "android",
      keyboardVisible: false,
      keyboardHeight: 0,
      windowHeight: 844,
      screenHeight: 844,
      bottomInset: 24,
    });
    assert.equal(hidden.containerPaddingBottom, 0);
    assert.equal(hidden.inputInnerPaddingBottom, 0);

    // Tiny screen clamps padding so visible editor stays >= MOBILE_EDITOR_MIN_VISIBLE_HEIGHT_DP
    const tiny = computeMobileEditorKeyboardBottomInset({
      platform: "android",
      keyboardVisible: true,
      keyboardHeight: 420,
      keyboardScreenY: 200,
      windowHeight: 560,
      screenHeight: 560,
      bottomInset: 16,
      containerBottomY: 544,
      containerHeight: 400,
    });
    assert.equal(400 - tiny.containerPaddingBottom, MOBILE_EDITOR_MIN_VISIBLE_HEIGHT_DP);
  });

  test("409 conflict reducer guards read-only peek, step-2 confirmation, and single-flight commit lock", () => {
    let st = createInitialFileConflictState();
    st = reduceFileConflictState(st, { type: "OPEN" });
    assert.equal(st.open, true);
    assert.equal(st.phase, "overview");
    assert.equal(st.activeTab, "draft");

    st = reduceFileConflictState(st, { type: "REMOTE_FETCH_START" });
    assert.equal(st.remoteLoading, true);
    st = reduceFileConflictState(st, { type: "REMOTE_FETCH_SUCCESS", text: "A\nOTHER", mtime: 3000, size: 7 });
    assert.equal(st.remoteText, "A\nOTHER");
    assert.equal(st.phase, "overview");

    const diff = summarizeConflictDiff("A\nMINE", st.remoteText);
    assert.equal(diff?.identical, false);
    assert.equal(diff?.firstDiffLine, 2);

    st = reduceFileConflictState(st, { type: "REQUEST_FORCE_OVERWRITE" });
    assert.equal(st.phase, "confirm_force_overwrite");
    st = reduceFileConflictState(st, { type: "COMMIT_START", kind: "overwrite" });
    assert.equal(st.committing, "overwrite");
    // Cannot close or go back while commit is in flight
    assert.equal(reduceFileConflictState(st, { type: "CLOSE" }).open, true);
    assert.equal(reduceFileConflictState(st, { type: "BACK_TO_OVERVIEW" }).phase, "confirm_force_overwrite");
  });
});

describe("T-40 Compiled <MobileFileViewerModal /> — Dedup, IME Avoidance, Slow-Save NEXT & Safe 409 Conflict", () => {
  test("View mode & Edit mode render strictly 1x meta, 1x Edit / 1x Save, and unambiguous close vs exit-edit across Light & Dark", async () => {
    for (const dark of [false, true]) {
      resetEnv(dark);
      let dismissCount = 0;
      let folderCount = 0;
      env.rpcHandler = async (method) => {
        if (method === "files.read") {
          return {
            path: "README.md",
            text: SAMPLE_MD,
            size: utf8Len(SAMPLE_MD),
            bytes: utf8Len(SAMPLE_MD),
            mtime: 1000,
            binary: false,
            truncated: false,
            kind: "text",
          };
        }
        return {};
      };

      const props = {
        visible: true,
        agent: SAMPLE_AGENT,
        target: SAMPLE_TARGET,
        onDismiss: () => { dismissCount += 1; },
        onOpenFolder: () => { folderCount += 1; },
      };

      renderViewer(props);
      await flush();
      let tree = renderViewer(props);

      // 1. View Mode: strictly 1x meta (`18 行`), strictly 1x `编辑`, 0 duplicate toolbar meta/edit!
      const viewText = collectText(tree);
      assert.equal(viewText.match(/18 行/g)?.length ?? 0, 1, `dark=${dark}: view mode must render line count strictly ONCE`);
      assert.equal(viewText.match(/MD\s*·/g)?.length ?? 0, 1, `dark=${dark}: view mode must render MD format badge strictly ONCE`);
      assert.equal(findNodes(tree, (n) => n.tag === "Pressable" && collectText([n]).trim() === "编辑").length, 1, `dark=${dark}: strictly ONE 编辑 button`);
      assert.equal(findNodes(tree, (n) => n.props.testID === "mobile-file-viewer-toolbar").length, 1);
      assert.equal(findNodes(tree, (n) => n.props.testID === "mobile-file-viewer-header-search-btn").length, 1);
      assert.equal(findNodes(tree, (n) => n.tag === "Pressable" && n.props.accessibilityLabel === "源码").length, 1);
      assert.equal(findNodes(tree, (n) => n.tag === "Pressable" && n.props.accessibilityLabel === "复制路径").length, 1);

      // Verify folder callback works
      (findNodes(tree, (n) => n.tag === "Pressable" && n.props.accessibilityLabel === "所在目录")[0]!.props.onPress as () => void)();
      assert.equal(folderCount, 1);

      // 2. Tap 编辑 -> Edit Mode: strictly 1x meta (`18 行`), strictly 1x `保存`, unambiguous `退出编辑`!
      (findNodes(tree, (n) => n.props.testID === "mobile-file-viewer-header-edit-btn")[0]!.props.onPress as () => void)();
      tree = renderViewer(props);

      const editText = collectText(tree);
      assert.equal(editText.match(/18 行/g)?.length ?? 0, 1, `dark=${dark}: edit mode must render line count strictly ONCE`);
      assert.equal(editText.match(/MD\s*·/g)?.length ?? 0, 1, `dark=${dark}: edit mode must render MD format badge strictly ONCE`);
      assert.equal(findNodes(tree, (n) => n.tag === "Pressable" && collectText([n]).trim() === "保存").length, 1, `dark=${dark}: strictly ONE 保存 button`);
      assert.equal(findNodes(tree, (n) => n.props.testID === "mobile-file-viewer-edit-bar").length, 1);
      assert.equal(findNodes(tree, (n) => n.props.testID === "mobile-file-viewer-toolbar").length, 0);

      // Tap `退出编辑` -> returns to preview WITHOUT dismissing modal
      (findNodes(tree, (n) => n.props.testID === "mobile-file-viewer-exit-edit-btn")[0]!.props.onPress as () => void)();
      tree = renderViewer(props);
      assert.equal(dismissCount, 0, "退出编辑 must NOT dismiss the file viewer");
      assert.equal(findNodes(tree, (n) => n.props.testID === "mobile-file-viewer-header-edit-btn").length, 1);

      // Tap top-left `×` -> dismisses modal
      (findNodes(tree, (n) => n.props.testID === "mobile-file-viewer-close-btn")[0]!.props.onPress as () => void)();
      assert.equal(dismissCount, 1, "top-left × must close the file viewer");
    }

    // Shared Chrome components also match parity
    const headerTree = host.render(MobileFileViewerHeader as unknown as (p: Record<string, unknown>) => unknown, {
      displayName: "README.md", path: "README.md", metaSummary: "MD · 391 B · 18 行",
      editing: true, dirty: true, saving: true, canEdit: true, readOnlyReason: null,
      lineRangeTag: null, showSearchBtn: false, searchOpen: false, padLeft: 12, padRight: 12,
      onClose: () => {}, onSave: () => {}, onStartEdit: () => {}, onReadOnlyPress: () => {}, onToggleSearch: () => {},
    });
    assert.equal(findNodes(headerTree, (n) => n.props.testID === "mobile-file-viewer-close-btn")[0]!.props.disabled, true);
    const barTree = host.render(MobileFileViewerEditBar as unknown as (p: Record<string, unknown>) => unknown, {
      dirty: true, saving: false, padLeft: 12, padRight: 12, onExitEdit: () => {},
    });
    assert.ok(collectText(barTree).includes("放弃修改"));
  });

  test("Read-only mode renders strictly 1x header 只读 pill + inline strip (0 duplicate toolbar 只读 chip)", async () => {
    resetEnv(false);
    env.hostOffline = true;
    env.rpcHandler = async (method) =>
      method === "files.read"
        ? { path: "README.md", text: SAMPLE_MD, size: 391, bytes: 391, mtime: 1000, binary: false, truncated: false, kind: "text" }
        : {};
    const props = { visible: true, agent: SAMPLE_AGENT, target: SAMPLE_TARGET, onDismiss: () => {} };
    renderViewer(props);
    await flush();
    const tree = renderViewer(props);

    assert.equal(findNodes(tree, (n) => n.props.testID === "mobile-file-viewer-header-readonly-btn").length, 1);
    const toolbar = findNodes(tree, (n) => n.props.testID === "mobile-file-viewer-toolbar")[0]!;
    assert.equal(collectText([toolbar]).includes("只读"), false, "toolbar must NOT duplicate 只读 badge");
  });

  test("P0-1: Android IME keyboardDidShow lifts editor container above keyboard without altering editor fontSize", async () => {
    resetEnv(false);
    env.rpcHandler = async (method) =>
      method === "files.read"
        ? { path: "README.md", text: SAMPLE_MD, size: 391, bytes: 391, mtime: 1000, binary: false, truncated: false, kind: "text" }
        : {};
    const props = { visible: true, agent: SAMPLE_AGENT, target: SAMPLE_TARGET, onDismiss: () => {} };
    renderViewer(props);
    await flush();
    let tree = renderViewer(props);

    // Enter edit mode
    (findNodes(tree, (n) => n.props.testID === "mobile-file-viewer-header-edit-btn")[0]!.props.onPress as () => void)();
    tree = renderViewer(props);

    const beforeContainer = findNodes(tree, (n) => n.props.testID === "mobile-file-editor-container")[0]!;
    const beforeInput = findNodes(tree, (n) => n.props.testID === "mobile-file-editor-input")[0]!;
    const beforeFontSize = (beforeInput.props.style as Record<string, unknown>).fontSize;
    assert.equal((beforeContainer.props.style as Record<string, unknown>).paddingBottom, 0);
    assert.equal(beforeInput.props.scrollEnabled, true);

    // Emit Android Gboard show (same geometry as AVD file-edit-end-hidden.png)
    emitKb("keyboardDidShow", { endCoordinates: { height: 299, screenY: 545 } });
    tree = renderViewer(props);
    const shownContainer = findNodes(tree, (n) => n.props.testID === "mobile-file-editor-container")[0]!;
    const shownInput = findNodes(tree, (n) => n.props.testID === "mobile-file-editor-input")[0]!;
    assert.equal((shownContainer.props.style as Record<string, unknown>).paddingBottom, 275, "editor container must shrink above IME top");
    assert.equal((shownInput.props.style as Record<string, unknown>).fontSize, beforeFontSize, "editor fontSize must NEVER be altered");
    assert.ok(
      Number((shownInput.props.style as Record<string, unknown>).paddingBottom) > MOBILE_EDITOR_CARET_BREATHING_DP,
      "editor input must keep breathing room above keyboard top",
    );

    // Hide keyboard -> restores full height cleanly
    emitKb("keyboardDidHide");
    tree = renderViewer(props);
    const afterContainer = findNodes(tree, (n) => n.props.testID === "mobile-file-editor-container")[0]!;
    assert.equal((afterContainer.props.style as Record<string, unknown>).paddingBottom, 0);
  });

  test("P0-2: Slow-save preserves continued typing NEXT, and 409 conflict keeps draft/mtime intact across peek, cancel, explicit overwrite (1x), and explicit reload", async () => {
    resetEnv(false);
    let diskContent = SAMPLE_MD;
    let diskMtime = 1000;
    let dismissCount = 0;
    let resolveSlowSave: ((v: unknown) => void) | null = null;
    let writeMode: "slow" | "conflict" | "accept" = "slow";

    env.rpcHandler = async (method, params) => {
      if (method === "files.read") {
        return {
          path: "README.md",
          text: diskContent,
          size: utf8Len(diskContent),
          bytes: utf8Len(diskContent),
          mtime: diskMtime,
          binary: false,
          truncated: false,
          kind: "text",
        };
      }
      if (method === "files.write") {
        if (writeMode === "slow") {
          return await new Promise((resolve) => {
            resolveSlowSave = (v) => {
              diskContent = String(params.content ?? "");
              diskMtime = 2000;
              resolve(v);
            };
          });
        }
        if (writeMode === "conflict" && !params.force) {
          const err = new Error("conflict") as Error & { code?: string };
          err.code = "conflict";
          throw err;
        }
        diskContent = String(params.content ?? "");
        diskMtime += 500;
        return { path: "README.md", size: utf8Len(diskContent), mtime: diskMtime };
      }
      return {};
    };

    const props = {
      visible: true,
      agent: SAMPLE_AGENT,
      target: SAMPLE_TARGET,
      onDismiss: () => { dismissCount += 1; },
    };
    renderViewer(props);
    await flush();
    let tree = renderViewer(props);

    // 1. Enter edit mode, append QATAIL, same-render double-tap Save -> strictly 1 files.write in flight
    (findNodes(tree, (n) => n.props.testID === "mobile-file-viewer-header-edit-btn")[0]!.props.onPress as () => void)();
    tree = renderViewer(props);
    const draftA = `${SAMPLE_MD}\nQATAIL`;
    (findNodes(tree, (n) => n.props.testID === "mobile-file-editor-input")[0]!.props.onChangeText as (v: string) => void)(draftA);
    tree = renderViewer(props);
    const saveBtn = findNodes(tree, (n) => n.props.testID === "mobile-file-viewer-header-save-btn")[0]!;
    (saveBtn.props.onPress as () => void)();
    (saveBtn.props.onPress as () => void)();
    tree = renderViewer(props);
    assert.equal(env.rpcLog.filter((r) => r.method === "files.write").length, 1, "sync savingRef must block same-render double save");

    // While save A is in flight: close & exit-edit are blocked; user types NEXT
    (findNodes(tree, (n) => n.props.testID === "mobile-file-viewer-close-btn")[0]!.props.onPress as () => void)();
    (findNodes(tree, (n) => n.props.testID === "mobile-file-viewer-exit-edit-btn")[0]!.props.onPress as () => void)();
    assert.equal(dismissCount, 0, "in-flight save must block close");
    const draftNext = `${SAMPLE_MD}\nQANEXTTAIL`;
    (findNodes(tree, (n) => n.props.testID === "mobile-file-editor-input")[0]!.props.onChangeText as (v: string) => void)(draftNext);
    tree = renderViewer(props);

    // Finish slow save A -> draft MUST still hold QANEXTTAIL, remain dirty, and toast must NOT falsely claim all saved
    resolveSlowSave!({ path: "README.md", size: utf8Len(draftA), mtime: 2000 });
    await flush();
    tree = renderViewer(props);
    assert.equal(findNodes(tree, (n) => n.props.testID === "mobile-file-editor-input")[0]!.props.value, draftNext);
    assert.ok(collectText(tree).includes("未保存"), "NEXT typed during slow save must remain dirty");
    assert.ok(
      collectText([findNodes(tree, (n) => n.props.testID === "mobile-file-toast")[0]!]).includes("当前仍有未保存改动"),
      "slow-save completion with continued typing must honestly report remaining unsaved edits",
    );

    // 2. External writer edits disk -> next Save hits 409 conflict
    diskContent = `${SAMPLE_MD}\nQATAIL\nQA_OTHER_EDIT`;
    diskMtime = 3000;
    writeMode = "conflict";
    (findNodes(tree, (n) => n.props.testID === "mobile-file-viewer-header-save-btn")[0]!.props.onPress as () => void)();
    await flush();
    tree = renderViewer(props);
    await flush();
    tree = renderViewer(props);

    assert.equal(findNodes(tree, (n) => n.props.testID === "mobile-file-conflict-sheet").length, 1);

    // Primary first action in overview MUST be safe 「返回继续编辑」, NEVER 「强制覆盖保存」
    const overviewBox = findNodes(tree, (n) => n.props.testID === "mobile-conflict-overview-actions")[0]!;
    const overviewBtns = findNodes([overviewBox], (n) => n.tag === "Pressable");
    assert.equal(overviewBtns[0]!.props.testID, "mobile-conflict-cancel-btn", "first/primary button MUST be safe cancel");
    assert.equal(overviewBtns.at(-1)!.props.testID, "mobile-conflict-request-overwrite-btn", "force overwrite MUST be last");

    // 3. Read-only disk peek loads QA_OTHER_EDIT WITHOUT destroying draft or mutating expectedMtime
    (findNodes(tree, (n) => n.props.testID === "mobile-conflict-compare-btn")[0]!.props.onPress as () => void)();
    await flush();
    tree = host.render(MobileFileViewerModal as unknown as (p: Record<string, unknown>) => unknown, props);
    assert.ok(collectText([findNodes(tree, (n) => n.props.testID === "mobile-conflict-remote-preview")[0]!]).includes("QA_OTHER_EDIT"));
    assert.equal(findNodes(tree, (n) => n.props.testID === "mobile-file-editor-input")[0]!.props.value, draftNext, "read-only peek must NEVER alter draft");

    // Copy current draft backup works
    (findNodes(tree, (n) => n.props.testID === "mobile-conflict-tab-draft")[0]!.props.onPress as () => void)();
    tree = host.render(MobileFileViewerModal as unknown as (p: Record<string, unknown>) => unknown, props);
    (findNodes(tree, (n) => n.props.testID === "mobile-conflict-copy-draft-btn")[0]!.props.onPress as () => void)();
    await flush();
    assert.equal(env.clipboardLog.at(-1), draftNext);

    // 4. Cancel returns cleanly with 0 reads & 0 writes and preserves draft + expectedMtime=2000
    const rpcCountBeforeCancel = env.rpcLog.length;
    (findNodes(tree, (n) => n.props.testID === "mobile-conflict-cancel-btn")[0]!.props.onPress as () => void)();
    tree = host.render(MobileFileViewerModal as unknown as (p: Record<string, unknown>) => unknown, props);
    assert.equal(env.rpcLog.length, rpcCountBeforeCancel, "cancel must do 0 reads and 0 writes");
    assert.equal(findNodes(tree, (n) => n.props.testID === "mobile-file-conflict-sheet").length, 0);
    assert.equal(findNodes(tree, (n) => n.props.testID === "mobile-file-editor-input")[0]!.props.value, draftNext);

    // 5. Re-trigger 409 -> verify expectedMtime is STILL 2000 (read-only peek did NOT silently update baseline!)
    (findNodes(tree, (n) => n.props.testID === "mobile-file-viewer-header-save-btn")[0]!.props.onPress as () => void)();
    await flush();
    tree = host.render(MobileFileViewerModal as unknown as (p: Record<string, unknown>) => unknown, props);
    const secondConflictWrite = [...env.rpcLog].reverse().find((r) => r.method === "files.write");
    assert.equal(secondConflictWrite?.params.expectedMtime, 2000, "peek must NEVER silently rewrite expectedMtime baseline");

    // 6. Clicking 「放弃当前草稿并重新加载最新内容」 enters step-2 confirm first (does NOT silently destroy draft!)
    const readsBeforeReqReload = env.rpcLog.filter((r) => r.method === "files.read").length;
    (findNodes(tree, (n) => n.props.testID === "mobile-conflict-request-reload-btn")[0]!.props.onPress as () => void)();
    tree = host.render(MobileFileViewerModal as unknown as (p: Record<string, unknown>) => unknown, props);
    assert.equal(findNodes(tree, (n) => n.props.testID === "mobile-conflict-confirm-reload-btn").length, 1);
    assert.equal(env.rpcLog.filter((r) => r.method === "files.read").length, readsBeforeReqReload, "step 1 must not execute reload yet");
    assert.equal(findNodes(tree, (n) => n.props.testID === "mobile-file-editor-input")[0]!.props.value, draftNext);

    // Go back -> request force overwrite -> step-2 confirm -> double-tap executes force write strictly ONCE!
    (findNodes(tree, (n) => n.props.testID === "mobile-conflict-confirm-back-btn")[0]!.props.onPress as () => void)();
    tree = host.render(MobileFileViewerModal as unknown as (p: Record<string, unknown>) => unknown, props);
    const writesBeforeReqOverwrite = env.rpcLog.filter((r) => r.method === "files.write").length;
    (findNodes(tree, (n) => n.props.testID === "mobile-conflict-request-overwrite-btn")[0]!.props.onPress as () => void)();
    tree = host.render(MobileFileViewerModal as unknown as (p: Record<string, unknown>) => unknown, props);
    assert.equal(env.rpcLog.filter((r) => r.method === "files.write").length, writesBeforeReqOverwrite, "step 1 must not execute overwrite yet");

    const confirmOverwriteBtn = findNodes(tree, (n) => n.props.testID === "mobile-conflict-confirm-overwrite-btn")[0]!;
    (confirmOverwriteBtn.props.onPress as () => void)();
    (confirmOverwriteBtn.props.onPress as () => void)();
    await flush();
    tree = host.render(MobileFileViewerModal as unknown as (p: Record<string, unknown>) => unknown, props);
    const forceWrites = env.rpcLog.filter((r) => r.method === "files.write" && r.params.force === true);
    assert.equal(forceWrites.length, 1, "force overwrite must execute strictly ONCE even on double tap");
    assert.equal(forceWrites[0]!.params.content, draftNext);
    assert.equal(findNodes(tree, (n) => n.props.testID === "mobile-file-conflict-sheet").length, 0);

    // 7. Trigger another 409 and complete explicit step-2 reload -> replaces editor with disk latest ONCE
    const draftThird = `${draftNext}\nEXTRA`;
    (findNodes(tree, (n) => n.props.testID === "mobile-file-editor-input")[0]!.props.onChangeText as (v: string) => void)(draftThird);
    tree = host.render(MobileFileViewerModal as unknown as (p: Record<string, unknown>) => unknown, props);
    diskContent = `${SAMPLE_MD}\nQATAIL\nQA_OTHER_EDIT_V2`;
    diskMtime = 9000;
    (findNodes(tree, (n) => n.props.testID === "mobile-file-viewer-header-save-btn")[0]!.props.onPress as () => void)();
    await flush();
    tree = host.render(MobileFileViewerModal as unknown as (p: Record<string, unknown>) => unknown, props);
    (findNodes(tree, (n) => n.props.testID === "mobile-conflict-request-reload-btn")[0]!.props.onPress as () => void)();
    tree = host.render(MobileFileViewerModal as unknown as (p: Record<string, unknown>) => unknown, props);
    const readsBeforeConfirmReload = env.rpcLog.filter((r) => r.method === "files.read").length;
    const confirmReloadBtn = findNodes(tree, (n) => n.props.testID === "mobile-conflict-confirm-reload-btn")[0]!;
    (confirmReloadBtn.props.onPress as () => void)();
    (confirmReloadBtn.props.onPress as () => void)();
    await flush();
    tree = host.render(MobileFileViewerModal as unknown as (p: Record<string, unknown>) => unknown, props);
    assert.equal(env.rpcLog.filter((r) => r.method === "files.read").length - readsBeforeConfirmReload, 1, "confirmed reload executes strictly ONCE");
    assert.equal(findNodes(tree, (n) => n.props.testID === "mobile-file-editor-input")[0]!.props.value, diskContent);
    assert.equal(findNodes(tree, (n) => n.props.testID === "mobile-file-conflict-sheet").length, 0);
  });
});
