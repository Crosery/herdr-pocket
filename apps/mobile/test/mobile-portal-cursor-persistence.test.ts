/**
 * Deterministic regression tests verifying persistent virtual AI cursor rendering on Mobile
 * (`MobilePortalModal.tsx`) across multi-second LLM thinking gaps while `ownership === "agentWorking"`,
 * while preserving the existing 3-argument `isFreshAiCursor` contract and immediately hiding on exit.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import type { BrowserCursorOverlay } from "@herdr-pocket/protocol";

const nodeModule = "node:module";
const nodeUrl = "node:url";
const { createRequire, registerHooks } = await import(nodeModule);
const { fileURLToPath } = (await import(nodeUrl)) as { fileURLToPath: (u: URL | string) => string };

const MOBILE_PKG_URL = new URL("../package.json", import.meta.url);
const PROTOCOL_URL = new URL("../../../packages/protocol/src/index.ts", import.meta.url).href;
const mobileRequire = createRequire(MOBILE_PKG_URL);
const ts = mobileRequire("typescript") as {
  ModuleKind: { ESNext: number };
  ScriptTarget: { ES2022: number };
  JsxEmit: { ReactJSX: number };
  transpileModule: (
    src: string,
    opts: { fileName: string; compilerOptions: { module: number; target: number; jsx: number } },
  ) => { outputText: string };
};

const STUBS = new Map<string, string>([
  [
    "react-native",
    `export const Animated = { Value: class {}, View: () => null, timing: () => ({ start() {} }), parallel: () => ({ start() {} }), sequence: () => ({ start() {} }), delay: () => ({}) };
export const Dimensions = { get: () => ({ width: 390, height: 844 }) };
export const Easing = { out: () => () => 0, quad: () => 0, cubic: () => 0 };
export const Image = () => null;
export const Linking = { openURL: async () => {} };
export const Modal = () => null;
export const PanResponder = { create: () => ({ panHandlers: {} }) };
export const Pressable = () => null;
export const ScrollView = () => null;
export const StyleSheet = { create: (s) => s, hairlineWidth: 1, absoluteFill: {} };
export const TextInput = () => null;
export const View = () => null;
export const Platform = { OS: "ios", select: (o) => o?.ios ?? o?.default };
export const AppState = { currentState: "active", addEventListener: () => ({ remove() {} }) };
export default { Animated, Dimensions, Easing, Image, Linking, Modal, PanResponder, Pressable, ScrollView, StyleSheet, TextInput, View, Platform, AppState };`,
  ],
  ["react-native-paper", `export const Text = () => null;`],
  ["react-native-safe-area-context", `export const useSafeAreaInsets = () => ({ top: 0, right: 0, bottom: 0, left: 0 });`],
  ["expo-clipboard", `export const setStringAsync = async () => {}; export const getStringAsync = async () => "";`],
  ["expo-haptics", `export const impactAsync = async () => {}; export const ImpactFeedbackStyle = { Light: 0, Medium: 1 };`],
  ["@expo/vector-icons", `export const MaterialCommunityIcons = () => null;`],
  ["react-native-svg", `export default function Svg() { return null; } export const Path = () => null;`],
  ["../lib/direct", `export const encodeBytesToBase64Native = () => null;`],
  [
    "../lib/relay",
    `export const call = async () => ({});
export const ensureDirectLinkNow = async () => {};
export const getDirectEndpoint = () => null;
export const getDirectTransportInfo = () => ({ isDirect: false, rttMs: null });
export const subscribe = () => ({ close() {} });`,
  ],
  ["../lib/session", `export const friendlyError = (e) => String(e ?? "");`],
  [
    "../lib/store",
    `export const useLive = () => ({});
export const useSettings = () => ({});`,
  ],
  ["../theme/theme", `export const usePalette = () => ({ primary: "#ec4899", accentContainer: "#fce7f3", termBg: "#000" });`],
  ["../theme/tokens", `export const fonts = {}; export const radius = {}; export const space = {};`],
  ["./pocket", `export const PocketButton = () => null; export const PocketSpinner = () => null;`],
  ["./ui", `export const Card = () => null; export const PageBackground = () => null;`],
]);

const PREFIX = "hp-mobile-cursor-stub:";
const hook = registerHooks({
  resolve(specifier: string, context: { parentURL?: string }, nextResolve: (s: string, c: object) => { url: string }) {
    if (specifier === "@herdr-pocket/protocol") return nextResolve(PROTOCOL_URL, context);
    if (STUBS.has(specifier)) return { url: `${PREFIX}${specifier}`, shortCircuit: true };
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !/\.[a-z0-9]+$/i.test(specifier) &&
      context.parentURL &&
      !context.parentURL.startsWith(PREFIX)
    ) {
      const base = new URL(specifier, context.parentURL);
      for (const suffix of [".ts", ".tsx", "/index.ts", "/index.tsx"]) {
        const candidate = new URL(base.href + suffix);
        if (existsSync(fileURLToPath(candidate))) return nextResolve(candidate.href, context);
      }
    }
    return nextResolve(specifier, context);
  },
  load(url: string, context: object, nextLoad: (u: string, c: object) => unknown) {
    if (url.startsWith(PREFIX)) {
      return { format: "module", shortCircuit: true, source: STUBS.get(url.slice(PREFIX.length)) ?? "export default {};" };
    }
    if (url.startsWith("file://") && url.endsWith(".tsx") && !url.includes("/node_modules/")) {
      const fsPath = fileURLToPath(url);
      const out = ts.transpileModule(readFileSync(fsPath, "utf8"), {
        fileName: fsPath,
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
          jsx: ts.JsxEmit.ReactJSX,
        },
      });
      return { format: "module", shortCircuit: true, source: out.outputText };
    }
    return nextLoad(url, context);
  },
});

const { isFreshAiCursor } = await import("../src/components/MobilePortalModal.tsx");
hook.deregister();

test("Mobile isFreshAiCursor persists past 5.5s while agentWorking with persistWhileWorking=true without breaking 3-arg contract", () => {
  const t0 = 1_760_000_000_000;
  const cursor: BrowserCursorOverlay = {
    x: 420,
    y: 280,
    viewportW: 1280,
    viewportH: 800,
    op: "click",
    label: "思考中",
    at: t0,
  };

  // Existing 3-arg contract remains unchanged (false past 5500ms)
  assert.equal(isFreshAiCursor(cursor, "agentWorking", t0 + 5_600), false);
  assert.equal(isFreshAiCursor(cursor, "agentWorking", t0 + 1_000), true);

  // Persistent mode keeps cursor visible across 60s LLM thinking gaps while agentWorking
  assert.equal(isFreshAiCursor(cursor, "agentWorking", t0 + 60_000, true), true);

  // Immediately hides on any non-working ownership or invalid coordinates
  for (const own of ["user", "agentHandoff", "stoppedByPerson", undefined]) {
    assert.equal(isFreshAiCursor(cursor, own, t0 + 100, true), false);
  }
  assert.equal(isFreshAiCursor({ ...cursor, x: Number.NaN }, "agentWorking", t0 + 100, true), false);
  assert.equal(isFreshAiCursor(undefined, "agentWorking", t0 + 100, true), false);

  // MobilePortalModal wires persistWhileWorking into MobileAiCursorOverlay
  const modalSrc = readFileSync(new URL("../src/components/MobilePortalModal.tsx", import.meta.url), "utf8");
  assert.match(modalSrc, /persistWhileWorking\s*=\s*true/);
  assert.match(modalSrc, /if\s*\(persistWhileWorking\s*\|\|\s*!cursor\s*\|\|\s*ownership\s*!==\s*"agentWorking"\)\s*return;/);
  assert.match(modalSrc, /<MobileAiCursorOverlay[\s\S]*?persistWhileWorking[\s\S]*?\/>/);
});
