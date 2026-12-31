import { createAnsweredPromptFence, promptIdentity } from "./agentPromptEvidence";
import { useSyncExternalStore } from "react";
import type {
  Agent,
  AgentStatus,
  ChatDisplayMode,
  Device,
  DirectMeshProvider,
  DirectTransportRouteKind,
  PortalDisplayMode,
  SpaceInfo,
  StatusIndicatorSkin,
  TutorialStatus,
  UserLifecycleState,
} from "@herdr-pocket/protocol";
import {
  DEFAULT_AGENT_ICON_THEME_ID,
  DEFAULT_STATUS_INDICATOR_SKIN,
  normalizeAgentIconThemeId,
  normalizeStatusIndicatorSkin,
  STATUS_ORDER,
  unwrapEnvelopeTitle,
} from "@herdr-pocket/protocol";
import { applyActiveTheme, getThemePack, registerThemeReapply, resolveThemeMode, themeStore } from "./themes";
import { MOBILE_UI_DEFAULT_POLICY_VERSION, resolveMobileUiDefaultPolicy } from "../mobile/mobileUiDefaultPolicy.ts";
import { emitLocalAppearanceChange } from "./appearanceSyncBus";

export function normalizeTutorialStatus(v: unknown): TutorialStatus {
  return v === 2 ? 2 : v === 1 ? 1 : 0;
}

export function mergeTutorialStatus(local: TutorialStatus, server?: TutorialStatus): TutorialStatus {
  const s = server === 2 ? 2 : server === 1 ? 1 : 0;
  return (Math.max(local, s) as TutorialStatus);
}

export type LinkStatus = "idle" | "connecting" | "online" | "offline" | "unauthorized";
export type ThemeChoice = "system" | "light" | "dark";
export type H5LayoutMode = "auto" | "mobile" | "desktop";

export const DEFAULT_SIDEBAR_WIDTH = 268;
export const MIN_SIDEBAR_WIDTH = 220;
export const MAX_SIDEBAR_WIDTH = 400;

export function clampSidebarWidth(w: unknown): number {
  const n = typeof w === "number" && Number.isFinite(w) ? Math.round(w) : DEFAULT_SIDEBAR_WIDTH;
  return Math.max(MIN_SIDEBAR_WIDTH, Math.min(MAX_SIDEBAR_WIDTH, n));
}

export function resolveInitialSidebarWidth(saved: {
  sidebarWidth?: unknown;
  sidebarWidthV2?: unknown;
}): number {
  if (!saved.sidebarWidthV2 && (saved.sidebarWidth === undefined || saved.sidebarWidth === 236)) {
    return DEFAULT_SIDEBAR_WIDTH;
  }
  return clampSidebarWidth(saved.sidebarWidth);
}

