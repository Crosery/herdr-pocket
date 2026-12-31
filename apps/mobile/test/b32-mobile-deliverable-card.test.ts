import assert from "node:assert/strict";
import test from "node:test";
import type { ChatDeliverableCardItem, ChatDeliverableFileItem, ChatDeliverablePhotoItem } from "@herdr-pocket/protocol";
import {
  collectText,
  createInteractiveReactHost,
  createVirtualJsxRuntimeSource,
  createVirtualReactHostSource,
  findNodes,
  installMobileTsxHooks,
} from "./_tsxRenderHelper.mjs";

const HOST_KEY = "__HP_B32_MOBILE_DELIVERABLE_HOST__";
const host = createInteractiveReactHost();
(globalThis as Record<string, unknown>)[HOST_KEY] = host;

const NS = "hp-b32-mobile-deliv";
const COPIED_TEXTS: string[] = [];
(globalThis as Record<string, unknown>).__HP_B32_MOBILE_COPIED__ = COPIED_TEXTS;

installMobileTsxHooks({
  namespace: NS,
  transpileTs: true,
  stripBinaryRequires: true,
  resolveOverride(specifier) {
    const v = (k: string) => ({ url: `virtual-${NS}:${k}`, shortCircuit: true as const });
    if (specifier === "react") return v("react");
    if (specifier === "react/jsx-runtime" || specifier === "react/jsx-dev-runtime") return v("jsx");
    if (specifier === "react-native") return v("rn");
    if (specifier === "react-native-paper") return v("paper");
    if (specifier === "react-native-reanimated") return v("reanimated");
    if (specifier === "@expo/vector-icons") return v("icons");
    if (specifier === "expo") return v("expo");
    if (specifier === "expo-clipboard") return v("clipboard");
    if (specifier === "../../modules/pocket-native") return v("pocket-native");
    if (specifier === "../theme/theme") return v("theme");
    return null;
  },
  stubs: {
    react: createVirtualReactHostSource(HOST_KEY),
    jsx: createVirtualJsxRuntimeSource(),
    rn: `
      import { createElement } from "react";
      export const View = (p) => createElement("View", p, p.children);
      export const ScrollView = (p) => createElement("ScrollView", p, p.children);
      export const Image = (p) => createElement("Image", p);
      export const Pressable = (p) => createElement("Pressable", p, typeof p.children === "function" ? p.children({ pressed: false }) : p.children);
      export const Linking = { openURL: async () => true };
      export const StyleSheet = { create: (s) => s, hairlineWidth: 1 };
      export default { View, ScrollView, Image, Pressable, Linking, StyleSheet };
    `,
    paper: `import { createElement } from "react"; export const Text = (p) => createElement("Text", p, p.children);`,
    reanimated: `export const Easing = { bezier: () => (t) => t };`,
    icons: `import { createElement } from "react"; export const MaterialCommunityIcons = (p) => createElement("Icon", p);`,
    expo: `
      import { createElement } from "react";
      export function requireNativeView(name) {
        return function MockNativeWebView(props) { return createElement("NativeWebView", { ...props, nativeViewName: name }); };
      }
    `,
    clipboard: `
      export async function setStringAsync(text) {
        globalThis.__HP_B32_MOBILE_COPIED__.push(text);
        return true;
      }
    `,
    "pocket-native": `export const PocketNative = { supportsHtmlPreview: true };`,
    theme: `
      let current = {
        dark: false, page: "#FFF9FB", surface: "#FFFFFF", surface2: "#FFF1F6", surface3: "#FFE4EE",
        divider: "#F3D7E2", lineSoft: "rgba(74,59,92,0.08)", accentBorder: "rgba(238,95,142,0.28)",
        ink: "#23192D", muted: "#645674", faint: "#8E809E", primary: "#EE5F8E", primaryPressed: "#D94A79",
        onPrimary: "#FFFFFF", accentText: "#C73A69", accentContainer: "#FFE6F0", mint: "#15803D", error: "#B91C1C",
      };
      export function __setMockPalette(next) { current = next; }
      export function usePalette() { return current; }
    `,
  },
});

