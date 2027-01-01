import { detectPlatform } from "./bridge";

const IS_MAC = detectPlatform() === "macos";
type ShortcutModifierChord = "Mod" | "Mod+Shift" | "Mod+Alt" | "Mod+Alt+Shift";
type ShortcutId = string;

export type ShortcutSurface =
  | "assistant"
  | "workspace-chat"
  | "workspace-terminal"
  | "settings"
  | "usage"
  | "tasks"
  | "files"
  | "browser";

export const SHORTCUT_SURFACES: readonly ShortcutSurface[] = [
  "assistant",
  "workspace-chat",
  "workspace-terminal",
  "settings",
  "usage",
  "tasks",
  "files",
  "browser",
] as const;

export const SURFACE_LABELS: Record<ShortcutSurface, string> = {
  assistant: "主助理",
  "workspace-chat": "对话工作区",
  "workspace-terminal": "终端工作区",
  settings: "设置",
  usage: "用量统计",
  tasks: "任务看板",
  files: "文件编辑",
  browser: "内置浏览器",
};

export interface SurfaceExtraHint {
  id: string;
  key: string;
  label: string;
  chord: ShortcutModifierChord;
}

/**
 * Formats an Alt/Option shortcut using native platform glyphs:
 * - macOS: `⌥2`, `⌥[`, `⌥]`
 * - Windows/Linux: `Alt+2`, `Alt+[`, `Alt+]`
 */
export function formatAltChord(key: string, isMac = IS_MAC): string {
  const clean = key.trim();
  if (!clean) return "";
  return isMac ? `⌥${clean}` : `Alt+${clean}`;
}

/**
 * Formats a Shift+Alt/Option shortcut using native platform glyphs.
 */
export function formatAltShiftChord(key: string, isMac = IS_MAC): string {
  const clean = key.trim();
  if (!clean) return "";
  return isMac ? `⌥⇧${clean}` : `Alt+Shift+${clean}`;
}

export interface DetectSurfaceInput {
  workbenchMode?: string | null;
  settingsSection?: string | null;
  browserHubOpen?: boolean;
  hasAssistantInlineBrowser?: boolean;
  activeTabKind?: string | null;
  activePaneMode?: string | null;
  domSurface?: string | null;
}

const VALID_SURFACE_SET: ReadonlySet<string> = new Set(SHORTCUT_SURFACES);

/**
 * Deterministically resolves the active shortcut surface from shellStore state
 * (and optional DOM `[data-active-surface]` override).
 */
export function detectActiveShortcutSurface(input: DetectSurfaceInput): ShortcutSurface {
  if (input.domSurface && VALID_SURFACE_SET.has(input.domSurface)) {
    return input.domSurface as ShortcutSurface;
  }

  if (input.settingsSection) {
    if (input.settingsSection === "quotas") return "usage";
    return "settings";
  }

  if (input.browserHubOpen) return "browser";

  if (input.workbenchMode === "tasks" || input.activeTabKind === "tasks") {
    return "tasks";
  }

  if (input.workbenchMode === "assistant") {
    if (input.hasAssistantInlineBrowser) return "browser";
    return "assistant";
  }

  switch (input.activeTabKind) {
    case "file":
    case "diff":
      return "files";
    case "web":
    case "ai-browser":
    case "portal":
      return "browser";
    case "agent":
      return input.activePaneMode === "term" ? "workspace-terminal" : "workspace-chat";
    default:
      return "workspace-chat";
  }
}

/**
 * Curated high-value shortcuts per surface so holding ⌘/Ctrl only surfaces
 * actions that make sense on the active page (zero irrelevant terminal/split noise
 * inside Assistant or Settings).
 */