export interface AppSettings {
  server: string | null;
  deviceId: string | null;
  deviceName: string;
  lastServer: string | null;
  theme: ThemeChoice;
  textScale: number;
  chatDisplayMode: ChatDisplayMode;
  portalDisplayMode: PortalDisplayMode;
  showShells: boolean;
  notifications: boolean;
  denoise: boolean;
  hostFilter: string | null;
  foldedGroups: string[];
  /** Sidebar folded to its icon rail by the user (wide windows only; narrow ones fold on their own). */
  sidebarCollapsed: boolean;
  /** User-dragged sidebar width in px (180..380). */
  sidebarWidth: number;
  /** H5 browser layout mode preference ("auto" detects mobile vs desktop hardware). */
  h5LayoutMode: H5LayoutMode;
  /** Show floating spatial shortcut badges when holding ⌘ / Ctrl. */
  showModifierHoldHints: boolean;
  /** Play subtle local audio chime for background agent attention events. */
  alertSound: boolean;
  /** Only chime for completed tasks that ran >= 45s (blocked/permission always chime when alertSound is on). */
  alertChimeOnlyLongTasks: boolean;
  /** Suppress OS system notification banners while the Atmamis window is focused. */
  notifySuppressWhenFocused: boolean;
  /** Selected notification sound ID for approval / question alerts ("auto" | "system:*" | "chime:*" | "none"). */
  alertSoundBlocked: string;
  /** Selected notification sound ID for task completed alerts. */
  alertSoundDone: string;
  /** Selected notification sound ID for error alerts. */
  alertSoundError: string;
  /** Playback volume (0.05..1.0) for selectable notification sounds. */
  alertSoundVolume: number;
  /** Optional custom local audio file path (Desktop Tauri) for `custom` notification sound. */
  alertSoundCustomPath: string | null;
  /** Show the graduated test-tube ("实体试管") fill visualization in the context window HUD. */
  contextVialMode: boolean;
  /** How the sidebar Agent section is grouped: status, space hierarchy, or recent activity. */
  sidebarAgentGrouping: SidebarAgentGrouping;
  /** Visual presentation scheme ("a" cluster cards, "b" machine subheaders, "c" split glyphs) for the sidebar Agent list. */
  sidebarStyleScheme: SidebarStyleScheme;
  /** Visual skin for live agent status indicators (default: "equalizer"). */
  statusIndicatorSkin: StatusIndicatorSkin;
  /** Selected agent icon theme ID (default: "default", Official brand vectors). */
  agentIconTheme: string;
  /** Show page-count badges, location tags, split-pane clusters, and hover links in the sidebar. */
  showSidebarTopology: boolean;
  /** "done" once the first-run guide was finished or skipped; "later" when closed half way. */
  onboarding: "new" | "later" | "done";
  /** Interactive first-run sandbox tutorial status: 0=unseen, 1=in-progress/dismissed, 2=completed (synced to relay). */
  tutorialStatus: TutorialStatus;
  /** Default focused minimal Mobile/H5 UI (reversible to Classic from Settings). */
  mobileUiV3: boolean;
  /** Default view when opening a coding session on mobile (`"chat"` or `"term"`). */
  defaultAgentMode?: "chat" | "term";
  /** Opt-in: close explicitly idle/done live agents via hostd `terminal.closeIfIdle` without modal confirmation (default false). */
  closeIdleAgentWithoutConfirm?: boolean;
}

export type SidebarAgentGrouping = "status" | "space" | "recent";
export type SidebarStyleScheme = "a" | "b" | "c";

export type DirectTransportKind = DirectTransportRouteKind;

export interface DirectHostMeta {
  addr: string;
  linkKind: DirectTransportKind;
  meshProvider?: DirectMeshProvider;
  rttMs: number | null;
  connectedAt?: number;
  lastError?: string | null;
  lastAttemptAt?: number;
}

export interface LiveState {
  link: LinkStatus;
  hasSnapshot: boolean;
  devices: Record<string, Device>;
  agents: Record<string, Agent[]>;
  spaces: Record<string, SpaceInfo[]>;
  direct: Record<string, string>;
  directMeta: Record<string, DirectHostMeta>;
  hostProbeRttMs: Record<string, number>;
  rttMs?: number | null;
  relayConnectMs?: number | null;
  lastPongAt?: number | null;
  tutorialServerSynced: boolean;
  lifecycle: UserLifecycleState | null;
  lifecycleServerSynced: boolean;
  lifecycleLegacyFallback: boolean;
  rev: number;
}

const PREF_KEY = "herdr-pocket-client-prefs-v1";
/** Leading-burst + trailing localStorage coalescing window for rapid preference toggles. */
const PREFS_PERSIST_COALESCE_MS = 120;
/** Allow up to 2 immediate synchronous writes per idle window (toggle + instant rollback) before coalescing storms. */
const PREFS_PERSIST_BURST_BUDGET = 2;

type PersistedPrefs = Partial<AppSettings> & {
  sidebarWidthV2?: boolean;
  sidebarSchemeDefaultV2?: boolean;
  modifierHintsExplicit?: boolean;
  alertChimeOnlyLongTasksExplicit?: boolean;
  mobileUiClassicLocked?: boolean;
  mobileUiDefaultPolicyVersion?: number;
};

