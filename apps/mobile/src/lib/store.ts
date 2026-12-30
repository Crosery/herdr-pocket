import { normalizePhoneOrder, type PhoneTab } from "./phoneNavigation.ts";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { create } from "zustand";
import { createJSONStorage, persist, type StateStorage } from "zustand/middleware";
import {
  DEFAULT_AGENT_ICON_THEME_ID,
  DEFAULT_STATUS_INDICATOR_SKIN,
  isLiveAvatarId,
  normalizeAgentIconThemeId,
  normalizeLiveAvatarRigConfig,
  normalizeStatusIndicatorSkin,
  type Agent,
  type ChatDisplayMode,
  type Device,
  type LiveAvatarRigConfigV1,
  type PortalDisplayMode,
  type StatusIndicatorSkin,
  type TutorialStatus,
  type UpdateChannel,
  type UserLifecycleState,
} from "@herdr-pocket/protocol";
import { fitPersistenceBudget } from "./persistenceBudget.ts";
import {
  MOBILE_PINNED_AGENTS_MAX,
  MOBILE_RECENT_AGENTS_MAX,
  normalizeAgentKeyList,
  normalizeMobileAgentQuickFilter,
  pushRecentAgentKey,
  togglePinnedAgentKey,
  type MobileAgentQuickFilter,
} from "./mobileQuickSessions.ts";
import { normalizeActiveSpaceScope, type ActiveSpaceScope } from "./mobileProjectLocator.ts";
import { normalizeMobileCompanionId } from "./mobileCompanion";
import type { TermKeyLayout } from "./termkeys";
import { clampTermFontSize, normalizeTermViewMode, type TermViewMode } from "./terminalZoom";
import { DEFAULT_MOBILE_UI_V3, MOBILE_UI_DEFAULT_POLICY_VERSION, resolveMobileUiDefaultPolicy } from "./mobileUiDefaultPolicy.ts";

export const safeAsyncStorage: StateStorage = {
  getItem: async (name) => {
    try {
      return await AsyncStorage.getItem(name);
    } catch {
      return null;
    }
  },
  setItem: async (name, value) => {
    try {
      await AsyncStorage.setItem(name, value);
    } catch {
      /* ignore SQLite/CursorWindow quota errors */
    }
  },
  removeItem: async (name) => {
    try {
      await AsyncStorage.removeItem(name);
    } catch {
      /* ignore */
    }
  },
};

export type ThemeMode = "system" | "light" | "dark";
export type MobilePortalControlMode = "trackpad" | "touch" | "view";
export type DefaultAgentMode = "chat" | "terminal";

export function normalizeMobilePortalControlMode(raw: unknown): MobilePortalControlMode {
  return raw === "touch" || raw === "view" ? raw : "trackpad";
}

export function normalizeDefaultAgentMode(raw: unknown): DefaultAgentMode {
  return raw === "terminal" ? "terminal" : "chat";
}

export function normalizeAgentGrouping(raw: unknown): "space" | "status" {
  return raw === "space" ? "space" : "status";
}