const {
  WIDGET_REDACTED_PLACEHOLDER,
  buildChatDeliverableConvEvent,
  parseChatDeliverableEvent,
} = await import("@herdr-pocket/protocol");
const { foldEvents } = await import("../src/lib/chatFold.ts");
const {
  buildMobileDeliverableWidgetHtml,
  formatMobileDeliverableBytes,
  mapMobilePaletteToWidgetTheme,
  resolveMobileDeliverableBaseUrl,
  sanitizeMobileWidgetPrompt,
  shortMobileDeliverableMime,
} = await import("../src/lib/mobileDeliverableWidget.ts");
const { MobileDeliverableCard } = await import("../src/components/MobileDeliverableCard.tsx");

const EMOJI_RE = /\p{Extended_Pictographic}/u;

const SAMPLE_CARD: ChatDeliverableCardItem = {
  kind: "card",
  id: "m-card-1",
  version: 1,
  sessionKey: "codex:mob-1",
  createdAt: 1735689600000,
  token: "MobileDeliverableToken1234",
  title: "移动端微组件",
  html: [
    "<style>",
    ".pill { padding: 8px; }",
    ".pill:hover { background: var(--accent-soft); }",
    ".item, .item:hover { border-color: var(--primary); }",
    "</style>",
    "<button class=\"pill\">确认</button>",
  ].join("\n"),
  heightHintPx: 240,
  allowPromptBridge: true,
};

const SAMPLE_FILE: ChatDeliverableFileItem = {
  kind: "file",
  id: "m-file-1",
  version: 1,
  sessionKey: "codex:mob-1",
  createdAt: 1735689600500,
  token: "MobileDeliverableToken1234",
  path: "build/report.pdf",
  fileName: "report.pdf",
  mime: "application/pdf",
  sizeBytes: 3072,
  title: "移动端验收单",
};

const SAMPLE_PHOTO: ChatDeliverablePhotoItem = {
  kind: "photo",
  id: "m-photo-1",
  version: 1,
  sessionKey: "codex:mob-1",
  createdAt: 1735689600900,
  token: "MobileDeliverableToken1234",
  path: "shots/mobile-ui.png",
  fileName: "mobile-ui.png",
  mime: "image/png",
  sizeBytes: 8192,
  width: 780,
  height: 1688,
  caption: "移动实机渲染",
};

test("mobile micro-widget builder rewrites :hover into @media (hover: hover) and injects Light/Dark palette tokens", () => {
  const light = buildMobileDeliverableWidgetHtml(SAMPLE_CARD, {
    dark: false,
    page: "#FFF9FB",
    surface: "#FFFFFF",
    ink: "#23192D",
    primary: "#EE5F8E",
    accentText: "#C73A69",
    accentContainer: "#FFE6F0",
  });
  assert.equal(light.mode, "light");
  assert.equal(light.initialHeightPx, 240);
  assert.ok(light.html.includes('data-theme="light"'));
  assert.ok(light.html.includes("--primary: #EE5F8E;"));
  assert.ok(light.html.includes("@media (hover: hover) { .pill:hover { background: var(--accent-soft); } }"));
  assert.ok(light.html.includes(".item { border-color: var(--primary); }"));
  assert.ok(light.html.includes("@media (hover: hover) { .item:hover { border-color: var(--primary); } }"));

  const dark = buildMobileDeliverableWidgetHtml(SAMPLE_CARD, {
    dark: true,
    page: "#121017",
    surface: "#1B1722",
    ink: "#F6EFF9",
    primary: "#FF7EA8",
  });
  assert.equal(dark.mode, "dark");
  assert.ok(dark.html.includes('data-theme="dark"'));
  assert.ok(dark.html.includes("--surface: #1B1722;"));
  assert.ok(dark.html.includes("--primary: #FF7EA8;"));

  const mapped = mapMobilePaletteToWidgetTheme({ dark: true, accentBorder: "rgba(255, 126, 168, 0.4)" });
  assert.equal(mapped.theme.linePink, "rgba(255, 126, 168, 0.4)");
});