/**
 * One-time preference migration for `alertChimeOnlyLongTasks`: legacy clients wrote the old
 * `false` default into localStorage without `alertChimeOnlyLongTasksExplicit`. Upgrading
 * migrates those legacy profiles to `true` (quiet micro-tasks) while permanently honoring any
 * explicit user toggle (`alertChimeOnlyLongTasksExplicit === true`).
 */
export function resolveAlertChimeOnlyLongTasks(saved: PersistedPrefs): boolean {
  if (saved.alertChimeOnlyLongTasksExplicit === true && typeof saved.alertChimeOnlyLongTasks === "boolean") {
    return saved.alertChimeOnlyLongTasks;
  }
  return true;
}

export function parsePersistedPrefs(raw: string | null | undefined): PersistedPrefs {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as PersistedPrefs;
  } catch {
    return {};
  }
}

function loadPrefs(): PersistedPrefs {
  try {
    const raw = window.PocketHarmony?.getPref?.(PREF_KEY) || localStorage.getItem(PREF_KEY);
    return parsePersistedPrefs(raw);
  } catch {
    return {};
  }
}

let modifierHintsExplicit = Boolean(loadPrefs().modifierHintsExplicit);
let alertChimeOnlyLongTasksExplicit = Boolean(loadPrefs().alertChimeOnlyLongTasksExplicit);
const initialMobileUiPolicy = resolveMobileUiDefaultPolicy({
  savedMobileUiV3: loadPrefs().mobileUiV3,
  explicitClassicLocked: loadPrefs().mobileUiClassicLocked,
  policyVersion: loadPrefs().mobileUiDefaultPolicyVersion,
});
let mobileUiClassicLocked = initialMobileUiPolicy.mobileUiClassicLocked;
let mobileUiDefaultPolicyVersion = initialMobileUiPolicy.mobileUiDefaultPolicyVersion;

let prefsPersistTimer: ReturnType<typeof setTimeout> | null = null;
let pendingPrefsState: AppSettings | null = null;
let prefsWindowStartAt = 0;
let prefsWindowWrites = 0;

function writePrefsNow(s: AppSettings): void {
  const payload = JSON.stringify({
    lastServer: s.lastServer,
    theme: s.theme,
    textScale: s.textScale,
    chatDisplayMode: s.chatDisplayMode,
    portalDisplayMode: s.portalDisplayMode,
    showShells: s.showShells,
    notifications: s.notifications,
    denoise: s.denoise,
    hostFilter: s.hostFilter,
    foldedGroups: s.foldedGroups,
    sidebarCollapsed: s.sidebarCollapsed,
    sidebarWidth: s.sidebarWidth,
    sidebarWidthV2: true,
    h5LayoutMode: s.h5LayoutMode,
    showModifierHoldHints: s.showModifierHoldHints,
    modifierHintsExplicit,
    alertSound: s.alertSound,
    alertChimeOnlyLongTasks: s.alertChimeOnlyLongTasks,
    alertChimeOnlyLongTasksExplicit,
    notifySuppressWhenFocused: s.notifySuppressWhenFocused,
    alertSoundBlocked: s.alertSoundBlocked,
    alertSoundDone: s.alertSoundDone,
    alertSoundError: s.alertSoundError,
    alertSoundVolume: s.alertSoundVolume,
    alertSoundCustomPath: s.alertSoundCustomPath,
    contextVialMode: s.contextVialMode,
    sidebarAgentGrouping: s.sidebarAgentGrouping,
    sidebarStyleScheme: s.sidebarStyleScheme,
    sidebarSchemeDefaultV2: true,
    statusIndicatorSkin: s.statusIndicatorSkin,
    agentIconTheme: s.agentIconTheme,
    showSidebarTopology: s.showSidebarTopology,
    onboarding: s.onboarding,
    tutorialStatus: s.tutorialStatus,
    mobileUiV3: s.mobileUiV3,
    mobileUiClassicLocked,
    mobileUiDefaultPolicyVersion,
    defaultAgentMode: s.defaultAgentMode ?? "chat",
    closeIdleAgentWithoutConfirm: Boolean(s.closeIdleAgentWithoutConfirm),
  });
  try {
    if (typeof window !== "undefined") {
      window.PocketHarmony?.setPref?.(PREF_KEY, payload);
    }
  } catch {
    // ignore
  }
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(PREF_KEY, payload);
    }
  } catch {
    // ignore
  }
}