export const SURFACE_SHORTCUT_ALLOWLIST: Record<ShortcutSurface, ReadonlySet<ShortcutId>> = {
  assistant: new Set<ShortcutId>([
    "palette",
    "toggleSidebar",
    "settings",
    "shortcutHelp",
    "openTasks",
    "focusComposer",
    "openModelPicker",
    "openThinkingPicker",
    "openUsageCard",
    "interruptAgent",
    "toggleTheme",
    "assistant",
  ]),
  "workspace-chat": new Set<ShortcutId>([
    "palette",
    "jumpAgent",
    "jumpUrgent",
    "splitRight",
    "splitDown",
    "togglePaneMode",
    "newAgent",
    "newAgentDialog",
    "closeTab",
    "closeWholeTab",
    "nextTab",
    "prevTab",
    "jumpTabRange",
    "jumpLastTab",
    "zoomPane",
    "equalizeSplits",
    "unsplitTab",
    "focusPaneLeft",
    "focusPaneRight",
    "focusPaneUp",
    "focusPaneDown",
    "swapPaneLeft",
    "swapPaneRight",
    "swapPaneUp",
    "swapPaneDown",
    "toggleSidebar",
    "togglePanel",
    "toggleGit",
    "toggleBrowser",
    "focusComposer",
    "openModelPicker",
    "openThinkingPicker",
    "openUsageCard",
    "interruptAgent",
    "settings",
    "shortcutHelp",
    "assistant",
    "openTasks",
  ]),
  "workspace-terminal": new Set<ShortcutId>([
    "palette",
    "jumpAgent",
    "splitRight",
    "splitDown",
    "togglePaneMode",
    "newAgent",
    "closeTab",
    "closeWholeTab",
    "nextTab",
    "prevTab",
    "jumpTabRange",
    "jumpLastTab",
    "zoomPane",
    "equalizeSplits",
    "unsplitTab",
    "focusPaneLeft",
    "focusPaneRight",
    "focusPaneUp",
    "focusPaneDown",
    "swapPaneLeft",
    "swapPaneRight",
    "swapPaneUp",
    "swapPaneDown",
    "terminalSearch",
    "terminalZoom",
    "toggleSidebar",
    "togglePanel",
    "toggleGit",
    "toggleBrowser",
    "settings",
    "shortcutHelp",
    "assistant",
  ]),
  settings: new Set<ShortcutId>([
    "palette",
    "toggleTheme",
    "settings",
    "shortcutHelp",
    "toggleSidebar",
    "assistant",
    "openTasks",
  ]),
  usage: new Set<ShortcutId>([
    "palette",
    "openUsageCard",
    "openModelPicker",
    "settings",
    "toggleSidebar",
    "shortcutHelp",
    "assistant",
  ]),
  tasks: new Set<ShortcutId>([
    "palette",
    "jumpUrgent",
    "jumpAgent",
    "newAgent",
    "newAgentDialog",
    "toggleSidebar",
    "settings",
    "shortcutHelp",
    "assistant",
    "openTasks",
  ]),
  files: new Set<ShortcutId>([
    "palette",
    "saveFile",
    "terminalSearch",
    "splitRight",
    "splitDown",
    "closeTab",
    "nextTab",
    "prevTab",
    "jumpTabRange",
    "toggleSidebar",
    "togglePanel",
    "toggleGit",
    "zoomPane",
    "settings",
    "shortcutHelp",
  ]),
  browser: new Set<ShortcutId>([
    "palette",
    "toggleBrowser",
    "splitRight",
    "closeTab",
    "nextTab",
    "prevTab",
    "jumpTabRange",
    "zoomPane",
    "toggleSidebar",
    "settings",
    "shortcutHelp",
    "assistant",
  ]),
};

/** Contextual native-glyph shortcuts that aren't bare `Mod+*` entries in `SHORTCUTS`. */
export function getSurfaceExtraHints(
  surface: ShortcutSurface,
  chord: ShortcutModifierChord,
  isMac = IS_MAC,
): SurfaceExtraHint[] {
  if (surface === "assistant" && chord === "Mod") {
    return [
      { id: "ctx-asst-switch", key: formatAltChord("1–9", isMac), label: "切换助理", chord },
      { id: "ctx-asst-topic", key: `${formatAltChord("[", isMac)} / ${formatAltChord("]", isMac)}`, label: "切话题", chord },
    ];
  }
  return [];
}

/** Returns whether a shortcut id belongs on the given active surface. */
export function isShortcutRelevantForSurface(id: ShortcutId, surface: ShortcutSurface): boolean {
  return SURFACE_SHORTCUT_ALLOWLIST[surface].has(id);
}

/**
 * Returns whether on-screen spatial keycap badges should show for a given surface
 * (hides irrelevant terminal/split corner badges on Assistant & Settings).
 */
export function shouldShowWorkspaceSpatialBadges(surface: ShortcutSurface): boolean {
  return surface !== "assistant" && surface !== "settings" && surface !== "usage";
}
