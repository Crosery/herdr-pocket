import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

const HOOK_KEY = "__hpMobileT10ReceiptShimsInstalled__";

const REACT_NATIVE_STUB = `
import React from "react";
const makeHost = (tag) => React.forwardRef(({ children, testID }, ref) =>
  React.createElement(tag, { ref, ...(testID ? { "data-testid": testID } : {}) }, children),
);
export const View = makeHost("div");
export const ScrollView = makeHost("div");
export const Pressable = makeHost("button");
export const TextInput = makeHost("input");
export const ActivityIndicator = makeHost("span");
export const RefreshControl = makeHost("div");
export const Modal = ({ visible, children }) => (visible ? React.createElement("div", { "data-modal": "true" }, children) : null);
export const StyleSheet = { hairlineWidth: 1, create: (s) => s, flatten: (s) => s };
export const Platform = { OS: "ios", select: (m) => m.ios ?? m.default };
export const Dimensions = { get: () => ({ width: 390, height: 844 }) };
export const Keyboard = { dismiss: () => {}, addListener: () => ({ remove: () => {} }) };
`;

const PAPER_STUB = `
import React from "react";
export const Text = ({ children, testID }) => React.createElement("span", testID ? { "data-testid": testID } : null, children);
`;

const ICONS_STUB = `
import React from "react";
export const MaterialCommunityIcons = ({ name }) => React.createElement("i", { "data-icon": name });
`;

const HAPTICS_STUB = `
export const ImpactFeedbackStyle = { Light: 0, Medium: 1, Heavy: 2 };
export const impactAsync = async () => {};
export const selectionAsync = async () => {};
`;

const REANIMATED_STUB = `
export const Easing = {
  linear: (t) => t,
  ease: (t) => t,
  quad: (t) => t * t,
  cubic: (t) => t * t * t,
  bezier: () => (t) => t,
  inOut: (fn) => fn,
  out: (fn) => fn,
  in: (fn) => fn,
};
export default { Easing };
`;

const POCKET_STUB = `
import React from "react";
export const PocketSheet = ({ visible, title, sub, headerRight, children }) =>
  visible
    ? React.createElement("section", { "data-testid": "pocket-sheet", "data-title": title, "data-sub": sub }, headerRight, children)
    : null;
export const PocketDialog = () => null;
export const PocketButton = ({ label, children }) => React.createElement("button", null, label ?? children);
export const PocketInput = ({ value }) => React.createElement("input", { defaultValue: value });
`;

const THEME_STUB = `
export const usePalette = () => ({
  bg: "#ffffff",
  surface: "#fafafa",
  surface2: "#f3f4f6",
  surface3: "#e5e7eb",
  divider: "#e5e7eb",
  ink: "#111111",
  muted: "#52525b",
  faint: "#71717a",
  accent: "#111111",
  accentContainer: "#f4f4f5",
  accentText: "#111111",
  error: "#dc2626",
  danger: "#dc2626",
  dangerBg: "#fef2f2",
  warn: "#d97706",
  ok: "#16a34a",
});
`;

const SIMPLE_STUB = `
export const cancelReminder = async () => {};
export const syncAssistantWorkspace = async () => {};
export const updateWorkspaceItem = async () => {};
export const useAssistantWorkspace = () => ({ items: {}, tasks: [], syncing: false });
export const openAgent = () => {};
export const Toggle = () => null;
export const HarnessAvatar = () => null;
`;

function ensureMobileTsxRenderHooks() {
  if (globalThis[HOOK_KEY]) return;
  globalThis[HOOK_KEY] = true;

  const protoUrl = new URL("../../../packages/protocol/src/index.ts", import.meta.url).href;
  const virtuals = new Map([
    ["mock-t10://react-native", REACT_NATIVE_STUB],
    ["mock-t10://react-native-paper", PAPER_STUB],
    ["mock-t10://icons", ICONS_STUB],
    ["mock-t10://haptics", HAPTICS_STUB],
    ["mock-t10://reanimated", REANIMATED_STUB],
    ["mock-t10://pocket", POCKET_STUB],
    ["mock-t10://theme", THEME_STUB],
    ["mock-t10://simple", SIMPLE_STUB],
  ]);

  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "@herdr-pocket/protocol") return { url: protoUrl, shortCircuit: true };
      if (specifier === "react-native") return { url: "mock-t10://react-native", shortCircuit: true };
      if (specifier === "react-native-paper") return { url: "mock-t10://react-native-paper", shortCircuit: true };
      if (specifier === "@expo/vector-icons") return { url: "mock-t10://icons", shortCircuit: true };
      if (specifier === "expo-haptics") return { url: "mock-t10://haptics", shortCircuit: true };
      if (specifier === "react-native-reanimated") return { url: "mock-t10://reanimated", shortCircuit: true };

      if (context.parentURL && context.parentURL.includes("MobileCalendarTab.tsx")) {
        if (specifier === "./pocket") return { url: "mock-t10://pocket", shortCircuit: true };
        if (specifier === "../theme/theme") return { url: "mock-t10://theme", shortCircuit: true };
        if (
          specifier === "../lib/assistant" ||
          specifier === "../lib/assistantWorkspace" ||
          specifier === "./agents" ||
          specifier === "./rows" ||
          specifier === "./ui"
        ) {
          return { url: "mock-t10://simple", shortCircuit: true };
        }
      }

      if (specifier.startsWith(".") && context.parentURL && context.parentURL.startsWith("file://")) {
        const base = new URL(specifier, context.parentURL);
        if (!/\.[cm]?[jt]sx?$/.test(base.pathname)) {
          for (const ext of [".ts", ".tsx"]) {
            const candidate = new URL(`${specifier}${ext}`, context.parentURL);
            if (existsSync(fileURLToPath(candidate))) {
              return { url: candidate.href, shortCircuit: true };
            }
          }
        }
      }

      if (context.parentURL?.startsWith("mock-t10://")) {
        return nextResolve(specifier, { ...context, parentURL: import.meta.url });
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      const stub = virtuals.get(url);
      if (stub) return { format: "module", source: stub, shortCircuit: true };
      if (url.startsWith("file://") && url.endsWith(".tsx")) {
        const raw = readFileSync(fileURLToPath(url), "utf8");
        const out = ts.transpileModule(raw, {
          compilerOptions: {
            module: ts.ModuleKind.ESNext,
            target: ts.ScriptTarget.ES2022,
            jsx: ts.JsxEmit.ReactJSX,
          },
        });
        return { format: "module", source: out.outputText, shortCircuit: true };
      }
      return nextLoad(url, context);
    },
  });
}

export async function loadMobileCalendarHelpers() {
  ensureMobileTsxRenderHooks();
  return import("../src/lib/mobileCalendar.ts");
}

export async function renderMobileCompletionReceiptCardHtml(task) {
  ensureMobileTsxRenderHooks();
  const { MobileTaskCompletionReceiptCard } = await import("../src/components/MobileCalendarTab.tsx");
  return renderToStaticMarkup(React.createElement(MobileTaskCompletionReceiptCard, { task }));
}

export async function renderMobileTaskDetailSheetHtml(props) {
  ensureMobileTsxRenderHooks();
  const { TaskDetailSheet } = await import("../src/components/MobileCalendarTab.tsx");
  return renderToStaticMarkup(React.createElement(TaskDetailSheet, props));
}