/** Flushes any coalesced client preference write immediately (also invoked on pagehide/beforeunload). */
export function flushSettingsPersistenceNow(): void {
  if (prefsPersistTimer !== null) {
    clearTimeout(prefsPersistTimer);
    prefsPersistTimer = null;
  }
  const next = pendingPrefsState;
  pendingPrefsState = null;
  if (!next) return;
  prefsWindowStartAt = Date.now();
  prefsWindowWrites = PREFS_PERSIST_BURST_BUDGET;
  writePrefsNow(next);
}

function persistPrefs(s: AppSettings): void {
  const hasHarmonyPref = typeof window !== "undefined" && typeof window.PocketHarmony?.setPref === "function";
  if (typeof localStorage === "undefined" && !hasHarmonyPref) return;
  const now = Date.now();
  if (
    prefsPersistTimer === null &&
    (prefsWindowStartAt === 0 || now - prefsWindowStartAt >= PREFS_PERSIST_COALESCE_MS)
  ) {
    // Leading edge after idle window: persist immediately.
    prefsWindowStartAt = now;
    prefsWindowWrites = 1;
    pendingPrefsState = null;
    writePrefsNow(s);
    return;
  }
  if (prefsPersistTimer === null && prefsWindowWrites < PREFS_PERSIST_BURST_BUDGET) {
    // Allow immediate follow-up toggle (e.g., 1-tap rollback) before storm coalescing engages.
    prefsWindowWrites += 1;
    pendingPrefsState = null;
    writePrefsNow(s);
    return;
  }
  // Trailing edge: coalesce rapid setting toggle storms into one write per 120ms window.
  pendingPrefsState = s;
  if (prefsPersistTimer === null) {
    const remaining = Math.max(1, PREFS_PERSIST_COALESCE_MS - (now - prefsWindowStartAt));
    prefsPersistTimer = setTimeout(() => {
      prefsPersistTimer = null;
      flushSettingsPersistenceNow();
    }, remaining);
    if (
      typeof prefsPersistTimer === "object" &&
      prefsPersistTimer !== null &&
      "unref" in prefsPersistTimer &&
      typeof (prefsPersistTimer as { unref?: () => void }).unref === "function"
    ) {
      (prefsPersistTimer as { unref: () => void }).unref();
    }
  }
}

if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("pagehide", flushSettingsPersistenceNow);
  window.addEventListener("beforeunload", flushSettingsPersistenceNow);
}
if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") flushSettingsPersistenceNow();
  });
}

export function createStore<T>(initial: T, project?: (prev: T, next: T) => T) {
  let state = initial;
  const listeners = new Set<() => void>();
  const get = () => state;
  const set = (patch: Partial<T> | ((prev: T) => T)) => {
    let next: T;
    if (typeof patch === "function") {
      next = (patch as (prev: T) => T)(state);
      if (Object.is(next, state)) return;
    } else if (
      state !== null &&
      typeof state === "object" &&
      !Array.isArray(state) &&
      patch !== null &&
      typeof patch === "object" &&
      !Array.isArray(patch)
    ) {
      const recState = state as Record<string, unknown>;
      const recPatch = patch as Record<string, unknown>;
      const keys = Object.keys(recPatch);
      let changed = false;
      for (let i = 0; i < keys.length; i += 1) {
        const k = keys[i]!;
        if (!Object.is(recState[k], recPatch[k])) {
          changed = true;
          break;
        }
      }
      if (!changed) return;
      next = { ...state, ...patch };
    } else {
      next = patch as T;
      if (Object.is(next, state)) return;
    }
    state = project ? project(state, next) : next;
    for (const l of listeners) l();
  };
  const subscribe = (fn: () => void) => {
    listeners.add(fn);
    return () => {
      listeners.delete(fn);
    };
  };
  const use = <U,>(selector: (s: T) => U): U =>
    useSyncExternalStore(
      subscribe,
      () => selector(state),
      () => selector(state),
    );
  return { get, set, subscribe, use };
}