export function normalizeFoldedGroups(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item === "string" && item.trim() && !seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

export const VOICEPRINT_MODEL_VERSION = "eres2netv2-voxlock-v2";

export interface SavedVoiceprint {
  embedding: number[];
  prototypes?: number[][];
  modelVersion?: string;
  hasSample?: boolean;
  route?: string;
  snrDb?: number;
  seconds: number;
  consistency: number;
  createdAt: number;
}

/** A newer app release found on GitHub (see lib/update.ts). */
export interface ReleaseInfo {
  version: string;
  /** APK download URL; empty when the release has no Android asset yet. */
  url: string;
  fileName: string;
  size: number;
  /** The APK's SHA-256 from the release, when known; the download is checked against it. */
  sha256?: string;
  /** Release page, for reading or downloading by hand. */
  page: string;
  notes: string;
  /** True when this release is a pre-release build (e.g. `0.3.12-beta.1`). */
  prerelease?: boolean;
  /** Channel used when discovering this release (`"stable"` or `"beta"`). */
  channel?: UpdateChannel;
}

interface SettingsState {
  /** Relay base URL, e.g. https://pocket.example.com, or mock://demo. Null until set up. */
  server: string | null;
  /** Last real relay this phone paired with; kept across sign-out so re-pairing only needs a code. */
  lastServer: string | null;
  deviceId: string | null;
  deviceName: string | null;
  themeMode: ThemeMode;
  textScale: number;
  chatDisplayMode: ChatDisplayMode;
  portalDisplayMode: PortalDisplayMode;
  /** Persisted remote desktop pointer interaction mode on mobile (`trackpad` | `touch` | `view`). */
  portalControlMode: MobilePortalControlMode;
  /** Whether the one-time non-intrusive trackpad gesture tip has been dismissed. */
  portalTrackpadHintSeen: boolean;
  showShells: boolean;
  /** Agent list device switcher: a host deviceId, or null for all hosts. */
  hostFilter: string | null;
  /** Agent list groups the person folded (status keys, or `space:<host>:<name>` in the space view). */
  foldedGroups: string[];
  /** Agent list layout: one group per computer space, or one per status. */
  agentGrouping: "space" | "status";
  /** Default view when opening a coding session (`"chat"` or `"terminal"`). */
  defaultAgentMode: DefaultAgentMode;
  /** Computer the last agent was created on; the create sheet opens there when nothing else is asked for. */
  lastCreateHost: string | null;
  /** Accessory key bar order/visibility (normalise with normalizeTermKeyLayout). */
  termKeys: TermKeyLayout | null;
  /** Terminal keyboard button opens the phone's own key panel ("pad") or the system input method. */
  termInput: "pad" | "system";
  /** Key row height of that panel in dp (clampPadRow). */
  termPadRow: number;
  /** Enable Kitty Keyboard Protocol (`CSI u`) enhanced encoding in the mobile terminal keyboard. */
  termKittyKeys: boolean;
  /** Persisted mobile terminal pinch-to-zoom font size in dp (null uses default readable size). */
  termFontSize: number | null;
  /** Persisted mobile terminal view mode (`"fit"` or `"read"`, null auto-selects by column count). */
  termViewMode: TermViewMode | null;
  /** Background alerts (a resident service keeps the push channel open). */
  alertsOn: boolean;
  alertBlocked: boolean;
  alertDone: boolean;
  /** Whether the notification permission was asked once already. */
  alertsAsked: boolean;
  /** In-app update: channel (`"stable"` default, `"beta"` opt-in), auto-prompt opt-in (default OFF on mobile), last check, found release, and prompted version. */
  updateChannel: UpdateChannel;
  updateAutoPrompt: boolean;
  updateCheckedAt: number;
  updateRelease: ReleaseInfo | null;
  updatePrompted: string | null;
  /** On-device call denoising and owner voiceprint filter. */
  voiceDenoise: boolean;
  voiceFilter: boolean;
  voiceThreshold: number;
  voiceTier: "auto" | "denoise" | "sv" | "tse";
  voiceFirstSpeaker: boolean;
  voiceprint: SavedVoiceprint | null;
  /** First-run real-UI walkthrough progress synced monotonically with the relay (0=new, 1=skipped, 2=done). */
  tutorialStatus: TutorialStatus;
  /** Last active walkthrough step index persisted across Android Activity recreation (0..3). */
  walkthroughStep: number;
  /** Default focused minimal Mobile UI (reversible to Classic from Settings). */
  mobileUiV3: boolean;
  mobileUiClassicLocked: boolean;
  mobileUiDefaultPolicyVersion: number;
  /** Local by design: reordering one phone must not rearrange another device. */
  phoneTabOrder: PhoneTab[];
  confirmBrowserLinks: boolean;
  /** Selected mobile living companion character ID (e.g. `xiaoyang`, `xiaoyang-color`, `kuro-cat`, or `live-rig:*`). */
  companionId: string;
  /** Preserved built-in static companion ID for clean fallback when experimental dynamic studio is OFF. */
  lastBuiltInCompanionId: string;
  /** Experimental 2.5D pure-white-background dynamic avatar studio flag (default false). */
  liveAvatarDiyEnabled: boolean;
  /** Synced 2.5D dynamic avatar rig descriptor (active when `liveAvatarDiyEnabled === true`). */
  liveAvatarRig: LiveAvatarRigConfigV1 | null;
  /** Optional user-customizable assistant display name (empty string defaults to `"小羊"`). */
  assistantCustomName: string;
  /** Selected visual skin for live agent status indicators (default `"equalizer"`). */
  statusIndicatorSkin: StatusIndicatorSkin;
  /** Selected agent icon theme ID (default `"default"`, Official brand vectors). */
  agentIconTheme: string;
  /** Most recently opened agent keys on the current server (MRU order, persisted). */
  recentAgentKeys: string[];
  /** User-pinned agent keys on the current server (pin order, persisted). */
  pinnedAgentKeys: string[];
  /** Active project/space scope filter on the current server (cleared on server switch / sign-out). */
  activeSpaceScope: ActiveSpaceScope | null;
  /** Active Agents quick filter (e.g. `"done"` / `"active"` / `"blocked"`) on the current server. */
  agentQuickFilter: MobileAgentQuickFilter;
  hydrated: boolean;
  set: (patch: Partial<Omit<SettingsState, "set" | "hydrated" | "signOut" | "recordRecentAgentKey" | "togglePinnedAgentKey">>) => void;
  recordRecentAgentKey: (key: string) => void;
  togglePinnedAgentKey: (key: string) => void;
  signOut: () => void;
}

export const useSettings = create<SettingsState>()(
  persist(
    (set) => ({
      server: null,
      lastServer: null,
      deviceId: null,
      deviceName: null,
      themeMode: "system",
      textScale: 1,
      chatDisplayMode: "standard",
      portalDisplayMode: "collapsed",
      portalControlMode: "trackpad",
      portalTrackpadHintSeen: false,
      showShells: false,
      hostFilter: null,
      foldedGroups: [],
      agentGrouping: "status",
      defaultAgentMode: "chat",
      lastCreateHost: null,
      termKeys: null,
      termInput: "pad",
      termPadRow: 34,
      termKittyKeys: false,
      termFontSize: null,
      termViewMode: null,
      alertsOn: true,
      alertBlocked: true,
      alertDone: true,
      alertsAsked: false,
      updateChannel: "stable",
      updateAutoPrompt: false,
      updateCheckedAt: 0,
      updateRelease: null,
      updatePrompted: null,
      voiceDenoise: true,
      voiceFilter: true,
      voiceThreshold: 0.38,
      voiceTier: "auto",
      voiceFirstSpeaker: false,
      voiceprint: null,
      tutorialStatus: 0,
      walkthroughStep: 0,
      mobileUiV3: DEFAULT_MOBILE_UI_V3,
      mobileUiClassicLocked: false,
      mobileUiDefaultPolicyVersion: MOBILE_UI_DEFAULT_POLICY_VERSION,
      phoneTabOrder: normalizePhoneOrder(null),
      confirmBrowserLinks: false,
      companionId: "xiaoyang-color",
      lastBuiltInCompanionId: "xiaoyang-color",
      liveAvatarDiyEnabled: false,
      liveAvatarRig: null,
      assistantCustomName: "",
      statusIndicatorSkin: DEFAULT_STATUS_INDICATOR_SKIN,
      agentIconTheme: DEFAULT_AGENT_ICON_THEME_ID,
      recentAgentKeys: [],
      pinnedAgentKeys: [],
      activeSpaceScope: null,
      agentQuickFilter: null,
      hydrated: false,
      set: (patch) =>
        set((prev) => ({
          ...patch,
          ...("server" in patch && patch.server !== prev.server
            ? {
                recentAgentKeys:
                  "recentAgentKeys" in patch
                    ? normalizeAgentKeyList(patch.recentAgentKeys, MOBILE_RECENT_AGENTS_MAX)
                    : [],
                pinnedAgentKeys:
                  "pinnedAgentKeys" in patch
                    ? normalizeAgentKeyList(patch.pinnedAgentKeys, MOBILE_PINNED_AGENTS_MAX)
                    : [],
                activeSpaceScope:
                  "activeSpaceScope" in patch ? normalizeActiveSpaceScope(patch.activeSpaceScope) : null,
                agentQuickFilter:
                  "agentQuickFilter" in patch ? normalizeMobileAgentQuickFilter(patch.agentQuickFilter) : null,
              }
            : {
                ...("recentAgentKeys" in patch
                  ? { recentAgentKeys: normalizeAgentKeyList(patch.recentAgentKeys, MOBILE_RECENT_AGENTS_MAX) }
                  : {}),
                ...("pinnedAgentKeys" in patch
                  ? { pinnedAgentKeys: normalizeAgentKeyList(patch.pinnedAgentKeys, MOBILE_PINNED_AGENTS_MAX) }
                  : {}),
                ...("activeSpaceScope" in patch
                  ? { activeSpaceScope: normalizeActiveSpaceScope(patch.activeSpaceScope) }
                  : {}),
                ...("agentQuickFilter" in patch
                  ? { agentQuickFilter: normalizeMobileAgentQuickFilter(patch.agentQuickFilter) }
                  : {}),
              }),
          ...("companionId" in patch && typeof patch.companionId === "string" && patch.companionId
            ? isLiveAvatarId(patch.companionId)
              ? { companionId: patch.companionId }
              : {
                  companionId: normalizeMobileCompanionId(patch.companionId),
                  lastBuiltInCompanionId: normalizeMobileCompanionId(patch.companionId),
                }
            : {}),
          ...("liveAvatarRig" in patch
            ? {
                liveAvatarRig:
                  patch.liveAvatarRig === null
                    ? null
                    : (normalizeLiveAvatarRigConfig(patch.liveAvatarRig) ?? null),
              }
            : {}),
          ...("statusIndicatorSkin" in patch
            ? { statusIndicatorSkin: normalizeStatusIndicatorSkin(patch.statusIndicatorSkin) }
            : {}),
          ...("agentIconTheme" in patch
            ? { agentIconTheme: normalizeAgentIconThemeId(patch.agentIconTheme) }
            : {}),
          ...("portalControlMode" in patch
            ? { portalControlMode: normalizeMobilePortalControlMode(patch.portalControlMode) }
            : {}),
          ...("defaultAgentMode" in patch
            ? { defaultAgentMode: normalizeDefaultAgentMode(patch.defaultAgentMode) }
            : {}),
          ...("agentGrouping" in patch
            ? { agentGrouping: normalizeAgentGrouping(patch.agentGrouping) }
            : {}),
          ...("phoneTabOrder" in patch ? { phoneTabOrder: normalizePhoneOrder(patch.phoneTabOrder) } : {}),
          ...("foldedGroups" in patch
            ? { foldedGroups: normalizeFoldedGroups(patch.foldedGroups) }
            : {}),
          ...("termFontSize" in patch
            ? { termFontSize: patch.termFontSize === null ? null : clampTermFontSize(patch.termFontSize) }
            : {}),
          ...("termViewMode" in patch
            ? { termViewMode: normalizeTermViewMode(patch.termViewMode) }
            : {}),
          ...("mobileUiV3" in patch && typeof patch.mobileUiV3 === "boolean"
            ? { mobileUiClassicLocked: !patch.mobileUiV3, mobileUiDefaultPolicyVersion: MOBILE_UI_DEFAULT_POLICY_VERSION }
            : {}),
          ...("walkthroughStep" in patch
            ? {
                walkthroughStep:
                  typeof patch.walkthroughStep === "number" && Number.isFinite(patch.walkthroughStep)
                    ? Math.max(0, Math.min(3, Math.trunc(patch.walkthroughStep)))
                    : 0,
              }
            : {}),
        })),
      recordRecentAgentKey: (key) =>
        set((s) => {
          const next = pushRecentAgentKey(s.recentAgentKeys, key, MOBILE_RECENT_AGENTS_MAX);
          if (next.length === s.recentAgentKeys.length && next.every((item, idx) => item === s.recentAgentKeys[idx])) {
            return s;
          }
          return { recentAgentKeys: next };
        }),
      togglePinnedAgentKey: (key) =>
        set((s) => ({
          pinnedAgentKeys: togglePinnedAgentKey(s.pinnedAgentKeys, key, MOBILE_PINNED_AGENTS_MAX),
        })),
      signOut: () =>
        set((s) => ({
          server: null,
          deviceId: null,
          deviceName: null,
          hostFilter: null,
          walkthroughStep: 0,
          recentAgentKeys: [],
          pinnedAgentKeys: [],
          activeSpaceScope: null,
          agentQuickFilter: null,
          lastServer: s.server && !s.server.startsWith("mock://") ? s.server : s.lastServer,
        })),
    }),
    {
      name: "herdr-pocket.settings",
      storage: createJSONStorage(() => safeAsyncStorage),
      partialize: ({ hydrated: _h, set: _s, signOut: _o, recordRecentAgentKey: _r, togglePinnedAgentKey: _p, ...rest }) => rest,
      onRehydrateStorage: () => (rehydrated) => {
        const rawCompanion = rehydrated?.companionId;
        const normalizedCompanion =
          typeof rawCompanion === "string" && isLiveAvatarId(rawCompanion)
            ? rawCompanion
            : normalizeMobileCompanionId(rawCompanion);
        const uiPolicy = resolveMobileUiDefaultPolicy({ savedMobileUiV3: rehydrated?.mobileUiV3, explicitClassicLocked: rehydrated?.mobileUiClassicLocked, policyVersion: rehydrated?.mobileUiDefaultPolicyVersion });
        useSettings.setState({
          hydrated: true,
          mobileUiV3: uiPolicy.mobileUiV3, mobileUiClassicLocked: uiPolicy.mobileUiClassicLocked, mobileUiDefaultPolicyVersion: uiPolicy.mobileUiDefaultPolicyVersion,
          companionId: normalizedCompanion,
          lastBuiltInCompanionId: normalizeMobileCompanionId(rehydrated?.lastBuiltInCompanionId),
          liveAvatarDiyEnabled: rehydrated?.liveAvatarDiyEnabled === true,
          liveAvatarRig:
            rehydrated?.liveAvatarRig !== undefined
              ? (normalizeLiveAvatarRigConfig(rehydrated.liveAvatarRig) ?? null)
              : null,
          statusIndicatorSkin: normalizeStatusIndicatorSkin(rehydrated?.statusIndicatorSkin),
          agentIconTheme: normalizeAgentIconThemeId(rehydrated?.agentIconTheme),
          portalControlMode: normalizeMobilePortalControlMode(rehydrated?.portalControlMode),
          defaultAgentMode: normalizeDefaultAgentMode(rehydrated?.defaultAgentMode),
          agentGrouping: normalizeAgentGrouping(rehydrated?.agentGrouping),
          foldedGroups: normalizeFoldedGroups(rehydrated?.foldedGroups),
          phoneTabOrder: normalizePhoneOrder(rehydrated?.phoneTabOrder),
          confirmBrowserLinks: rehydrated?.confirmBrowserLinks === true,
          portalTrackpadHintSeen: rehydrated?.portalTrackpadHintSeen === true,
          termKittyKeys: rehydrated?.termKittyKeys === true,
          termFontSize:
            typeof rehydrated?.termFontSize === "number" && Number.isFinite(rehydrated.termFontSize)
              ? clampTermFontSize(rehydrated.termFontSize)
              : null,
          termViewMode: normalizeTermViewMode(rehydrated?.termViewMode),
          walkthroughStep:
            typeof rehydrated?.walkthroughStep === "number" && Number.isFinite(rehydrated.walkthroughStep)
              ? Math.max(0, Math.min(3, Math.trunc(rehydrated.walkthroughStep)))
              : 0,
          recentAgentKeys: normalizeAgentKeyList(rehydrated?.recentAgentKeys, MOBILE_RECENT_AGENTS_MAX),
          pinnedAgentKeys: normalizeAgentKeyList(rehydrated?.pinnedAgentKeys, MOBILE_PINNED_AGENTS_MAX),
          activeSpaceScope: normalizeActiveSpaceScope(rehydrated?.activeSpaceScope),
          agentQuickFilter: normalizeMobileAgentQuickFilter(rehydrated?.agentQuickFilter),
        });
      },
    },
  ),
);

export type LinkStatus = "idle" | "connecting" | "online" | "offline" | "unauthorized";

interface LiveState {
  link: LinkStatus;
  hasSnapshot: boolean;
  rttMs: number | null;
  self: Device | null;
  devices: Record<string, Device>;
  /** Agents keyed by host deviceId. */
  agents: Record<string, Agent[]>;
  lastError: string | null;
  /** Computers this phone reaches directly (no relay): device id -> the address used. */
  direct: Record<string, string>;
  /** True once the relay has sent welcome.tutorialStatus for this connection. */
  tutorialServerSynced: boolean;
  /** Manual replay trigger from Settings. */
  tutorialReplayOpen: boolean;
  /** Server-persisted assistant onboarding & announcements lifecycle state. */
  lifecycle: UserLifecycleState | null;
  /** True once the relay has delivered welcome.lifecycle (or legacy fallback settled). */
  lifecycleServerSynced: boolean;
  /** True only when paired to an older relay that lacks /v1/lifecycle. */
  lifecycleLegacyFallback: boolean;
  /** Manual reopen trigger for the 3-step assistant onboarding modal. */
  assistantOnboardingOpen: boolean;
  reset: () => void;
}

export const useLive = create<LiveState>()((set) => ({
  link: "idle",
  hasSnapshot: false,
  rttMs: null,
  self: null,
  devices: {},
  agents: {},
  lastError: null,
  direct: {},
  tutorialServerSynced: false,
  tutorialReplayOpen: false,
  lifecycle: null,
  lifecycleServerSynced: false,
  lifecycleLegacyFallback: false,
  assistantOnboardingOpen: false,
  reset: () =>
    set({
      link: "idle",
      hasSnapshot: false,
      rttMs: null,
      self: null,
      devices: {},
      agents: {},
      lastError: null,
      direct: {},
      tutorialServerSynced: false,
      tutorialReplayOpen: false,
      lifecycle: null,
      lifecycleServerSynced: false,
      lifecycleLegacyFallback: false,
      assistantOnboardingOpen: false,
    }),
}));

export function mergeMobileTutorialStatus(local: TutorialStatus, incoming: unknown): TutorialStatus {
  const n = incoming === 2 ? 2 : incoming === 1 ? 1 : 0;
  return (n > local ? n : local) as TutorialStatus;
}

export function allAgents(agents: Record<string, Agent[]>): Agent[] {
  return Object.values(agents).flat();
}

// Each relay update replaces the host map. Keep one-off lookups cheap and
// build a first-match index only if the same snapshot is queried again.
const agentIndexes = new WeakMap<Record<string, Agent[]>, Map<string, Agent> | null>();

export function findAgent(key: string): Agent | undefined {
  const { agents } = useLive.getState();
  let index = agentIndexes.get(agents);
  if (index === undefined) {
    agentIndexes.set(agents, null);
    for (const list of Object.values(agents)) {
      const agent = list.find((a) => a.key === key);
      if (agent) return agent;
    }
    return undefined;
  }
  if (index === null) {
    index = new Map();
    for (const list of Object.values(agents)) {
      for (const agent of list) {
        const id = agent.key;
        if (!index.has(id)) index.set(id, agent);
      }
    }
    agentIndexes.set(agents, index);
  }
  return index.get(key);
}

/**
 * Where a message sent from this phone is: on its way, typed into the agent,
 * waiting behind the agent's turn, unconfirmed, or not delivered (see lib/outbox.ts).
 */
export type SendState = "sending" | "sent" | "queued" | "uncertain" | "failed";

export interface PendingAttachmentMeta {
  id: string;
  kind: "image" | "file";
  name: string;
  mime: string;
  bytes: number;
  uri?: string;
  previewUri?: string;
}

export interface PendingUploadProgress {
  pct: number;
  fileName?: string;
  fileIndex?: number;
  fileCount?: number;
  mode?: "direct" | "relay";
}

/** A message sent from this phone, shown at once and followed until the agent's conversation shows it. */
export interface PendingSend {
  id: string;
  /** What the person wrote (without the picture paths the agent got). */
  text: string;
  ts: number;
  /** Image URIs of the pictures sent with it, for thumbnails. */
  pictures?: string[];
  /** Metadata for attached images/files shown on the pending bubble while uploading or queued. */
  attachments?: PendingAttachmentMeta[];
  /** Transient live upload progress (`0..100`) while uploading attachments; stripped before persistence. */
  uploadProgress?: PendingUploadProgress;
  /** Exact wire text submitted to the host terminal (including uploaded file paths). */
  deliveredText?: string;
  /** Remote file paths returned by `terminal.put` for attached pictures. */
  uploadedPaths?: string[];
  state: SendState;
  /** The computer's send-queue id, matched against its `queue` stream events. */
  queueId?: string;
  /** It arrived during a turn: the agent's program holds it until the turn ends. */
  waiting?: boolean;
  /** When the computer took it. */
  sentAt?: number;
  /** Why it was not delivered. */
  error?: string;
  /** Id of the conversation's own copy, once it showed up: the bubble is that message from then on. */
  echo?: string;
  /** Snapshot of pre-existing conversation event IDs at send time (prevents false-matching earlier turns, CLI-P1-02). */
  baselineIds?: string[];
  /** Host's exact wall clock (`Date.now()`) returned by `terminal.send` immediately before PTY injection. */
  hostTs?: number;
  /** Latest known Uniflo event ID on the host immediately before PTY injection. */
  baselineEventId?: string;
  /** Latest known monotonic numeric Uniflo `pos` on the host immediately before PTY injection. */
  baselinePos?: number;
  /** Uniflo session key bound on the host immediately before PTY injection. */
  sessionKey?: string;
  /** Target host/instance fence snapshotted when the send was created (prevents cross-instance retry/ACK drift). */
  deviceId?: string;
  expectedSessionKey?: string;
  expectedProgramPid?: number;
  harness?: string;
  requireAgent?: boolean;
}

interface PendingState {
  byAgent: Record<string, PendingSend[]>;
  /** Adds a message in the `sending` state; returns its id. */
  add: (
    agentKey: string,
    text: string,
    pictures?: string[],
    baselineIds?: string[],
    attachments?: PendingAttachmentMeta[],
  ) => string;
  update: (agentKey: string, id: string, patch: Partial<Omit<PendingSend, "id">>) => void;
  drop: (agentKey: string, ids: string[]) => void;
  clearAgent: (agentKey: string) => void;
  clearAll: () => void;
}

const INTERRUPTED_PENDING_ERROR = "应用重启前结果待确认";

function compactPendingByAgent(byAgent: Record<string, PendingSend[]>): Record<string, PendingSend[]> {
  const out: Record<string, PendingSend[]> = {};
  for (const [agentKey, list] of Object.entries(byAgent)) {
    if (!Array.isArray(list)) continue;
    const keep = list
      .filter((item) => item && item.state !== "sent" && !item.echo)
      .slice(-20)
      .map((item) => {
        const copy: PendingSend = { ...item };
        delete copy.uploadProgress;
        if (Array.isArray(copy.attachments)) {
          copy.attachments = copy.attachments.map(({ previewUri: _p, ...rest }) => ({ ...rest }));
        }
        // Keep baselineIds bounded in persistence so storage stays lean.
        if (copy.baselineIds && copy.baselineIds.length > 64) {
          copy.baselineIds = copy.baselineIds.slice(-64);
        }
        return copy;
      });
    if (keep.length) out[agentKey] = keep;
  }
  return fitPersistenceBudget(out, item => item.ts, item => {
    delete item.pictures;
  });
}

export function rehydratePendingByAgent(byAgent: unknown): Record<string, PendingSend[]> {
  if (!byAgent || typeof byAgent !== "object" || Array.isArray(byAgent)) return {};
  const out: Record<string, PendingSend[]> = {};
  for (const [agentKey, list] of Object.entries(byAgent as Record<string, unknown>)) {
    if (!Array.isArray(list)) continue;
    const restored: PendingSend[] = [];
    for (const raw of list) {
      if (!raw || typeof raw !== "object") continue;
      const item = raw as PendingSend;
      if (typeof item.id !== "string" || typeof item.text !== "string") continue;
      if (item.state === "sent" || item.echo) continue;
      const validTs = typeof item.ts === "number" && Number.isFinite(item.ts) ? item.ts : Date.now();
      const base: PendingSend = {
        ...item,
        ts: validTs,
        uploadProgress: undefined,
        ...(Array.isArray(item.pictures) ? { pictures: item.pictures.filter((u): u is string => typeof u === "string") } : { pictures: undefined }),
        ...(Array.isArray(item.attachments)
          ? {
              attachments: item.attachments.filter(
                (a): a is PendingAttachmentMeta =>
                  Boolean(a && typeof a === "object" && typeof a.id === "string" && typeof a.name === "string"),
              ),
            }
          : { attachments: undefined }),
        ...(Array.isArray(item.baselineIds) ? { baselineIds: item.baselineIds.filter((b): b is string => typeof b === "string") } : { baselineIds: undefined }),
        ...(typeof item.hostTs === "number" && Number.isFinite(item.hostTs) ? { hostTs: item.hostTs } : { hostTs: undefined }),
        ...(typeof item.baselineEventId === "string" && item.baselineEventId ? { baselineEventId: item.baselineEventId } : { baselineEventId: undefined }),
        ...(typeof item.baselinePos === "number" && Number.isFinite(item.baselinePos) ? { baselinePos: item.baselinePos } : { baselinePos: undefined }),
        ...(typeof item.sessionKey === "string" && item.sessionKey ? { sessionKey: item.sessionKey } : { sessionKey: undefined }),
        ...(typeof item.deviceId === "string" && item.deviceId ? { deviceId: item.deviceId } : { deviceId: undefined }),
        ...(typeof item.expectedSessionKey === "string" && item.expectedSessionKey ? { expectedSessionKey: item.expectedSessionKey } : { expectedSessionKey: undefined }),
        ...(typeof item.expectedProgramPid === "number" && Number.isFinite(item.expectedProgramPid) && item.expectedProgramPid > 0 ? { expectedProgramPid: Math.trunc(item.expectedProgramPid) } : { expectedProgramPid: undefined }),
        ...(typeof item.harness === "string" && item.harness ? { harness: item.harness } : { harness: undefined }),
        ...(item.requireAgent === true ? { requireAgent: true } : { requireAgent: undefined }),
      };
      restored.push(
        base.state === "sending"
          ? { ...base, state: "uncertain", error: INTERRUPTED_PENDING_ERROR }
          : base,
      );
    }
    if (restored.length) out[agentKey] = restored.slice(-20);
  }
  return out;
}

/**
 * Merges sanitized persisted pending sends with any sends created before AsyncStorage
 * finished hydrating (CLI-P1-11: immutable merge, current wins on ID conflict).
 */
export function mergePendingByAgent(
  persisted: Record<string, PendingSend[]>,
  current: Record<string, PendingSend[]>,
): Record<string, PendingSend[]> {
  const out: Record<string, PendingSend[]> = {};
  const allKeys = new Set([...Object.keys(persisted), ...Object.keys(current)]);
  for (const key of allKeys) {
    const pList = persisted[key] ?? [];
    const cList = current[key] ?? [];
    if (!pList.length && !cList.length) continue;
    const byId = new Map<string, PendingSend>();
    for (const item of pList) byId.set(item.id, item);
    for (const item of cList) byId.set(item.id, item);
    const combined = [...byId.values()].sort((a, b) => a.ts - b.ts).slice(-20);
    if (combined.length) out[key] = combined;
  }
  return out;
}

export const usePending = create<PendingState>()(
  persist(
    (set) => ({
      byAgent: {},
      add: (agentKey, text, pictures, baselineIds, attachments) => {
        const id = `pending-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        set((s) => ({
          byAgent: {
            ...s.byAgent,
            [agentKey]: [
              ...(s.byAgent[agentKey] ?? []),
              {
                id,
                text,
                ts: Date.now(),
                pictures: pictures?.length ? pictures : undefined,
                ...(attachments?.length ? { attachments } : {}),
                ...(baselineIds !== undefined ? { baselineIds: baselineIds.slice(-64) } : {}),
                state: "sending" as const,
              },
            ].slice(-20),
          },
        }));
        return id;
      },
      update: (agentKey, id, patch) =>
        set((s) => {
          const list = s.byAgent[agentKey];
          if (!list?.some((x) => x.id === id)) return s;
          return {
            byAgent: {
              ...s.byAgent,
              [agentKey]: list.map((x) => (x.id === id ? { ...x, ...patch } : x)),
            },
          };
        }),
      drop: (agentKey, ids) =>
        set((s) => {
          const left = (s.byAgent[agentKey] ?? []).filter((x) => !ids.includes(x.id));
          const next = { ...s.byAgent };
          if (left.length) next[agentKey] = left;
          else delete next[agentKey];
          return { byAgent: next };
        }),
      clearAgent: (agentKey) =>
        set((s) => {
          if (!s.byAgent[agentKey]) return s;
          const next = { ...s.byAgent };
          delete next[agentKey];
          return { byAgent: next };
        }),
      clearAll: () => set({ byAgent: {} }),
    }),
    {
      name: "hp.mobile.pending.v1",
      storage: createJSONStorage(() => safeAsyncStorage),
      partialize: (s) => ({ byAgent: compactPendingByAgent(s.byAgent) }),
      merge: (persistedState, currentState) => {
        const rawByAgent =
          persistedState && typeof persistedState === "object" && !Array.isArray(persistedState)
            ? (persistedState as { byAgent?: unknown }).byAgent
            : undefined;
        const restored = rehydratePendingByAgent(rawByAgent);
        return {
          ...currentState,
          byAgent: mergePendingByAgent(restored, currentState.byAgent),
        };
      },
    },
  ),
);

export { showAppToast, useAppToast, type AppToastTone } from "./appToastStore.ts";