test("mobile chat fold keeps deliverable system events visible and parseable", () => {
  const ev = buildChatDeliverableConvEvent(SAMPLE_FILE);
  const rows = foldEvents([ev], "standard");
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.type, "system");
  if (rows[0]?.type !== "system") return;
  const parsed = parseChatDeliverableEvent({ kind: "system", text: rows[0].text });
  assert.deepEqual(parsed, SAMPLE_FILE);
});

test("MobileDeliverableCard renders file, photo, and touch-safe WebView micro-widget with reversible toggles and zero emoji", () => {
  const opened: string[] = [];
  const fileTree = host.render(MobileDeliverableCard, {
    item: SAMPLE_FILE,
    onOpenPath: (p: string) => opened.push(p),
  });
  const fileText = collectText(fileTree);
  assert.ok(fileText.includes("移动端验收单"));
  assert.ok(fileText.includes("3.0 KB"));
  assert.ok(fileText.includes("预览"));
  assert.ok(fileText.includes("下载"));
  assert.ok(fileText.includes("定位路径"));
  assert.equal(EMOJI_RE.test(fileText), false);

  const previewBtn = findNodes(fileTree, (n) => n.tag === "Pressable" && n.props?.accessibilityLabel === "预览")[0];
  assert.ok(previewBtn);
  (previewBtn.props.onPress as () => void)();
  assert.deepEqual(opened, ["build/report.pdf"]);

  const photoTree = host.render(MobileDeliverableCard, {
    item: SAMPLE_PHOTO,
    directHttpBaseUrl: "http://127.0.0.1:4321",
  });
  const photoText = collectText(photoTree);
  assert.ok(photoText.includes("780 × 1688"));
  assert.ok(photoText.includes("移动实机渲染"));
  assert.equal(EMOJI_RE.test(photoText), false);

  const widgetTree = host.render(MobileDeliverableCard, { item: SAMPLE_CARD });
  const widgetText = collectText(widgetTree);
  assert.ok(widgetText.includes("移动端微组件"));
  assert.ok(widgetText.includes("沙箱交互"));
  assert.equal(EMOJI_RE.test(widgetText), false);

  const webviews = findNodes(widgetTree, (n) => n.tag === "NativeWebView");
  assert.equal(webviews.length, 1);
  const injectedHtml = String(webviews[0]?.props?.html ?? "");
  assert.ok(injectedHtml.includes("@media (hover: hover) { .pill:hover { background: var(--accent-soft); } }"));
  assert.equal(injectedHtml.includes("allow-same-origin"), false);
});

test("mobile prompt sanitization and formatters match desktop parity with zero emoji", () => {
  const sanitized = sanitizeMobileWidgetPrompt("Update key", {
    account: "demo",
    password: "mobile-secret-password",
    secret: "mobile-secret-token",
  });
  assert.equal(sanitized.ok, true);
  if (!sanitized.ok) return;
  assert.equal(sanitized.text.includes("mobile-secret-password"), false);
  assert.equal(sanitized.text.includes("mobile-secret-token"), false);
  assert.ok(sanitized.text.includes(WIDGET_REDACTED_PLACEHOLDER));
  assert.ok(sanitized.text.includes("demo"));

  assert.equal(formatMobileDeliverableBytes(512), "512 B");
  assert.equal(formatMobileDeliverableBytes(2048), "2.0 KB");
  assert.equal(shortMobileDeliverableMime("application/pdf"), "PDF");
  assert.equal(shortMobileDeliverableMime("text/csv"), "TABLE");
  assert.equal(EMOJI_RE.test(formatMobileDeliverableBytes(2048)), false);

  assert.equal(resolveMobileDeliverableBaseUrl({ addr: "127.0.0.1", port: 7421 }), "http://127.0.0.1:7421");
  assert.equal(resolveMobileDeliverableBaseUrl({ addr: "::1", port: 7421 }), "http://[::1]:7421");
  assert.equal(resolveMobileDeliverableBaseUrl({ addr: "[fe80::1]", port: 7421 }), "http://[fe80::1]:7421");
  assert.equal(resolveMobileDeliverableBaseUrl(null), null);
});