function readLegacySidebarGrouping(): SidebarAgentGrouping {
  try {
    if (typeof localStorage !== "undefined" && localStorage.getItem("herdr-pocket-v3-agent-sort") === "recent") {
      return "recent";
    }
  } catch {
    // ignore
  }
  return "status";
}

function readUrlMobileUiV3Override(): boolean | null {
  try {
    const search = typeof window !== "undefined" ? window.location?.search : "";
    if (!search || !search.includes("mobileUiV3=")) return null;
    const raw = new URLSearchParams(search).get("mobileUiV3");
    if (raw === "1" || raw === "true") return true;
    if (raw === "0" || raw === "false") return false;
  } catch {
    // ignore invalid URL search environments
  }
  return null;
}

const saved = loadPrefs();
const urlMobileUiV3 = readUrlMobileUiV3Override();
const savedLastServer = typeof saved.lastServer === "string" && saved.lastServer.trim() ? saved.lastServer : null;
const savedFoldedGroups: string[] = Array.isArray(saved.foldedGroups)
  ? saved.foldedGroups.filter((g): g is string => typeof g === "string")
  : [];

export const settingsStore = createStore<AppSettings>({
  server: null,
  deviceId: null,
  deviceName: "",
  lastServer: savedLastServer,
  theme: saved.theme === "light" || saved.theme === "dark" || saved.theme === "system" ? saved.theme : "system",
  textScale: typeof saved.textScale === "number" && Number.isFinite(saved.textScale) && saved.textScale > 0 ? saved.textScale : 1,
  chatDisplayMode:
    saved.chatDisplayMode === "compact" || saved.chatDisplayMode === "standard" || saved.chatDisplayMode === "expanded"
      ? saved.chatDisplayMode
      : "standard",
  portalDisplayMode:
    saved.portalDisplayMode === "collapsed" ||
    saved.portalDisplayMode === "fan" ||
    saved.portalDisplayMode === "tile" ||
    saved.portalDisplayMode === "cascade"
      ? saved.portalDisplayMode
      : "collapsed",
  showShells: typeof saved.showShells === "boolean" ? saved.showShells : false,
  closeIdleAgentWithoutConfirm: typeof saved.closeIdleAgentWithoutConfirm === "boolean" ? saved.closeIdleAgentWithoutConfirm : false,
  notifications: typeof saved.notifications === "boolean" ? saved.notifications : true,
  denoise: typeof saved.denoise === "boolean" ? saved.denoise : true,
  hostFilter: typeof saved.hostFilter === "string" ? saved.hostFilter : null,
  foldedGroups: savedFoldedGroups,
  sidebarCollapsed: typeof saved.sidebarCollapsed === "boolean" ? saved.sidebarCollapsed : false,
  sidebarWidth: resolveInitialSidebarWidth(saved),
  h5LayoutMode: saved.h5LayoutMode === "mobile" || saved.h5LayoutMode === "desktop" ? saved.h5LayoutMode : "auto",
  showModifierHoldHints:
    saved.modifierHintsExplicit && typeof saved.showModifierHoldHints === "boolean"
      ? saved.showModifierHoldHints
      : true,
  alertSound: typeof saved.alertSound === "boolean" ? saved.alertSound : true,
  alertChimeOnlyLongTasks: resolveAlertChimeOnlyLongTasks(saved),
  notifySuppressWhenFocused: typeof saved.notifySuppressWhenFocused === "boolean" ? saved.notifySuppressWhenFocused : true,
  alertSoundBlocked: typeof saved.alertSoundBlocked === "string" && saved.alertSoundBlocked.trim() ? saved.alertSoundBlocked : "auto",
  alertSoundDone: typeof saved.alertSoundDone === "string" && saved.alertSoundDone.trim() ? saved.alertSoundDone : "auto",
  alertSoundError: typeof saved.alertSoundError === "string" && saved.alertSoundError.trim() ? saved.alertSoundError : "auto",
  alertSoundVolume:
    typeof saved.alertSoundVolume === "number" && Number.isFinite(saved.alertSoundVolume)
      ? Math.max(0.05, Math.min(1, saved.alertSoundVolume))
      : 0.75,
  alertSoundCustomPath:
    typeof saved.alertSoundCustomPath === "string" && saved.alertSoundCustomPath.trim()
      ? saved.alertSoundCustomPath.trim()
      : null,
  contextVialMode: typeof saved.contextVialMode === "boolean" ? saved.contextVialMode : true,
  sidebarAgentGrouping:
    saved.sidebarAgentGrouping === "status" ||
    saved.sidebarAgentGrouping === "space" ||
    saved.sidebarAgentGrouping === "recent"
      ? saved.sidebarAgentGrouping
      : readLegacySidebarGrouping(),
  sidebarStyleScheme:
    saved.sidebarSchemeDefaultV2 === true
      ? saved.sidebarStyleScheme === "a" || saved.sidebarStyleScheme === "b" || saved.sidebarStyleScheme === "c"
        ? saved.sidebarStyleScheme
        : "c"
      : saved.sidebarStyleScheme === "b"
        ? "b"
        : "c",
  statusIndicatorSkin: normalizeStatusIndicatorSkin(saved.statusIndicatorSkin ?? DEFAULT_STATUS_INDICATOR_SKIN),
  agentIconTheme: normalizeAgentIconThemeId(saved.agentIconTheme ?? DEFAULT_AGENT_ICON_THEME_ID),
  showSidebarTopology: typeof saved.showSidebarTopology === "boolean" ? saved.showSidebarTopology : true,
  // Installs from before the guide existed already have a server: don't greet them as new.
  onboarding:
    saved.onboarding === "new" || saved.onboarding === "done"
      ? saved.onboarding
      : savedLastServer
        ? "done"
        : "new",
  tutorialStatus: normalizeTutorialStatus(saved.tutorialStatus),
  mobileUiV3: resolveMobileUiDefaultPolicy({
    savedMobileUiV3: saved.mobileUiV3,
    explicitClassicLocked: saved.mobileUiClassicLocked,
    policyVersion: saved.mobileUiDefaultPolicyVersion,
    urlOverride: urlMobileUiV3,
  }).mobileUiV3,
  defaultAgentMode: saved.defaultAgentMode === "term" ? "term" : "chat",
});

export function applyStatusIndicatorSkinAttribute(skin: StatusIndicatorSkin): void {
  const normalized = normalizeStatusIndicatorSkin(skin);
  if (typeof document !== "undefined" && typeof document.documentElement?.setAttribute === "function") {
    document.documentElement.setAttribute("data-status-skin", normalized);
  }
}

export function applyAgentIconThemeAttribute(themeId: string): void {
  const normalized = normalizeAgentIconThemeId(themeId);
  if (typeof document !== "undefined" && typeof document.documentElement?.setAttribute === "function") {
    document.documentElement.setAttribute("data-agent-icon-theme", normalized);
  }
}

applyStatusIndicatorSkinAttribute(settingsStore.get().statusIndicatorSkin);
applyAgentIconThemeAttribute(settingsStore.get().agentIconTheme);

export interface UpdateSettingsOptions {
  /** Set true when applying a remotely synced setting so we never re-POST an echo loop. */
  fromRemote?: boolean;
}

export function updateSettings(patch: Partial<AppSettings>, opts?: UpdateSettingsOptions): void {
  if (patch.showModifierHoldHints !== undefined) {
    modifierHintsExplicit = true;
  }
  if (patch.alertChimeOnlyLongTasks !== undefined) {
    alertChimeOnlyLongTasksExplicit = true;
  }
  if (patch.mobileUiV3 !== undefined) {
    mobileUiClassicLocked = !patch.mobileUiV3;
    mobileUiDefaultPolicyVersion = MOBILE_UI_DEFAULT_POLICY_VERSION;
  }
  const normalizedPatch: Partial<AppSettings> = {
    ...patch,
    ...(patch.statusIndicatorSkin !== undefined
      ? { statusIndicatorSkin: normalizeStatusIndicatorSkin(patch.statusIndicatorSkin) }
      : {}),
    ...(patch.agentIconTheme !== undefined
      ? { agentIconTheme: normalizeAgentIconThemeId(patch.agentIconTheme) }
      : {}),
  };
  let skinChanged = false;
  let iconThemeChanged = false;
  settingsStore.set((prev) => {
    if (
      normalizedPatch.statusIndicatorSkin !== undefined &&
      prev.statusIndicatorSkin !== normalizedPatch.statusIndicatorSkin
    ) {
      skinChanged = true;
    }
    if (
      normalizedPatch.agentIconTheme !== undefined &&
      prev.agentIconTheme !== normalizedPatch.agentIconTheme
    ) {
      iconThemeChanged = true;
    }
    const next = { ...prev, ...normalizedPatch };
    persistPrefs(next);
    if (normalizedPatch.theme) {
      applyThemeAttribute(normalizedPatch.theme);
    }
    if (normalizedPatch.statusIndicatorSkin !== undefined) {
      applyStatusIndicatorSkinAttribute(normalizedPatch.statusIndicatorSkin);
    }
    if (normalizedPatch.agentIconTheme !== undefined) {
      applyAgentIconThemeAttribute(normalizedPatch.agentIconTheme);
    }
    return next;
  });
  if (!opts?.fromRemote) {
    const appearancePatch: { statusIndicatorSkin?: StatusIndicatorSkin; agentIconTheme?: string } = {};
    if (normalizedPatch.statusIndicatorSkin !== undefined && skinChanged) {
      appearancePatch.statusIndicatorSkin = normalizedPatch.statusIndicatorSkin;
    }
    if (normalizedPatch.agentIconTheme !== undefined && iconThemeChanged) {
      appearancePatch.agentIconTheme = normalizedPatch.agentIconTheme;
    }
    if (Object.keys(appearancePatch).length > 0) {
      emitLocalAppearanceChange(appearancePatch, { immediate: true });
    }
  }
}

export function applyThemeAttribute(choice: ThemeChoice): void {
  const wantDark =
    choice === "dark" ||
    (choice === "system" &&
      typeof window !== "undefined" &&
      Boolean(window.matchMedia?.("(prefers-color-scheme: dark)")?.matches));
  // An installed theme may only offer one of light / dark: paint the variant it has.
  const mode = resolveThemeMode(wantDark ? "dark" : "light");
  if (typeof document !== "undefined") {
    document.documentElement.setAttribute("data-theme", mode);
    applyActiveTheme(mode);
    const themeMeta = document.querySelector('meta[name="theme-color"]');
    if (themeMeta) {
      const pack = getThemePack(themeStore.get().activeId);
      const page = pack?.preview[mode]?.page;
      themeMeta.setAttribute("content", page ?? (mode === "dark" ? "#0E0F12" : "#FFFFFF"));
    }
  }
}

registerThemeReapply(() => applyThemeAttribute(settingsStore.get().theme));

const answeredPrompts = createAnsweredPromptFence();
export const liveStore = createStore<LiveState>({
  link: "idle",
  hasSnapshot: false,
  devices: {},
  agents: {},
  spaces: {},
  direct: {},
  directMeta: {},
  hostProbeRttMs: {},
  rttMs: null,
  relayConnectMs: null,
  lastPongAt: null,
  tutorialServerSynced: false,
  lifecycle: null,
  lifecycleServerSynced: false,
  lifecycleLegacyFallback: false,
  rev: 0,
}, (prev, next) => {
  if (prev.agents === next.agents) return next;
  const agents = answeredPrompts.project(next.agents);
  return agents === next.agents ? next : { ...next, agents };
});

export function settleAgentPrompt(expected: Agent) {
  const current = findAgent(expected.key);
  if (!current?.interaction || promptIdentity(current) !== promptIdentity(expected)) return;
  answeredPrompts.settle(current);
  liveStore.set({ agents: answeredPrompts.project(liveStore.get().agents) });
}

const agentIndexCache = new WeakMap<Record<string, Agent[]>, ReadonlyMap<string, Agent>>();
const sortedAgentsCache = new WeakMap<Record<string, Agent[]>, readonly Agent[]>();

/** WeakMap-cached O(1) key -> Agent index shared across ShellMain, ShellTabs, ShellStatus, and lookups. */
export function getAgentByKeyIndex(byHost: Record<string, Agent[]>): ReadonlyMap<string, Agent> {
  const cached = agentIndexCache.get(byHost);
  if (cached) return cached;
  const map = new Map<string, Agent>();
  for (const list of Object.values(byHost)) {
    for (let i = 0; i < list.length; i += 1) {
      const a = list[i]!;
      map.set(a.key, a);
    }
  }
  agentIndexCache.set(byHost, map);
  return map;
}

export function allAgents(byHost: Record<string, Agent[]>): Agent[] {
  const cached = sortedAgentsCache.get(byHost);
  if (cached) return cached.slice();
  const out = Object.values(byHost).flat();
  out.sort(
    (a, b) =>
      STATUS_ORDER[a.status] - STATUS_ORDER[b.status] ||
      (b.statusSince ?? b.updatedAt) - (a.statusSince ?? a.updatedAt),
  );
  sortedAgentsCache.set(byHost, out);
  return out.slice();
}

/** O(1) cached key lookup without flattening/sorting or scanning all hosts on misses. */
export function lookupAgentByKey(
  byHost: Record<string, Agent[]>,
  key: string | null | undefined,
): Agent | undefined {
  if (!key) return undefined;
  return getAgentByKeyIndex(byHost).get(key);
}

export function findAgent(key: string): Agent | undefined {
  return lookupAgentByKey(liveStore.get().agents, key);
}

const ACTION_REQUIRED_TITLE_PREFIX_RE = /^\s*action\s+required\s*[|｜:：]\s*/i;

/** Gently strips transient Codex terminal prefixes (`Action Required | ` / `Action Required: `) without hiding blocked status. */
export function stripActionRequiredPrefix(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const stripped = trimmed.replace(ACTION_REQUIRED_TITLE_PREFIX_RE, "").trim();
  return stripped || undefined;
}

export function agentTitle(a: Pick<Agent, "name" | "title" | "localId" | "harness">): string {
  const nameRaw = unwrapEnvelopeTitle(a.name);
  const cleanName = stripActionRequiredPrefix(nameRaw);
  if (cleanName) return cleanName;
  const titleRaw = unwrapEnvelopeTitle(a.title);
  const cleanTitle = stripActionRequiredPrefix(titleRaw);
  if (cleanTitle) return cleanTitle;
  return a.harness || nameRaw || titleRaw || a.localId;
}

export function agentSpace(a: Pick<Agent, "where">): string | undefined {
  if (!a.where) return undefined;
  const slash = a.where.indexOf(" / ");
  return slash >= 0 ? a.where.slice(0, slash).trim() : a.where.trim();
}

export function spacedTitle(a: Agent): string {
  const sp = agentSpace(a);
  const t = agentTitle(a);
  return sp && !t.startsWith(sp) ? `${sp} · ${t}` : t;
}

export function relTime(ts: number): string {
  const sec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (sec < 45) return "刚刚";
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} 分钟前`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr} 小时前`;
  return `${Math.floor(hr / 24)} 天前`;
}

export function greeting(): string {
  const h = new Date().getHours();
  if (h < 6) return "夜深啦";
  if (h < 11) return "早上好";
  if (h < 14) return "中午好";
  if (h < 18) return "下午好";
  return "晚上好";
}

export const STATUS_LABEL: Record<AgentStatus, string> = {
  working: "工作中",
  blocked: "需要你",
  done: "已完成",
  idle: "空闲",
  unknown: "未知",
};
