import { memo, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentRef } from "react";
import * as ReactNative from "react-native";
import {
  Animated,
  Dimensions,
  Image,
  Modal,
  PanResponder,
  Platform,
  Pressable,
  ScrollView,
  TextInput as RNTextInput,
  useWindowDimensions,
  View,
  type TextStyle,
} from "react-native";
import { Text } from "react-native-paper";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import * as Clipboard from "expo-clipboard";
import * as Haptics from "expo-haptics";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { router } from "expo-router";
import {
  scheduleAfterMobileInteractions,
  type MobileInteractionRunner,
} from "../lib/mobileSessionEventsCache";
import {
  DEFAULT_QUOTA_WARN_REMAINING_PCT,
  OMP_MODEL_ROLES,
  OMP_QUICK_ROLE_CHIPS,
  PUT_LIMITS,
  applyTerminalModelFallback,
  buildChoiceSelectKeys,
  buildHarnessSwitchCommands,
  buildRewindReplayPrompt,
  clampThinkingLevel,
  classifyAgentErrorCategory,
  computeTurnTelemetry,
  fmtLatencyClean,
  fmtPctClean,
  formatOutputRate,
  formatEffortLabel,
  isModelSelectionCurrent,
  isModelSwitchConfirmed,
  codexSwitchTarget,
  matchesSwitchTarget,
  shouldQueueChatPrompt,
  createUsageRequests,
  mergeLiteUsageReport,
  sessionTotals,
  usageQuotaSummary,
  selectUsageProvider,
  extractRewindTurns,
  findModelOptionForModel,
  getRewindCapabilityInfo,
  isKnownAgentHarness,
  rewindSelection,
  inferAgentModelAndThinking,
  isNonReasoningModelName,
  isPlausibleModelId,
  normalizeSwitchHarness,
  resolveEffectiveModelId,
  sameModelId,
  sanitizePlausibleModelId,
  parseModelSwitchText,
  parseQuickResumeCommand,
  parseQuickRewindCommand,
  pickInlineQuotaSummary,
  resolveRewindTurnTarget,
  resolveThinkingLevelsForModel,
  restoreComposerDraftWithRewind,
  sameMessage,
  stripModelEffortSuffix,
  synthesizeFallbackAgentModels,
  type Agent,
  type AgentModelsResult,
  type AgentUsageReport,
  type ConvEvent,
  type InlineQuotaSummary,
  type InlineQuotaTone,
  type OmpModelRole,
  type QuotaAlertSeverity,
  type QuotaPaceStatus,
  type RestorableSession,
  type RewindMode,
  type SlashCommandItem,
  type TerminalStreamParams,
} from "@herdr-pocket/protocol";
import { loadAssistant, sendToAssistant, useAssistant } from "../lib/assistant";
import { call, subscribe, type RelayError } from "../lib/relay";
import { AGENT_SET_MODEL_RPC_TIMEOUT_MS, isMobileModelSwitchTimeoutError, reconcileMobileModelSwitchAfterTimeout } from "../lib/session";
import { addPictures, canPickImages, pickImages, type Attachment } from "../lib/attach";
import { clearMobileDraft, getMobileDraft, hydrateMobileDrafts, onDraftsHydrated, setMobileDraftPictures, setMobileDraftText } from "../lib/drafts";
import {
  cancelMobilePendingSwitch,
  enqueueMobilePrompt,
  ensureMobileQueueWatcher,
  getMobileSessionEvents,
  interruptAndSendMobileQueuedPrompt,
  isMobileAgentEffectivelyWorking,
  moveMobileQueuedPromptToTop,
  popMobileQueuedPromptForEdit,
  removeMobileQueuedPrompt,
  scheduleMobilePendingSwitch,
  runDrainTick,
  steerMobileQueuedPromptNow,
  subscribeMobileSessionEvents,
  useMobileQueue,
} from "../lib/chatQueue";
import { onQueueEvent, sendOut, useCapturedCommands } from "../lib/outbox";
import { subscribeMobileSessionReset, triggerMobileSessionReset } from "../lib/sessionReset";
import { DIRECT_TYPING_RETRY_MS, resolveDirectTypingFlushError } from "../lib/directTyping";
import { chunks, typingDiff } from "../lib/typing";
import { useLive, usePending, useSettings } from "../lib/store";
import { normalizeTermKeyLayout, TERM_KEYS, visibleTermKeys } from "../lib/termkeys";
import { compactNum, contextTokenLabel, money, relTime, shortPath } from "../lib/format";
import { TermScreen, type ScreenView, type ShownRow } from "../lib/termscreen";
import { splitTerminalSymbolRuns } from "../lib/termGlyphs";
import { harnessLook } from "../lib/harness";
import {
  buildMobileAskState,
  findOpenMobileQuestionToolCall,
  parseChoices,
  shouldMarkAskCallSubmitted,
  type Choice,
  type MobileQuestionEntry,
} from "../lib/choices";
import {
  builtinSlashCommands,
  classifySlashAction,
  extractSlashQuery,
  matchSlashCommands,
  mergeSlashCommands,
  normalizeLeadingBackslashCommand,
  slashCommandIconKind,
  type SlashIconKind,
} from "../lib/slashCommands";
import { getMobilePluginSlashCommands, useExtensions } from "../lib/extensions";
import { filterMobileTerminalQueuedItems, inferMobileFallbackContextLimit, type Row } from "../lib/chatFold";
import { MobileLightboxModal, type MobileLightboxItem } from "./MobileLightboxModal";
import { ModelBrandIcon } from "./ModelBrandIcon";
import { MobileTerminalModelButton } from "./MobileTerminalModelButton";
import { shouldShowModelPicker, shouldShowTerminalModelButton } from "../lib/terminalModeUi";
import { usePalette } from "../theme/theme";
import { agentStatusLabel, fonts, radius, space, statusColors, type Palette } from "../theme/tokens";
import {
  type MobileModelSwitchGuard,
  isEquivalentMobileModel,
  preserveMobileProviderQualifiedModel,
  reconcileMobilePostSwitchModel,
  reconcileMobileGuardOnAgentUpdate,
  mergeFetchedModelDataWithGuard,
} from "../lib/mobileModelSelection";
import { computeComposerBarMetrics, computePopupMaxHeight, horizontalPad, MOBILE_ACTION_SIZE, quotaResetLabel } from "../lib/layoutMetrics";
import {
  computeAgentComposerRowFit,
  resolveAgentQuotaChipTone,
  resolveAndroidAlreadyResized,
  resolveContextProgressColor,
  resolveQuotaPaceBadgeTone,
  resolveQuotaProgressColor,
} from "../lib/keyboardAvoidance";
import { canStartSheetSwipeDown, clampSheetDragOffset, shouldDismissSheetSwipe } from "../lib/sheetSwipe";
import { PocketKeyboardAvoidingView } from "./PocketKeyboardAvoidingView";
import { bumpKeyboardShowSeq, useKeyboardState } from "../lib/useKeyboardState";
import { TermKeyboard } from "./TermKeyboard";
import { EmptyState, IconTile, PocketToast, SendPill } from "./ui";
import { PocketActionSheet, PocketButton, PocketCheck, PocketChip, PocketDialog, PocketProgress, PocketSearch, PocketSheet, PocketSpinner, RowAction, type PocketIcon, type SheetAction } from "./pocket";
import { createPostSwitchModelRefresher } from "../lib/postSwitchModelRefresh";

function getDetailInteractionRunner(): MobileInteractionRunner | undefined {
  return (ReactNative as { InteractionManager?: { runAfterInteractions?: MobileInteractionRunner } }).InteractionManager
    ?.runAfterInteractions;
}

function mobileSlashGlyph(kind: SlashIconKind): keyof typeof MaterialCommunityIcons.glyphMap {
  switch (kind) {
    case "usage":
      return "gauge";
    case "context":
      return "layers-outline";
    case "help":
      return "help-circle-outline";
    case "keyboard":
      return "keyboard-outline";
    case "status":
      return "pulse";
    case "clear":
      return "eraser";
    case "compact":
      return "arrow-collapse-vertical";
    case "new":
      return "plus-circle-outline";
    case "history":
      return "history";
    case "branch":
      return "source-branch";
    case "share":
      return "share-variant-outline";
    case "exit":
      return "logout";
    case "model":
      return "cpu-64-bit";
    case "speed":
      return "lightning-bolt-outline";
    case "shield":
      return "shield-check-outline";
    case "memory":
      return "brain";
    case "auth":
      return "account-check-outline";
    case "settings":
      return "cog-outline";
    case "plan":
      return "compass-outline";
    case "review":
      return "magnify";
    case "git":
      return "source-commit";
    case "mcp":
      return "power-plug-outline";
    case "browser":
      return "web";
    case "schedule":
      return "clock-outline";
    case "workspace":
      return "folder-open-outline";
    case "goal":
      return "target";
    case "agents":
      return "robot-outline";
    case "skill":
      return "creation-outline";
    case "custom":
    default:
      return "tune-variant";
  }
}


// ---------------------------------------------------------------------------
// Terminal
// ---------------------------------------------------------------------------

const TERM_PAD = 12;
const READ_SIZE = 12.5;
const EMPTY_MOBILE_QUEUE: ReturnType<typeof useMobileQueue.getState>["byAgent"][string] = [];
const EMPTY_TERMINAL_QUEUED: readonly string[] = [];
const WAITING_CARD_CHROME_RESERVE_PX = 210;
const WAITING_CARD_MIN_HEIGHT_DEFAULT = 176;
const WAITING_CARD_MIN_HEIGHT_COMPACT = 136;
const WAITING_CARD_MIN_HEIGHT_KEYBOARD = 132;
const WAITING_CARD_MAX_HEIGHT_DEFAULT = 340;
const WAITING_CARD_MAX_HEIGHT_COMPACT = 236;
const WAITING_CARD_HEIGHT_RATIO_OPEN = 0.45;
const WAITING_CARD_HEIGHT_RATIO_KEYBOARD = 0.48;
/** Debounce delay after a turn completes (`working` -> `idle`/`done`) before issuing a background `agent.usage` (`lite: true`) refresh. */
const INLINE_QUOTA_POST_TURN_DEBOUNCE_MS = 600;
/** Single follow-up `lite: true` fetch delay when hostd's OAuth SWR cache starts cold (aligned with hostd's 3.5s CLI probe timeout). */
const INLINE_QUOTA_COLD_RETRY_MS = 4_000;
/** Maximum cached per-agent usage reports kept in module memory across Chat/Terminal tab switches. */
const MAX_CACHED_USAGE_REPORTS = 48;
/** Viewport width thresholds and pill max widths keeping inline OAuth quota pills legible without crushing phone headers. */
const NARROW_TERMINAL_HEADER_WIDTH = 380;
const TERMINAL_QUOTA_PILL_MAX_W_NARROW = 108;
const TERMINAL_QUOTA_PILL_MAX_W = 148;
const CHAT_QUOTA_COMPACT_MIN_WIDTH = 390;
/** Percentage denominator for normalized progress bar values (0..1). */
const QUOTA_PCT_MAX = 100;

interface MobileBtwCard {
  id: string;
  question: string;
  status: "loading" | "streaming" | "done" | "error";
  answer?: string;
  error?: string;
  model?: string;
  durationMs?: number;
}

function formatBtwDuration(ms?: number): string | null {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return null;
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function clipBtwText(text: string, max: number): string {
  const clean = text.trim();
  if (clean.length <= max) return clean;
  return `${clean.slice(0, Math.max(0, max - 1))}…`;
}

function formatMobileBtwTranscript(events: readonly ConvEvent[], maxChars = 40_000): string {
  const lines: string[] = [];
  for (const ev of events) {
    if (ev.partial) continue;
    if (ev.kind === "user_message" && !ev.synthetic && ev.text?.trim()) {
      lines.push(`USER: ${clipBtwText(ev.text, 4000)}`);
    } else if (ev.kind === "assistant_message" && ev.text?.trim()) {
      lines.push(`ASSISTANT: ${clipBtwText(ev.text, 4000)}`);
    } else if (ev.kind === "tool_call" && ev.name?.trim()) {
      let detail = "";
      try {
        detail = clipBtwText(typeof ev.input === "string" ? ev.input : JSON.stringify(ev.input ?? ""), 300);
      } catch {
        detail = "";
      }
      lines.push(detail ? `TOOL: ${ev.name} ${detail}` : `TOOL: ${ev.name}`);
    } else if (ev.kind === "tool_result" && ev.is_error) {
      lines.push("TOOL RESULT: failed");
    }
  }
  const picked: string[] = [];
  let size = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    size += line.length + 1;
    if (size > maxChars) {
      picked.push("[earlier conversation omitted]");
      break;
    }
    picked.push(line);
  }
  return picked.reverse().join("\n");
}

function stripMobileAnsiTail(raw: string, maxLines = 180): string {
  if (!raw) return "";
  const clean = raw
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\r/g, "");
  return clean
    .split("\n")
    .map((l) => l.replace(/\s+$/, ""))
    .filter((l) => l.trim().length > 0)
    .slice(-maxLines)
    .join("\n");
}

/** Per-font-size cell metrics, measured once from the real fonts (mono cell, CJK fallback glyph). */
function useCellMetrics() {
  const [m, setM] = useState<{ cell: number; cjk: number } | null>(null);
  const probe = (
    <View pointerEvents="none" style={{ position: "absolute", opacity: 0, left: -9999, top: 0 }}>
      <ScrollView horizontal>
        <View>
          <Text style={{ fontFamily: fonts.mono, fontSize: 20 }} onTextLayout={(e) => setM((x) => ({ cjk: x?.cjk ?? 20, cell: (e.nativeEvent.lines[0]?.width ?? 120) / 10 / 20 }))}>
            MMMMMMMMMM
          </Text>
          <Text style={{ fontFamily: fonts.mono, fontSize: 20 }} onTextLayout={(e) => setM((x) => ({ cell: x?.cell ?? 0.6, cjk: (e.nativeEvent.lines[0]?.width ?? 200) / 10 / 20 }))}>
            中中中中中中中中中中
          </Text>
        </View>
      </ScrollView>
    </View>
  );
  // Ratios per 1pt of font size; fall back to Maple Mono-ish values until measured.
  return { cellRatio: m?.cell ?? 0.6, cjkRatio: m?.cjk ?? 1, probe };
}

/** Queue notices ride every terminal stream; the open terminal hands them to the message box. */
const queueListeners = new Map<string, Set<(event: any) => void>>();
function onQueue(agentKey: string, fn: (event: any) => void): () => void {
  const set = queueListeners.get(agentKey) ?? new Set();
  queueListeners.set(agentKey, set);
  set.add(fn);
  return () => {
    set.delete(fn);
    if (!set.size) queueListeners.delete(agentKey);
  };
}

const usageActionStyle = {
  width: MOBILE_ACTION_SIZE, height: MOBILE_ACTION_SIZE, flexShrink: 0,
  alignItems: "center", justifyContent: "center",
} as const;

/** Shared per-agent usage cache & toggle bridge so TerminalView and Composer stay in sync with zero duplicate RPCs. */
const usageReportCache = new Map<string, AgentUsageReport>();
const usageReportListeners = new Map<string, Set<() => void>>();
const usageOpenStateByAgent = new Map<string, boolean>();
const usageOpenStateListeners = new Map<string, Set<() => void>>();
const usageCardToggleListeners = new Map<string, Set<() => void>>();

function publishUsageReport(agentKey: string, report: AgentUsageReport | null): void {
  if (report) {
    usageReportCache.delete(agentKey);
    usageReportCache.set(agentKey, report);
    if (usageReportCache.size > MAX_CACHED_USAGE_REPORTS) {
      const oldest = usageReportCache.keys().next().value;
      if (oldest) usageReportCache.delete(oldest);
    }
  } else {
    usageReportCache.delete(agentKey);
  }
  usageReportListeners.get(agentKey)?.forEach((fn) => fn());
}

function publishUsageOpenState(agentKey: string, open: boolean): void {
  if (open) usageOpenStateByAgent.set(agentKey, true);
  else usageOpenStateByAgent.delete(agentKey);
  usageOpenStateListeners.get(agentKey)?.forEach((fn) => fn());
}

function useSharedUsageReport(agentKey: string): AgentUsageReport | null {
  return useSyncExternalStore(
    useCallback(
      (onStoreChange) => {
        const set = usageReportListeners.get(agentKey) ?? new Set();
        set.add(onStoreChange);
        usageReportListeners.set(agentKey, set);
        return () => {
          set.delete(onStoreChange);
          if (!set.size) usageReportListeners.delete(agentKey);
        };
      },
      [agentKey],
    ),
    () => usageReportCache.get(agentKey) ?? null,
    () => null,
  );
}

function useSharedUsageOpen(agentKey: string): boolean {
  return useSyncExternalStore(
    useCallback(
      (onStoreChange) => {
        const set = usageOpenStateListeners.get(agentKey) ?? new Set();
        set.add(onStoreChange);
        usageOpenStateListeners.set(agentKey, set);
        return () => {
          set.delete(onStoreChange);
          if (!set.size) usageOpenStateListeners.delete(agentKey);
        };
      },
      [agentKey],
    ),
    () => usageOpenStateByAgent.get(agentKey) === true,
    () => false,
  );
}

function onUsageCardToggleRequest(agentKey: string, fn: () => void): () => void {
  const set = usageCardToggleListeners.get(agentKey) ?? new Set();
  set.add(fn);
  usageCardToggleListeners.set(agentKey, set);
  return () => {
    set.delete(fn);
    if (!set.size) usageCardToggleListeners.delete(agentKey);
  };
}

function requestUsageCardToggle(agentKey: string): void {
  usageCardToggleListeners.get(agentKey)?.forEach((fn) => fn());
}

function inlineQuotaToneStyle(
  tone: InlineQuotaTone,
  p: Palette,
  active = false,
): { fg: string; icon: string; bg: string; border: string } {
  return resolveAgentQuotaChipTone(tone, p, active);
}

function quotaAlertBannerStyle(
  severity: QuotaAlertSeverity,
  p: Palette,
): { fg: string; bg: string; border: string } {
  if (severity === "exhausted" || severity === "critical") {
    const pair = statusColors("blocked", p);
    return { fg: pair.fg, bg: pair.bg, border: p.errorBorder };
  }
  return { fg: p.warn, bg: p.warnContainer, border: p.divider };
}

function quotaPaceToneStyle(
  status: QuotaPaceStatus,
  p: Palette,
): { fg: string; bg: string } {
  return resolveQuotaPaceBadgeTone(status, p);
}

const InlineQuotaPill = memo(function InlineQuotaPill({
  summary,
  label,
  active = false,
  compact = false,
  maxWidth,
  onPress,
}: {
  summary: InlineQuotaSummary;
  label?: string;
  active?: boolean;
  compact?: boolean;
  maxWidth?: number;
  onPress: () => void;
}) {
  const p = usePalette();
  const tone = inlineQuotaToneStyle(summary.tone, p, active);
  const text = label ?? summary.shortText;
  const a11yLabel = summary.tooltip.replace(/\n+/g, "；");
  const isLowQuota = summary.tone === "warn" || summary.tone === "bad";
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${isLowQuota ? "低额度提醒，" : ""}${a11yLabel}，点按查看完整用量`}
      accessibilityState={{ expanded: active }}
      onPress={onPress}
      hitSlop={4}
      style={({ pressed }) => ({
        flexShrink: 1,
        minWidth: 0,
        ...(maxWidth !== undefined ? { maxWidth } : {}),
        flexDirection: "row",
        alignItems: "center",
        gap: compact ? 3 : 4,
        minHeight: compact ? 26 : 28,
        paddingHorizontal: compact ? 8 : 10,
        paddingVertical: compact ? 3 : 4,
        borderRadius: radius.pill,
        backgroundColor: pressed ? p.surface3 : tone.bg,
        borderWidth: 1,
        borderColor: tone.border,
        opacity: pressed ? 0.85 : 1,
      })}
    >
      <MaterialCommunityIcons
        name={isLowQuota ? "alert-outline" : "gauge"}
        size={compact ? 12 : 13}
        color={tone.icon}
        style={{ flexShrink: 0 }}
      />
      <Text
        numberOfLines={1}
        ellipsizeMode="tail"
        style={{
          flexShrink: 1,
          minWidth: 0,
          fontFamily: fonts.monoBold,
          fontSize: compact ? 10.5 : 11,
          color: tone.fg,
        }}
      >
        {text}
      </Text>
    </Pressable>
  );
});

/** One terminal line. Rendered again only when its own content (or the font) changes. */
const TermRow = memo(function TermRow({ row, style, wideGap }: { row: ShownRow; style: TextStyle; wideGap: number }) {
  return (
    <Text selectable style={style}>
      {row.runs.flatMap((r, j) => {
        const baseFamily = r.bold ? fonts.monoBold : fonts.mono;
        const parts = splitTerminalSymbolRuns(r.text);
        if (parts.length === 1 && !parts[0]!.symbol) {
          return (
            <Text
              key={j}
              style={{
                color: r.fg,
                backgroundColor: r.bg,
                fontFamily: baseFamily,
                fontStyle: r.italic ? "italic" : "normal",
                textDecorationLine: r.underline ? "underline" : "none",
                letterSpacing: r.wide ? wideGap : 0,
              }}
            >
              {parts[0]!.text}
            </Text>
          );
        }
        return parts.map((part, k) => (
          <Text
            key={`${j}:${k}`}
            style={{
              color: r.fg,
              backgroundColor: r.bg,
              fontFamily: part.symbol ? fonts.monoSymbols : baseFamily,
              fontSize: style.fontSize,
              lineHeight: style.lineHeight,
              fontStyle: !part.symbol && r.italic ? "italic" : "normal",
              textDecorationLine: r.underline ? "underline" : "none",
              letterSpacing: !part.symbol && r.wide ? wideGap : 0,
            }}
          >
            {part.text}
          </Text>
        ));
      })}
    </Text>
  );
});

/** Lines keyed by an id that moves with them, so a scroll mounts the new lines and moves the rest. */
const TermRows = memo(function TermRows({
  view,
  style,
  wideGap,
  cellW,
  lineHeight,
  cursorColor,
}: {
  view: ScreenView;
  style: TextStyle;
  wideGap: number;
  cellW: number;
  lineHeight: number;
  cursorColor: string;
}) {
  const cursor = view.cursor;
  return (
    <View style={{ position: "relative" }}>
      {view.rows.map((r) => (
        <TermRow key={r.id} row={r.row} style={style} wideGap={wideGap} />
      ))}
      {cursor?.visible ? (
        <View
          pointerEvents="none"
          style={{
            position: "absolute",
            left: Math.max(0, cursor.col) * cellW,
            top: Math.max(0, cursor.row) * lineHeight,
            width: Math.max(2, Math.round(cellW)),
            height: Math.max(4, lineHeight),
            backgroundColor: cursorColor,
            borderRadius: 1,
          }}
        />
      ) : null}
    </View>
  );
});

type LiveState = "connecting" | "live" | "stale" | "error";

export function TerminalView({ agent, active }: { agent: Agent; active: boolean }) {
  const p = usePalette();
  const insets = useSafeAreaInsets();
  const { width: winWidth } = useWindowDimensions();
  const scroller = useRef<ComponentRef<typeof ScrollView>>(null);
  const hScroller = useRef<ComponentRef<typeof ScrollView>>(null);
  const hostOnline = useLive((s) => s.devices[agent.deviceId]?.online !== false);
  const usageReport = useSharedUsageReport(agent.key);
  const usageCardOpen = useSharedUsageOpen(agent.key);
  const inlineQuota = useMemo(
    () =>
      agent.isShell
        ? null
        : pickInlineQuotaSummary(
            usageReport?.quotas,
            agent.harness,
            usageReport?.model ?? agent.model,
          ),
    [agent.isShell, usageReport?.quotas, agent.harness, usageReport?.model, agent.model],
  );
  const [follow, setFollow] = useState(true);
  const [copied, setCopied] = useState(false);
  const [width, setWidth] = useState(0);
  const [modePick, setMode] = useState<"fit" | "read" | null>(null);
  const [zoom, setZoom] = useState(READ_SIZE);
  const [liveState, setLiveStateNow] = useState<LiveState>("connecting");
  const liveRef = useRef<LiveState>("connecting");
  const setLiveState = useCallback((s: LiveState) => {
    if (liveRef.current === s) return;
    liveRef.current = s;
    setLiveStateNow(s);
  }, []);
  /** A screen came on the current stream. */
  const [gotLive, setGotLive] = useState(false);
  const gotLiveRef = useRef(false);
  /** The stream gave nothing for a while after subscribing. */
  const [slow, setSlow] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const failures = useRef(0);
  const pinch = useRef<{ d: number; size: number } | null>(null);
  const busy = agent.status === "working" || agent.status === "blocked";
  const [screen] = useState(() => new TermScreen());
  const [view, setView] = useState<ScreenView | null>(null);
  const frame = useRef<number | null>(null);
  const termTheme = useMemo(() => ({ bg: p.termBg, fg: p.termFg }), [p.termBg, p.termFg]);
  const termThemeRef = useRef(termTheme);
  termThemeRef.current = termTheme;
  // However many paints arrive, the view renders at most once per display frame, with the latest.
  const show = useCallback(() => {
    if (frame.current !== null) return;
    frame.current = requestAnimationFrame(() => {
      frame.current = null;
      setView(screen.view(termThemeRef.current));
    });
  }, [screen]);
  useEffect(() => {
    setView((prev) => (prev ? screen.view({ bg: p.termBg, fg: p.termFg }) : prev));
  }, [screen, p.termBg, p.termFg]);
  useEffect(
    () => () => {
      if (frame.current !== null) cancelAnimationFrame(frame.current);
    },
    [],
  );
  // Polling is the recovery path: only while the stream is down or has not delivered yet.
  const poll = active && (liveState === "error" || liveState === "stale" || (!gotLive && slow));
  const q = useQuery({
    queryKey: ["terminal.read", agent.key],
    queryFn: () => call(agent.deviceId, "terminal.read", { agent: agent.key, lines: 120 }),
    enabled: poll,
    staleTime: 10_000,
    refetchInterval: poll ? (busy ? 5000 : 12000) : false,
    retry: 1,
  });
  useEffect(() => {
    // A polled (or cached) screen only while the stream has given nothing newer.
    if (!q.data || (gotLiveRef.current && liveRef.current === "live")) return;
    screen.screen(q.data);
    show();
  }, [q.data, screen, show]);
  useEffect(() => {
    if (!active) return;
    if (!hostOnline) {
      setLiveState("error");
      return;
    }
    setLiveState("connecting");
    gotLiveRef.current = false;
    setGotLive(false);
    setSlow(false);
    screen.restart();
    let retry: ReturnType<typeof setTimeout> | undefined;
    const again = (ms: number) => {
      retry ??= setTimeout(() => setAttempt((n) => n + 1), ms);
    };
    const slowTimer = setTimeout(() => setSlow(true), 1500);
    const got = () => {
      if (!gotLiveRef.current) {
        gotLiveRef.current = true;
        setGotLive(true);
      }
      setLiveState("live");
      show();
    };
    const params: TerminalStreamParams = { agent: agent.key, history: 120, rows: true };
    const stop = subscribe(
      agent.deviceId,
      "terminal",
      params,
      (event) => {
        if (event?.kind === "terminal_rows") {
          // A missed change: subscribe again, which starts with a whole screen.
          if (screen.rows(event)) got();
          else again(0);
        } else if (event?.kind === "terminal" && event.screen) {
          // Computers before row changes send the whole screen each time.
          screen.screen(event.screen);
          got();
        } else if (event?.kind === "stale") setLiveState("stale");
        else if (event?.kind === "queue") queueListeners.get(agent.key)?.forEach((fn) => fn(event));
      },
      (state) => {
        if (state.status === "open") {
          failures.current = 0;
          setLiveState("live");
        } else {
          // Refused or ended (the computer went away): poll meanwhile and try the stream again.
          setLiveState("error");
          if (useLive.getState().devices[agent.deviceId]?.online !== false) {
            again(Math.min(30_000, 3000 * 2 ** failures.current++));
          }
        }
      },
    );
    // An unchanged screen sends nothing: silence is not a lost stream.
    return () => {
      clearTimeout(retry);
      clearTimeout(slowTimer);
      stop();
    };
  }, [active, agent.deviceId, agent.key, attempt, hostOnline, screen, show, setLiveState]);
  const linkOnline = useLive((s) => s.link === "online");
  const shown: LiveState = !linkOnline ? "stale" : liveState;
  const { cellRatio, cjkRatio, probe } = useCellMetrics();
  const cols = Math.max(view?.cols ?? 0, view?.widest ?? 0, 20);
  // Wide terminals (e.g. 191 cols) are unreadable when squeezed: default to readable size + horizontal scroll.
  const mode = modePick ?? (cols <= 100 ? "fit" : "read");
  const fitSize = width ? Math.max(5, Math.min(16, (width - TERM_PAD * 2) / (cols * cellRatio))) : READ_SIZE;
  const fontSize = mode === "fit" ? fitSize : zoom;
  const cellW = fontSize * cellRatio;
  // Wide chars render in the system CJK font; pad each to exactly two mono cells.
  const wideGap = 2 * cellW - fontSize * cjkRatio;
  const lineHeight = Math.round(fontSize * 1.38);
  const rowStyle = useMemo<TextStyle>(
    () => ({ fontFamily: fonts.mono, fontSize, lineHeight, height: lineHeight, color: p.termFg }),
    [fontSize, lineHeight, p.termFg],
  );

  const cursorCol = view?.cursor?.col ?? 0;
  useEffect(() => {
    if (follow) requestAnimationFrame(() => scroller.current?.scrollToEnd({ animated: false }));
  }, [follow, fontSize]);
  useEffect(() => {
    if (mode !== "read" || !follow || !width || !hScroller.current) return;
    const cursorPx = cursorCol * cellW + TERM_PAD;
    const targetX = Math.max(0, cursorPx - width * 0.75);
    requestAnimationFrame(() => hScroller.current?.scrollTo({ x: targetX, animated: false }));
  }, [mode, follow, width, cursorCol, cellW]);

  if (!view && q.isError) {
    return <EmptyState mood="waiting" title="终端画面没拿到" body={(q.error as Error).message} action={<PocketButton variant="soft" icon="refresh" onPress={() => void q.refetch()}>再试一次</PocketButton>} />;
  }
  if (!view) {
    return (
      <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: space.sm }}>
        <PocketSpinner size={24} />
        <Text style={{ color: p.faint, fontSize: 12 }}>正在接收终端画面…</Text>
      </View>
    );
  }
  const empty = view.rows.length === 0;
  const termBaseMargin = winWidth < 360 ? 10 : winWidth < 380 ? 12 : space.lg;
  const termMarginL = horizontalPad(termBaseMargin, insets.left);
  const termMarginR = horizontalPad(termBaseMargin, insets.right);
  return (
    <View
      style={{
        flex: 1,
        marginLeft: termMarginL,
        marginRight: termMarginR,
        marginTop: space.md,
        marginBottom: space.sm,
        borderRadius: radius.card,
        backgroundColor: p.termBg,
        borderWidth: 1,
        borderColor: p.termChromeBorder,
        overflow: "hidden",
      }}
      onTouchStart={(e) => {
        const t = e.nativeEvent.touches;
        if (t.length === 2) pinch.current = { d: Math.hypot(t[0]!.pageX - t[1]!.pageX, t[0]!.pageY - t[1]!.pageY), size: fontSize };
      }}
      onTouchMove={(e) => {
        const t = e.nativeEvent.touches;
        if (t.length !== 2 || !pinch.current) return;
        const d = Math.hypot(t[0]!.pageX - t[1]!.pageX, t[0]!.pageY - t[1]!.pageY);
        const next = Math.round(Math.max(5, Math.min(22, (pinch.current.size * d) / pinch.current.d)) * 2) / 2;
        if (next !== zoom || mode !== "read") {
          setMode("read");
          setZoom(next);
        }
      }}
      onTouchEnd={(e) => {
        if (e.nativeEvent.touches.length < 2) pinch.current = null;
      }}
    >
      {probe}
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          paddingLeft: winWidth < 360 ? space.md : space.lg,
          paddingRight: space.xs,
          minHeight: 44,
          backgroundColor: p.termChrome,
          borderBottomWidth: 1,
          borderBottomColor: p.termChromeBorder,
        }}
      >
        <Text style={{ flex: 1, minWidth: 0, fontFamily: fonts.mono, fontSize: 12, color: p.termChromeMuted }} numberOfLines={1}>
          {agent.localId} · {agent.where ?? agent.harness}
          {view.cols ? `  ${view.cols}×${view.height ?? view.rows.length}` : ""}
        </Text>
        {inlineQuota ? (
          <InlineQuotaPill
            summary={inlineQuota}
            label={inlineQuota.shortText}
            active={usageCardOpen}
            compact
            maxWidth={
              winWidth < NARROW_TERMINAL_HEADER_WIDTH
                ? TERMINAL_QUOTA_PILL_MAX_W_NARROW
                : TERMINAL_QUOTA_PILL_MAX_W
            }
            onPress={() => requestUsageCardToggle(agent.key)}
          />
        ) : null}
        <View style={{ flexShrink: 0, flexDirection: "row", alignItems: "center" }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 4, marginRight: 4 }}>
            <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: shown === "live" ? p.termChromeInk : shown === "stale" ? p.warn : p.error }} />
            <Text style={{ color: p.termChromeMuted, fontSize: 10 }}>{shown === "live" ? "实时" : shown === "stale" ? "重连中" : shown === "connecting" ? "连接中" : "轮询"}</Text>
          </View>
          {q.isFetching ? <PocketSpinner size={12} color={p.termChromeMuted} style={{ marginRight: 8 }} /> : null}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={mode === "fit" ? "切换到正常字号，可以左右滑动" : "切换到适应宽度"}
            onPress={() => {
              if (mode === "fit") {
                setZoom(READ_SIZE);
                setMode("read");
              } else setMode("fit");
            }}
            style={({ pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              gap: 4,
              minHeight: 36,
              paddingHorizontal: 10,
              borderRadius: radius.pill,
              borderWidth: 1,
              borderColor: p.termChromeBorder,
              backgroundColor: pressed ? p.surface3 : p.surface,
            })}
          >
            <MaterialCommunityIcons name={mode === "fit" ? "arrow-expand-horizontal" : "format-size"} size={15} color={p.termChromeInk} />
            <Text style={{ color: p.termChromeInk, fontSize: 12, fontFamily: fonts.bodySemi }}>{mode === "fit" ? "适应宽度" : `${fontSize} 号字`}</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={copied ? "已复制" : "复制终端内容"}
            onPress={async () => {
              await Clipboard.setStringAsync(screen.plain());
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            }}
            style={({ pressed }) => ({ width: 44, height: 44, borderRadius: 22, alignItems: "center", justifyContent: "center", backgroundColor: pressed ? p.surface3 : "transparent" })}
          >
            <MaterialCommunityIcons name={copied ? "check" : "content-copy"} size={18} color={p.termChromeInk} />
          </Pressable>
        </View>
      </View>
      <ScrollView
        ref={scroller}
        onLayout={(e) => {
          setWidth(e.nativeEvent.layout.width);
          // A keyboard opening below shrinks the screen: keep the newest lines in view.
          if (follow) requestAnimationFrame(() => scroller.current?.scrollToEnd({ animated: false }));
        }}
        // Only when the content grows or shrinks: a scroll of a full history keeps its height and stays at the bottom.
        onContentSizeChange={() => {
          if (follow) scroller.current?.scrollToEnd({ animated: false });
        }}
        onScrollBeginDrag={() => setFollow(false)}
        onScrollEndDrag={(e) => {
          const { contentOffset, contentSize, layoutMeasurement } = e.nativeEvent;
          setFollow(contentOffset.y + layoutMeasurement.height >= contentSize.height - 24);
        }}
        onMomentumScrollEnd={(e) => {
          const { contentOffset, contentSize, layoutMeasurement } = e.nativeEvent;
          setFollow(contentOffset.y + layoutMeasurement.height >= contentSize.height - 24);
        }}
        contentContainerStyle={{ paddingVertical: TERM_PAD }}
      >
        <ScrollView horizontal ref={hScroller} showsHorizontalScrollIndicator={mode !== "fit"} contentContainerStyle={{ paddingHorizontal: TERM_PAD }}>
          {empty ? <Text style={rowStyle}>（屏幕是空的）</Text> : <TermRows view={view} style={rowStyle} wideGap={wideGap} cellW={cellW} lineHeight={lineHeight} cursorColor={p.accentBorder} />}
        </ScrollView>
      </ScrollView>
      {!follow ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="跳到最新"
          onPress={() => setFollow(true)}
          style={{ position: "absolute", right: space.md, bottom: space.md, flexDirection: "row", alignItems: "center", gap: 4, backgroundColor: p.lavenderContainer, borderRadius: radius.pill, paddingHorizontal: space.md, minHeight: 40 }}
        >
          <MaterialCommunityIcons name="arrow-collapse-down" size={16} color={p.onLavender} />
          <Text style={{ fontFamily: fonts.bodyBold, color: p.onLavender, fontSize: 13.5 }}>到最新</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

// ---------------------------------------------------------------------------
// Waiting card (docked above the composer when the agent is blocked)
// ---------------------------------------------------------------------------

const EMPTY_MOBILE_EVENTS: readonly ConvEvent[] = [];

/**
 * Last lines on the agent's screen, so the question it is asking can be read
 * without leaving the chat, and the options it offers (`parseChoices`).
 */
function useScreenTail(
  agent: Agent,
  enabled: boolean,
  lines = 7,
): { tail: string[]; allLines: string[]; choices: Choice[] } {
  const q = useQuery({
    queryKey: ["terminal.tail", agent.key],
    queryFn: () => call(agent.deviceId, "terminal.read", { agent: agent.key, lines: 50 }),
    enabled,
    refetchInterval: enabled ? 1200 : false,
    retry: false,
  });
  return useMemo(() => {
    const rawDisplay = (q.data?.text ?? "").split("\n").map((l) => l.replace(/\s+$/, ""));
    while (rawDisplay.length && !rawDisplay[rawDisplay.length - 1]!.trim()) rawDisplay.pop();
    const rawParse = (q.data?.ansi || q.data?.text || "").split("\n").map((l) => l.replace(/\s+$/, ""));
    while (rawParse.length && !rawParse[rawParse.length - 1]!.trim()) rawParse.pop();
    const choices = parseChoices(rawParse);
    return {
      tail: rawDisplay.filter((l, i) => l.trim() || (i > 0 && rawDisplay[i - 1]!.trim())).slice(-lines),
      allLines: rawParse,
      choices,
    };
  }, [q.data?.ansi, q.data?.text, lines]);
}

const WaitingCard = memo(function WaitingCard({
  agent,
  events,
  onKey,
  onPickChoice,
  onSubmitWriteIn,
  onRetry,
  busy,
  compact,
  onOpenTerminal,
  onOpenQuotas,
  marginLeft = space.lg,
  marginRight = space.lg,
  maxHeight,
}: {
  agent: Agent;
  events: readonly ConvEvent[];
  onKey: (key: string) => void;
  onPickChoice?: (choice: Choice, all: Choice[], multiSelect: boolean) => void;
  onSubmitWriteIn?: (choice: Choice, text: string, all: Choice[]) => Promise<boolean> | void;
  onRetry: () => void;
  busy: boolean;
  compact: boolean;
  onOpenTerminal?: () => void;
  onOpenQuotas?: () => void;
  marginLeft?: number;
  marginRight?: number;
  maxHeight?: number;
}) {
  const p = usePalette();
  const c = statusColors("blocked", p);
  const { height: winHeight } = useWindowDimensions();
  const { keyboardOpen, keyboardHeight } = useKeyboardState();
  const screenH =
    Platform.OS === "android"
      ? Math.max(winHeight, Dimensions.get("screen").height || winHeight)
      : winHeight;
  const androidAlreadyResized = resolveAndroidAlreadyResized(Platform.OS, winHeight, screenH, keyboardHeight);
  const effectiveKb = androidAlreadyResized ? 0 : keyboardHeight;
  const availableAboveComposer = Math.max(
    WAITING_CARD_MIN_HEIGHT_KEYBOARD,
    winHeight - effectiveKb - WAITING_CARD_CHROME_RESERVE_PX,
  );
  const minCardHeight = keyboardOpen
    ? WAITING_CARD_MIN_HEIGHT_KEYBOARD
    : compact
      ? WAITING_CARD_MIN_HEIGHT_COMPACT
      : WAITING_CARD_MIN_HEIGHT_DEFAULT;
  const maxCardCap = compact ? WAITING_CARD_MAX_HEIGHT_COMPACT : WAITING_CARD_MAX_HEIGHT_DEFAULT;
  const cardMaxHeight =
    maxHeight ??
    Math.max(
      minCardHeight,
      Math.min(
        maxCardCap,
        Math.round(availableAboveComposer * (keyboardOpen ? WAITING_CARD_HEIGHT_RATIO_KEYBOARD : WAITING_CARD_HEIGHT_RATIO_OPEN)),
      ),
    );
  const [writeInEntry, setWriteInEntry] = useState<MobileQuestionEntry | null>(null);
  const [writeInText, setWriteInText] = useState("");
  const [seenLiveMenuCallId, setSeenLiveMenuCallId] = useState<string | null>(null);
  const [submittedCallId, setSubmittedCallId] = useState<string | null>(null);
  const writeInInputRef = useRef<ComponentRef<typeof RNTextInput>>(null);

  // Read even beside the terminal: the options decide which keys the buttons press.
  const { tail, allLines, choices } = useScreenTail(agent, !agent.errored);
  const askState = useMemo(
    () =>
      agent.errored
        ? null
        : buildMobileAskState({
            agent,
            events,
            tailLines: allLines,
            liveChoices: choices,
            submittedCallId,
            seenLiveMenuCallId,
          }),
    [agent, allLines, choices, events, seenLiveMenuCallId, submittedCallId],
  );

  useEffect(() => {
    setSeenLiveMenuCallId(null);
    setSubmittedCallId(null);
  }, [agent.key]);

  useEffect(() => {
    const curCallId = askState?.callId ?? null;
    if (curCallId) {
      setSeenLiveMenuCallId((prev) => (prev && prev !== curCallId ? null : prev));
      setSubmittedCallId((prev) => (prev && prev !== curCallId ? null : prev));
      if (choices.length > 0) setSeenLiveMenuCallId(curCallId);
    }
  }, [askState?.callId, choices.length]);

  useEffect(() => {
    setWriteInEntry(null);
    setWriteInText("");
  }, [agent.key, askState?.callId, askState?.question, askState?.currentQuestionIndex, askState?.entries.length]);

  useEffect(() => {
    if (writeInEntry) {
      requestAnimationFrame(() => writeInInputRef.current?.focus());
    }
  }, [writeInEntry]);

  if (agent.errored) {
    // Stopped on an error (or quota/rate-limit exhaustion), not on a y/n question.
    const errCategory = classifyAgentErrorCategory(agent.statusNote);
    const errTitle =
      errCategory === "quota"
        ? "额度已耗尽"
        : errCategory === "rate_limit"
          ? "触发限流，已暂停运行"
          : "它出错停下了";
    return (
      <View
        accessibilityLiveRegion="polite"
        testID="mobile-agent-error-card"
        style={{
          marginLeft,
          marginRight,
          marginBottom: space.sm,
          backgroundColor: c.bg,
          borderRadius: radius.card,
          padding: space.md,
          gap: space.sm,
          maxHeight: cardMaxHeight,
          overflow: "hidden",
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, flexShrink: 0 }}>
          <MaterialCommunityIcons name="alert-circle-outline" size={18} color={c.fg} />
          <Text style={{ flex: 1, minWidth: 0, fontFamily: fonts.cute, fontSize: 16, color: c.fg }}>{errTitle}</Text>
        </View>
        {agent.statusNote ? (
          <ScrollView nestedScrollEnabled showsVerticalScrollIndicator style={{ flexShrink: 1 }}>
            <Text selectable style={{ fontFamily: fonts.body, fontSize: 13, lineHeight: 19, color: p.ink }}>
              {agent.statusNote}
            </Text>
          </ScrollView>
        ) : null}
        <View style={{ flexDirection: "row", gap: 6, flexShrink: 0 }}>
          <Pressable
            disabled={busy}
            onPress={onRetry}
            accessibilityRole="button"
            accessibilityLabel="重试：发送“继续”"
            style={({ pressed }) => ({ flex: 1, minWidth: 0, minHeight: 40, paddingHorizontal: 6, borderRadius: radius.pill, alignItems: "center", justifyContent: "center", backgroundColor: pressed ? p.accentText : p.primary, opacity: busy ? 0.5 : 1 })}
          >
            <Text numberOfLines={1} style={{ flexShrink: 1, fontFamily: fonts.bodyBold, fontSize: 13.5, color: p.onPrimary }}>重试</Text>
          </Pressable>
          {!compact && onOpenTerminal ? (
            <Pressable
              onPress={onOpenTerminal}
              accessibilityRole="button"
              style={({ pressed }) => ({ flex: 1, minWidth: 0, minHeight: 40, paddingHorizontal: 6, borderRadius: radius.pill, alignItems: "center", justifyContent: "center", backgroundColor: pressed ? p.surface3 : p.surface })}
            >
              <Text numberOfLines={1} style={{ flexShrink: 1, fontFamily: fonts.bodyBold, fontSize: 13.5, color: p.ink }}>切终端</Text>
            </Pressable>
          ) : null}
          {onOpenQuotas ? (
            <Pressable
              onPress={onOpenQuotas}
              accessibilityRole="button"
              style={({ pressed }) => ({ flex: 1, minWidth: 0, minHeight: 40, paddingHorizontal: 6, borderRadius: radius.pill, alignItems: "center", justifyContent: "center", backgroundColor: pressed ? p.surface3 : p.surface })}
            >
              <Text numberOfLines={1} style={{ flexShrink: 1, fontFamily: fonts.bodyBold, fontSize: 13.5, color: p.ink }}>看额度</Text>
            </Pressable>
          ) : null}
        </View>
      </View>
    );
  }

  // When the agent is actively working (not blocked / no hostd interaction) and askState suppressed
  // the fallback (post-submit or live menu closed), hide WaitingCard cleanly instead of showing y/n fallback.
  if (
    !askState &&
    agent.status !== "blocked" &&
    agent.interaction?.kind !== "question" &&
    agent.interaction?.kind !== "permission" &&
    agent.interaction?.kind !== "auth"
  ) {
    return null;
  }

  const entries = askState?.entries ?? [];
  const isMulti = Boolean(askState?.multiSelect);
  const isSubmitStep = Boolean(askState?.isSubmitStep);
  const activeInteractionKind = askState?.interactionKind ?? agent.interaction?.kind;
  const isUnsyncedStructuredMulti = Boolean(askState?.fromStructuredTool && isMulti);
  const promptText =
    askState?.question ||
    agent.interaction?.prompt?.trim() ||
    agent.statusNote?.trim();

  const markIfSubmitted = (action: "select" | "writein" | "enter" | "esc" | "left" | "right") => {
    if (!askState) return;
    if (shouldMarkAskCallSubmitted(action, askState)) {
      setSubmittedCallId(askState.callId || "__submitted__");
    }
  };

  const submitCustom = async () => {
    const clean = writeInText.trim();
    if (!writeInEntry || !clean || busy || !onSubmitWriteIn) return;
    markIfSubmitted("writein");
    const ok = await onSubmitWriteIn(writeInEntry, clean, entries);
    if (ok !== false) {
      setWriteInEntry(null);
      setWriteInText("");
    }
  };

  const choiceRow = (o: MobileQuestionEntry) => {
    const isChecked = Boolean(o.checked);
    const isEditing = writeInEntry?.key === o.key;
    const solidHighlight = !isMulti && o.selected && !isEditing;
    const blockUnsyncedMulti = isUnsyncedStructuredMulti && !o.isWriteIn;
    return (
      <Pressable
        key={o.key}
        disabled={busy || blockUnsyncedMulti}
        onPress={() => {
          if (o.isWriteIn && onSubmitWriteIn) {
            setWriteInEntry(o);
            return;
          }
          markIfSubmitted("select");
          if (onPickChoice) onPickChoice(o, entries, isMulti);
          else onKey(o.key);
        }}
        accessibilityRole={isMulti ? "checkbox" : "button"}
        accessibilityState={isMulti ? { checked: isChecked, disabled: busy || blockUnsyncedMulti } : { selected: o.selected || isEditing }}
        accessibilityLabel={`选第 ${o.key} 项：${o.title}`}
        style={({ pressed }) => ({
          flexDirection: "row",
          alignItems: "center",
          gap: space.sm,
          minHeight: 42,
          paddingHorizontal: space.md,
          paddingVertical: 7,
          borderRadius: radius.md,
          borderWidth: isEditing || (isMulti && (isChecked || o.selected)) ? 1 : 0,
          borderColor: isEditing || isChecked ? p.primary : p.accentText,
          backgroundColor: pressed
            ? solidHighlight
              ? p.accentText
              : p.surface3
            : solidHighlight
              ? p.primary
              : isMulti && isChecked
                ? p.accentContainer
                : p.surface,
          opacity: busy || blockUnsyncedMulti ? 0.5 : 1,
        })}
      >
        {isMulti ? (
          <View
            style={{
              width: 20,
              height: 20,
              borderRadius: 6,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: isChecked ? p.primary : "transparent",
              borderWidth: isChecked ? 0 : 1.5,
              borderColor: o.selected ? p.primary : p.muted,
            }}
          >
            {isChecked ? <MaterialCommunityIcons name="check" size={14} color={p.onPrimary} /> : null}
          </View>
        ) : (
          <Text style={{ fontFamily: fonts.monoBold, fontSize: 13, color: solidHighlight ? p.onPrimary : c.fg, minWidth: 16 }}>
            {o.key}
          </Text>
        )}
        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          <Text style={{ fontFamily: fonts.bodySemi, fontSize: 13.5, color: solidHighlight ? p.onPrimary : p.ink }}>
            {o.title}
          </Text>
          {o.description ? (
            <Text style={{ fontSize: 11.5, color: solidHighlight ? p.onPrimary : p.muted, opacity: solidHighlight ? 0.9 : 1 }}>
              {o.description}
            </Text>
          ) : null}
        </View>
        {o.recommended ? (
          <View
            style={{
              paddingHorizontal: 6,
              paddingVertical: 2,
              borderRadius: radius.pill,
              backgroundColor: solidHighlight ? "rgba(255,255,255,0.22)" : p.accentContainer,
            }}
          >
            <Text style={{ fontSize: 10.5, fontFamily: fonts.bodyBold, color: solidHighlight ? p.onPrimary : p.accentText }}>
              推荐
            </Text>
          </View>
        ) : null}
        {o.isWriteIn ? (
          <MaterialCommunityIcons name="pencil-outline" size={15} color={solidHighlight ? p.onPrimary : p.accentText} />
        ) : isMulti ? (
          <Text style={{ fontSize: 11, fontFamily: fonts.bodySemi, color: isChecked ? p.accentText : p.muted }}>
            {isChecked ? "已选" : "勾选"}
          </Text>
        ) : null}
      </Pressable>
    );
  };

  const answer = (label: string, key: string, a11y: string, primary = false) => (
    <Pressable
      key={key}
      disabled={busy}
      onPress={() => {
        if (key === "esc" || key === "enter" || key === "left" || key === "right") {
          markIfSubmitted(key);
        }
        onKey(key);
      }}
      accessibilityRole="button"
      accessibilityLabel={a11y}
      style={({ pressed }) => ({
        flex: 1,
        minWidth: 0,
        minHeight: 40,
        paddingHorizontal: 6,
        borderRadius: radius.pill,
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: primary ? (pressed ? p.accentText : p.primary) : pressed ? p.surface3 : p.surface,
        opacity: busy ? 0.5 : 1,
      })}
    >
      <Text numberOfLines={1} style={{ flexShrink: 1, fontFamily: fonts.bodyBold, fontSize: 13, color: primary ? p.onPrimary : p.ink }}>{label}</Text>
    </Pressable>
  );

  const hasScrollableBody = Boolean(promptText || (!compact && tail.length && !entries.length) || entries.length);

  return (
    <View
      accessibilityLiveRegion="polite"
      style={{
        marginLeft,
        marginRight,
        marginBottom: space.sm,
        backgroundColor: c.bg,
        borderRadius: radius.card,
        padding: space.md,
        gap: space.sm,
        maxHeight: cardMaxHeight,
        overflow: "hidden",
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, flexWrap: "wrap", flexShrink: 0 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1, minWidth: 0 }}>
          <MaterialCommunityIcons
            name={entries.length > 0 ? "help-circle-outline" : "hand-wave-outline"}
            size={18}
            color={c.fg}
          />
          <Text numberOfLines={1} style={{ fontFamily: fonts.cute, fontSize: 16, color: c.fg, flexShrink: 1 }}>
            {isSubmitStep
              ? "确认提交"
              : activeInteractionKind === "permission"
                ? "请求授权确认"
                : activeInteractionKind === "auth"
                  ? "需要登录确认"
                  : entries.length > 0
                    ? "需要你确认"
                    : "它在等你回复"}
          </Text>
          {askState?.header ? (
            <View style={{ paddingHorizontal: 7, paddingVertical: 2, borderRadius: radius.pill, backgroundColor: p.surface }}>
              <Text numberOfLines={1} style={{ fontSize: 11, fontFamily: fonts.bodySemi, color: p.muted }}>
                {askState.header}
              </Text>
            </View>
          ) : null}
          {isMulti ? (
            <View style={{ paddingHorizontal: 7, paddingVertical: 2, borderRadius: radius.pill, backgroundColor: p.accentContainer }}>
              <Text style={{ fontSize: 11, fontFamily: fonts.bodyBold, color: p.accentText }}>可多选</Text>
            </View>
          ) : null}
          {askState && askState.totalQuestions > 1 && !isSubmitStep ? (
            <Text style={{ fontFamily: fonts.monoBold, fontSize: 11.5, color: c.fg }}>
              {askState.currentQuestionIndex + 1}/{askState.totalQuestions}
            </Text>
          ) : null}
        </View>
        {!compact && onOpenTerminal ? (
          <Pressable hitSlop={8} accessibilityRole="button" onPress={onOpenTerminal} style={{ flexShrink: 0 }}>
            <Text style={{ color: c.fg, fontFamily: fonts.bodySemi, fontSize: 12.5 }}>看终端</Text>
          </Pressable>
        ) : null}
      </View>
      {hasScrollableBody ? (
        <ScrollView
          nestedScrollEnabled
          showsVerticalScrollIndicator
          keyboardShouldPersistTaps="handled"
          style={{ flexShrink: 1 }}
          contentContainerStyle={{ gap: space.sm }}
        >
          {promptText ? (
            <Text selectable style={{ fontFamily: entries.length > 0 ? fonts.bodyBold : fonts.body, fontSize: 13.5, lineHeight: 19, color: p.ink }}>
              {promptText}
            </Text>
          ) : null}
          {!compact && tail.length && !entries.length ? (
            <Pressable accessibilityLabel="它屏幕上最后几行，点按去终端" onPress={onOpenTerminal} style={{ backgroundColor: p.termBg, borderWidth: 1, borderColor: p.termChromeBorder, borderRadius: radius.sm, paddingHorizontal: space.md, paddingVertical: space.sm }}>
              {tail.map((l, i) => (
                <Text key={i} numberOfLines={1} style={{ fontFamily: fonts.mono, fontSize: 11, lineHeight: 16, color: p.termFg }}>
                  {l || " "}
                </Text>
              ))}
            </Pressable>
          ) : null}
          {entries.length ? (
            <View style={{ gap: 6 }}>
              {entries.map(choiceRow)}
              {writeInEntry ? (
                <View style={{ flexDirection: "row", alignItems: "center", gap: 6, marginTop: 2 }}>
                  <RNTextInput
                    ref={writeInInputRef}
                    value={writeInText}
                    onChangeText={setWriteInText}
                    placeholder="输入你的自定义回答…"
                    placeholderTextColor={p.faint}
                    returnKeyType="send"
                    onSubmitEditing={() => void submitCustom()}
                    editable={!busy}
                    style={{
                      flex: 1,
                      minWidth: 0,
                      minHeight: 40,
                      paddingHorizontal: space.md,
                      paddingVertical: 8,
                      borderRadius: radius.md,
                      borderWidth: 1,
                      borderColor: p.primary,
                      backgroundColor: p.surface,
                      color: p.ink,
                      fontFamily: fonts.body,
                      fontSize: 13.5,
                    }}
                  />
                  <Pressable
                    disabled={busy || !writeInText.trim()}
                    onPress={() => void submitCustom()}
                    accessibilityRole="button"
                    accessibilityLabel="提交自定义回答"
                    style={({ pressed }) => ({
                      minHeight: 40,
                      paddingHorizontal: 14,
                      borderRadius: radius.pill,
                      alignItems: "center",
                      justifyContent: "center",
                      backgroundColor: pressed ? p.accentText : p.primary,
                      opacity: busy || !writeInText.trim() ? 0.5 : 1,
                    })}
                  >
                    <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13, color: p.onPrimary }}>提交</Text>
                  </Pressable>
                  <Pressable
                    onPress={() => {
                      setWriteInEntry(null);
                      setWriteInText("");
                    }}
                    accessibilityRole="button"
                    accessibilityLabel="取消自定义输入"
                    style={({ pressed }) => ({
                      width: 36,
                      height: 36,
                      borderRadius: 18,
                      alignItems: "center",
                      justifyContent: "center",
                      backgroundColor: pressed ? p.surface3 : p.surface,
                    })}
                  >
                    <MaterialCommunityIcons name="close" size={16} color={p.muted} />
                  </Pressable>
                </View>
              ) : null}
            </View>
          ) : null}
        </ScrollView>
      ) : null}
      {entries.length ? (
        <View style={{ flexDirection: "row", gap: 6, flexShrink: 0 }}>
          {askState && askState.totalQuestions > 1 ? (
            <>
              {answer(compact ? "←" : "上一题", "left", "上一题")}
              {answer(compact ? "→" : "下一题", "right", "下一题")}
            </>
          ) : null}
          {answer("Esc", "esc", "按 Esc 取消")}
          {answer(
            isSubmitStep ? "确认提交" : isMulti ? "提交所选" : "回车",
            "enter",
            isSubmitStep ? "按回车确认提交" : isMulti ? "按回车提交已勾选项" : "按回车确认当前高亮项",
            isMulti || isSubmitStep,
          )}
        </View>
      ) : (
        <View style={{ flexDirection: "row", gap: 6, flexShrink: 0 }}>
          {answer("是 y", "y", `同意，发送 y 给 ${agent.harness}`, true)}
          {answer("否 n", "n", "拒绝，发送 n")}
          {answer("回车", "enter", "按回车确认当前选项")}
          {answer("Esc", "esc", "按 Esc 取消")}
        </View>
      )}
    </View>
  );
});

// ---------------------------------------------------------------------------
// Composer
// ---------------------------------------------------------------------------

/** Show / hide and reorder the accessory keys (saved). */
function KeyLayoutDialog({ visible, onDismiss }: { visible: boolean; onDismiss: () => void }) {
  const p = usePalette();
  const saved = useSettings((x) => x.termKeys);
  const set = useSettings((x) => x.set);
  const layout = normalizeTermKeyLayout(saved);
  const byId = new Map(TERM_KEYS.map((k) => [k.id, k]));
  const save = (order: string[], visible: string[]) => set({ termKeys: { order, visible: order.filter((id) => visible.includes(id)) } });
  const move = (idx: number, d: -1 | 1) => {
    const order = [...layout.order];
    const to = idx + d;
    if (to < 0 || to >= order.length) return;
    [order[idx], order[to]] = [order[to]!, order[idx]!];
    save(order, layout.visible);
  };
  return (
    <PocketDialog
      visible={visible}
      onDismiss={onDismiss}
      title="调整按键"
      scroll
      actions={[
        { label: "恢复默认", onPress: () => set({ termKeys: null }), tone: "ghost" },
        { label: "好了", onPress: onDismiss },
      ]}
    >
      {layout.order.map((id, idx) => {
        const k = byId.get(id)!;
        const on = layout.visible.includes(id);
        return (
          <View key={id} style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingLeft: space.sm, minHeight: 50 }}>
            <PocketCheck checked={on} onChange={() => save(layout.order, on ? layout.visible.filter((x) => x !== id) : [...layout.visible, id])} label={`${on ? "隐藏" : "显示"} ${k.a11y}`} />
            <Text style={{ flex: 1, color: p.ink, fontFamily: k.mono ? fonts.mono : fonts.body, fontSize: 15, paddingLeft: space.xs }}>{k.label}</Text>
            <RowAction icon="arrow-up" disabled={idx === 0} onPress={() => move(idx, -1)} a11y={`${k.a11y} 上移`} />
            <RowAction icon="arrow-down" disabled={idx === layout.order.length - 1} onPress={() => move(idx, 1)} a11y={`${k.a11y} 下移`} />
          </View>
        );
      })}
    </PocketDialog>
  );
}

/**
 * Typing straight into the terminal: an invisible box holds the keyboard, and
 * every change goes to the terminal at once, so what is typed shows up on the
 * terminal screen itself. Hosts without `terminal.input` report `unsupported`.
 */
function useDirectTyping(agent: Agent, onError: (message: string, unsupported: boolean) => void) {
  const box = useRef<ComponentRef<typeof RNTextInput>>(null);
  const line = useRef("");
  const out = useRef({ queue: "", busy: false });
  const inputSeq = useRef(0);
  const retryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const imeComposing = useRef(false);
  const imeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingImeText = useRef<string | null>(null);
  const clearGuardUntil = useRef(0);
  const [on, setOn] = useState(false);

  useEffect(
    () => () => {
      if (retryTimer.current) clearTimeout(retryTimer.current);
      if (imeTimer.current) clearTimeout(imeTimer.current);
    },
    [],
  );

  async function flush() {
    const o = out.current;
    if (o.busy) return;
    o.busy = true;
    while (o.queue) {
      const data = o.queue;
      o.queue = "";
      const pieces = chunks(data);
      let sent = 0;
      try {
        for (const piece of pieces) {
          const inputId = `rn-${Date.now().toString(36)}-${++inputSeq.current}`;
          await call(agent.deviceId, "terminal.input", { agent: agent.key, data: piece, inputId });
          sent += 1;
        }
      } catch (e) {
        const err = e as RelayError;
        const resolved = resolveDirectTypingFlushError({
          pieces,
          sentCount: sent,
          pendingQueue: o.queue,
          error: err,
        });
        o.queue = resolved.nextQueue;
        if (resolved.shouldRetry && !retryTimer.current) {
          retryTimer.current = setTimeout(() => {
            retryTimer.current = null;
            void flush();
          }, DIRECT_TYPING_RETRY_MS);
        }
        onError(resolved.message, resolved.unsupported);
        if (resolved.blurInput) box.current?.blur();
        break;
      }
    }
    o.busy = false;
  }
  function push(data: string) {
    if (!data) return;
    out.current.queue += data;
    void flush();
  }
  function commitPendingIme() {
    if (imeTimer.current) {
      clearTimeout(imeTimer.current);
      imeTimer.current = null;
    }
    imeComposing.current = false;
    const next = pendingImeText.current;
    if (next === null) return;
    pendingImeText.current = null;
    push(typingDiff(line.current, next));
    line.current = next;
  }
  const input = (
    <RNTextInput
      ref={box}
      onChangeText={(v) => {
        if (v === "" && line.current === "" && Date.now() < clearGuardUntil.current) return;
        const looksLikeImeComposition = /['\u2006\u3000]/.test(v) || imeComposing.current;
        if (looksLikeImeComposition) {
          imeComposing.current = true;
          pendingImeText.current = v;
          if (imeTimer.current) clearTimeout(imeTimer.current);
          imeTimer.current = setTimeout(commitPendingIme, 35);
          return;
        }
        if (pendingImeText.current !== null) commitPendingIme();
        push(typingDiff(line.current, v));
        line.current = v;
      }}
      onKeyPress={(e) => {
        // Deleting past what was typed here still reaches the terminal.
        if (e.nativeEvent.key === "Backspace" && line.current === "" && !imeComposing.current) push("\x7f");
      }}
      onSubmitEditing={() => {
        commitPendingIme();
        push("\r");
        line.current = "";
        clearGuardUntil.current = Date.now() + 120;
        box.current?.clear();
      }}
      submitBehavior="submit"
      onFocus={() => setOn(true)}
      onBlur={() => {
        commitPendingIme();
        setOn(false);
      }}
      autoCapitalize="none"
      autoCorrect={false}
      spellCheck={false}
      caretHidden
      accessibilityLabel="直接输入到终端"
      style={{ position: "absolute", left: 0, bottom: 0, width: 1, height: 1, opacity: 0 }}
    />
  );
  const start = useCallback(() => {
    // The phone's own key panel may have typed in between: start the line afresh.
    pendingImeText.current = null;
    imeComposing.current = false;
    line.current = "";
    clearGuardUntil.current = Date.now() + 120;
    box.current?.clear();
    box.current?.focus();
  }, []);
  const stop = useCallback(() => box.current?.blur(), []);
  return { on, input, start, stop, push };
}

export interface ComposerExternalCommand {
  kind: "model" | "thinking" | "usage";
  seq: number;
}

/**
 * `chat`: a message box (keys behind a toggle). `terminal`: the key bar only, so the screen gets the room;
 * the keyboard button types straight into the terminal (older hosts: a one-line box).
 */
export function Composer({
  agent,
  bottomInset,
  mode,
  onOpenTerminal,
  hasReasoningEvents,
  rewindRequest,
  composerCommand,
}: {
  agent: Agent;
  bottomInset: number;
  mode: "chat" | "terminal";
  onOpenTerminal?: () => void;
  hasReasoningEvents?: boolean;
  rewindRequest?: { eventId: string; seq: number } | null;
  composerCommand?: ComposerExternalCommand | null;
}) {
  const p = usePalette();
  const qc = useQueryClient();
  const insets = useSafeAreaInsets();
  const { width, height } = useWindowDimensions();
  const { keyboardOpen, keyboardHeight } = useKeyboardState();
  const mobileUiV3 = useSettings((x) => x.mobileUiV3);
  const [v3PlusOpen, setV3PlusOpen] = useState(false);
  const [text, setTextState] = useState(() => getMobileDraft(agent.key).text);
  /** Pictures to go with the next message (chat only). */
  const [pictures, setPicturesState] = useState<Attachment[]>(() => getMobileDraft(agent.key).pictures);
  const draftKeyRef = useRef(agent.key);
  draftKeyRef.current = agent.key;
  const setText = useCallback((next: string | ((prev: string) => string)) => {
    setTextState((prev) => {
      const val = typeof next === "function" ? next(prev) : next;
      setMobileDraftText(draftKeyRef.current, val);
      return val;
    });
  }, []);
  const setPictures = useCallback((next: Attachment[] | ((prev: Attachment[]) => Attachment[])) => {
    setPicturesState((prev) => {
      const val = typeof next === "function" ? next(prev) : next;
      setMobileDraftPictures(draftKeyRef.current, val);
      return val;
    });
  }, []);
  const [previewGallery, setPreviewGallery] = useState<{ items: MobileLightboxItem[]; index: number } | null>(null);
  const openPicturesLightbox = useCallback((pics: readonly Attachment[], startIndex: number) => {
    if (!pics.length) return;
    const items: MobileLightboxItem[] = pics.map((pic, idx) => ({
      id: pic.id,
      name: pic.name || `图片 ${idx + 1}`,
      uri: `data:${pic.mime};base64,${pic.data}`,
      mime: pic.mime,
      sizeBytes: pic.bytes,
      width: pic.width,
      height: pic.height,
    }));
    setPreviewGallery({ items, index: Math.max(0, Math.min(startIndex, items.length - 1)) });
  }, []);
  const [picking, setPicking] = useState(false);
  const [extra, setExtra] = useState(false);
  const lastSendRef = useRef<{ sig: string; at: number } | null>(null);
  const v3InputRef = useRef<ComponentRef<typeof RNTextInput>>(null);
  const v3InputFocusedRef = useRef(false);
  const classicInputRef = useRef<ComponentRef<typeof RNTextInput>>(null);
  const [toast, setToast] = useState<string | null>(null);
  /** The host cannot take direct typing: fall back to the one-line box. */
  const [boxOnly, setBoxOnly] = useState(false);
  /** The phone's own key panel is open (terminal only). */
  const [pad, setPad] = useState(false);
  const termInput = useSettings((x) => x.termInput);
  const setSettings = useSettings((x) => x.set);
  const direct = useDirectTyping(agent, (message, unsupported) => {
    if (unsupported) {
      setBoxOnly(true);
      setExtra(true);
      setPad(false);
      setToast("这台电脑的 hrp 版本还不支持直接打字，先用输入框发送");
    } else setToast(message);
  });
  // Switching between chat and terminal folds the extras and puts the keyboard away.
  const [shownMode, setShownMode] = useState(mode);
  if (shownMode !== mode) {
    setShownMode(mode);
    setExtra(false);
    setPad(false);
  }
  const stopDirect = direct.stop;
  useEffect(() => stopDirect, [mode, stopDirect]);
  const showKeys = mode === "terminal" || extra;
  const showInput = mode === "chat" || (extra && boxOnly);
  /** A key press or "让它继续" on its way (messages go out on their own, see lib/outbox). */
  const [sending, setSending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const stopAgent = useCallback(() => {
    if (stopping) return;
    setStopping(true);
    void call(agent.deviceId, "terminal.interrupt", { agent: agent.key })
      .catch(() => undefined)
      .finally(() => setStopping(false));
  }, [agent.deviceId, agent.key, stopping]);
  /** This phone's messages that wait in the agent's input box: their bubbles say "排队中" already. */
  const pendingForAgent = usePending((s) => s.byAgent[agent.key]);
  const mineWaiting = useMemo(
    () => (pendingForAgent ?? []).filter((x) => x.state === "queued" && x.waiting && !x.echo).length,
    [pendingForAgent],
  );
  useEffect(() => {
    ensureMobileQueueWatcher();
  }, []);
  const queued = useMobileQueue((s) => s.byAgent[agent.key] ?? EMPTY_MOBILE_QUEUE);
  const pendingSwitch = useMobileQueue((s) => s.pendingSwitchByAgent[agent.key]);
  const isSteering = useMobileQueue((s) => Boolean(s.steering[agent.key]));
  const hostHeldCount = Math.max(0, (agent.queued ?? 0) - mineWaiting);
  const rawTerminalQueued = useMemo(
    () =>
      agent.queuedItems?.length
        ? agent.queuedItems
        : hostHeldCount > 0 && agent.queuedText
          ? [agent.queuedText]
          : EMPTY_TERMINAL_QUEUED,
    [agent.queuedItems, agent.queuedText, hostHeldCount],
  );
  const terminalQueuedItems = useMemo(() => {
    if (!rawTerminalQueued.length) return [];
    const recentEvents = getMobileSessionEvents(agent.key) ?? [];
    const recentUserRows: Row[] = recentEvents
      .slice(-24)
      .filter((e): e is Extract<ConvEvent, { kind: "user_message" }> => e.kind === "user_message" && !e.synthetic)
      .map((e) => ({ type: "user", id: e.id, text: e.text, ts: e.ts }));
    const activePending = (pendingForAgent ?? []).filter((x) => !x.echo);
    return filterMobileTerminalQueuedItems(
      rawTerminalQueued,
      activePending,
      queued.map((q) => q.text),
      recentUserRows,
    );
  }, [agent.key, pendingForAgent, queued, rawTerminalQueued]);
  const totalQueued = queued.length + Math.max(hostHeldCount, terminalQueuedItems.length);
  const textScale = useSettings((x) => x.textScale);
  const [tuning, setTuning] = useState(false);
  const [usageOpen, setUsageOpen] = useState(false);
  const [usageLoading, setUsageLoading] = useState(false);
  const snapshot = useSharedUsageReport(agent.key);
  const usageData = agent.sessionKey && snapshot?.sessionKey && agent.sessionKey !== snapshot.sessionKey ? null : snapshot;
  const [showUsageDetails, setShowUsageDetails] = useState(false);
  const [usageError, setUsageError] = useState<string | null>(null);
  const usageSheetTranslateY = useRef(new Animated.Value(0)).current;
  const usageSheetScrollYRef = useRef(0);
  const dismissUsageSheet = useCallback(() => {
    Animated.timing(usageSheetTranslateY, {
      toValue: 480,
      duration: 180,
      useNativeDriver: true,
    }).start(() => {
      usageSheetTranslateY.setValue(0);
      setUsageOpen(false);
    });
  }, [usageSheetTranslateY]);
  const usageSheetPan = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => true,
        onStartShouldSetPanResponderCapture: () => false,
        onMoveShouldSetPanResponder: (_evt, g) =>
          canStartSheetSwipeDown({ dy: g.dy, dx: g.dx, scrollOffsetY: 0, fromHandle: true }),
        onMoveShouldSetPanResponderCapture: (_evt, g) =>
          canStartSheetSwipeDown({ dy: g.dy, dx: g.dx, scrollOffsetY: 0, fromHandle: true }),
        onPanResponderTerminationRequest: () => false,
        onShouldBlockNativeResponder: () => true,
        onPanResponderGrant: () => {
          usageSheetTranslateY.stopAnimation();
        },
        onPanResponderMove: (_evt, g) => {
          usageSheetTranslateY.setValue(clampSheetDragOffset(g.dy, 520));
        },
        onPanResponderRelease: (_evt, g) => {
          if (shouldDismissSheetSwipe({ dy: g.dy, vy: g.vy })) {
            dismissUsageSheet();
          } else {
            Animated.spring(usageSheetTranslateY, { toValue: 0, useNativeDriver: true }).start();
          }
        },
        onPanResponderTerminate: () => {
          Animated.spring(usageSheetTranslateY, { toValue: 0, useNativeDriver: true }).start();
        },
      }),
    [dismissUsageSheet, usageSheetTranslateY],
  );
  useEffect(() => {
    if (usageOpen) {
      usageSheetScrollYRef.current = 0;
      usageSheetTranslateY.setValue(0);
    }
  }, [usageOpen, usageSheetTranslateY]);
  const [usageRequests] = useState(createUsageRequests);
  useEffect(() => {
    setUsageLoading(false);
    return usageRequests.reset;
  }, [agent.key, agent.sessionKey, usageRequests]);
  const usageColdRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const usagePostTurnTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prevQuotaTurnRef = useRef<{ key: string; status: Agent["status"]; turn?: number }>({
    key: agent.key,
    status: agent.status,
    turn: agent.turn,
  });
  const [resumeOpen, setResumeOpen] = useState(false);
  const [resumeQuery, setResumeQuery] = useState("");
  const [resumeScopeCwd, setResumeScopeCwd] = useState(true);
  const [resumeLoading, setResumeLoading] = useState(false);
  const [resumeBusyId, setResumeBusyId] = useState<string | null>(null);
  const [resumeItems, setResumeItems] = useState<RestorableSession[]>([]);
  const [rewindOpen, setRewindOpen] = useState(false);
  const [rewindSelectedId, setRewindSelectedId] = useState<string | null>(null);
  const [rewindQuery, setRewindQuery] = useState("");
  const [rewindIncludePrior, setRewindIncludePrior] = useState(false);
  const [rewindBusy, setRewindBusy] = useState(false);
  const lastRewindReqSeqRef = useRef<number>(0);
  useEffect(() => {
    if (!rewindRequest || rewindRequest.seq === lastRewindReqSeqRef.current) return;
    lastRewindReqSeqRef.current = rewindRequest.seq;
    setRewindSelectedId(rewindRequest.eventId);
    setRewindQuery("");
    setRewindIncludePrior(false);
    setRewindOpen(true);
  }, [rewindRequest]);
  const [quotaTab, setQuotaTab] = useState<string>("");
  const [modelOpen, setModelOpen] = useState<false | "model" | "thinking">(false);
  const [modelLoading, setModelLoading] = useState(false);
  const [modelData, setModelData] = useState<AgentModelsResult | null>(null);
  const [modelError, setModelError] = useState<string | null>(null);
  const [modelFilter, setModelFilter] = useState("");
  const [modelSwitchGuard, setModelSwitchGuard] = useState<MobileModelSwitchGuard | null>(null);
  const modelSwitchGuardRef = useRef<MobileModelSwitchGuard | null>(null);
  modelSwitchGuardRef.current = modelSwitchGuard;
  const modelSwitchSeqRef = useRef(0);
  const [modelSwitchRefresher] = useState(() => createPostSwitchModelRefresher());
  const activeSwitchGuard = modelSwitchGuard?.key === agent.key ? modelSwitchGuard : null;
  const modelOverride = activeSwitchGuard?.currentModel;
  const thinkingOverride = activeSwitchGuard?.currentThinking;
  const [ompTab, setOmpTab] = useState<"session" | "roles">("session");
  const [editingRole, setEditingRole] = useState<OmpModelRole | null>(null);
  const [btwCardsByAgent, setBtwCardsByAgent] = useState<Record<string, MobileBtwCard | undefined>>({});
  const [btwCopiedId, setBtwCopiedId] = useState<string | null>(null);
  const btwGenRef = useRef<Record<string, string>>({});
  const btwCancelRef = useRef<Record<string, () => void>>({});
  const activeBtwCard = mode === "chat" ? btwCardsByAgent[agent.key] : undefined;
  const isBtwDraft = mode === "chat" && /^\/btw(?:\s|$)/i.test(text.trim());
  const [slashDismissedFor, setSlashDismissedFor] = useState<string | null>(null);

  useEffect(() => {
    return () => {
      Object.values(btwCancelRef.current).forEach((cancel) => cancel());
      btwCancelRef.current = {};
    };
  }, []);

  useEffect(() => {
    void hydrateMobileDrafts();
    const unsub = onDraftsHydrated(() => {
      const d = getMobileDraft(agent.key);
      if (d.text) setTextState((cur) => cur || d.text);
    });
    const d = getMobileDraft(agent.key);
    setTextState(d.text);
    setPicturesState(d.pictures);
    setSlashDismissedFor(null);
    setUsageOpen(false);
    setShowUsageDetails(false);
    setUsageError(null);
    setQuotaTab("");
    return () => {
      unsub();
    };
  }, [agent.key]);

  // Rebinding the same pane must discard its picker before paint without
  // resetting the user's draft. Block callbacks still owned by the old binding.
  const [modelBinding, setModelBinding] = useState(() => ({ key: agent.key, session: agent.sessionKey, pid: agent.programPid }));
  if (modelBinding.key !== agent.key || modelBinding.session !== agent.sessionKey || modelBinding.pid !== agent.programPid) {
    setModelBinding({ key: agent.key, session: agent.sessionKey, pid: agent.programPid });
    setModelOpen(false);
    setModelData(null);
    setModelError(null);
    setModelLoading(false);
    setModelFilter("");
    setModelSwitchGuard(null);
    setOmpTab("session");
    setEditingRole(null);
  }
  useEffect(() => () => { modelSwitchSeqRef.current += 1; modelSwitchRefresher.clear(); }, [modelBinding, modelSwitchRefresher]);

  const { key: modelKey, model: reportedModel, thinkingLevel: reportedEffort, harness: modelHarness } = agent;
  useEffect(() => {
    setModelSwitchGuard((prev) => reconcileMobileGuardOnAgentUpdate(prev, {
      key: modelKey, model: reportedModel, thinkingLevel: reportedEffort, harness: modelHarness,
    }));
  }, [modelKey, reportedModel, reportedEffort, modelHarness]);
  const termKeys = useSettings((x) => x.termKeys);
  const keys = useMemo(() => visibleTermKeys(normalizeTermKeyLayout(termKeys)), [termKeys]);
  const online = useLive((s) => s.devices[agent.deviceId]?.online ?? false);
  const isOmp = !agent.isShell && normalizeSwitchHarness(agent.harness) === "omp";
  const isCodex = normalizeSwitchHarness(agent.harness) === "codex";
  const effectiveHasReasoning = useMemo(() => {
    if (hasReasoningEvents !== undefined) return hasReasoningEvents;
    const queries = qc.getQueriesData<{ events?: Array<{ kind?: string }> }>({
      queryKey: ["session.events", agent.key],
    });
    return queries.some(([, data]) => Array.isArray(data?.events) && data.events.some((e) => e.kind === "reasoning"));
  }, [hasReasoningEvents, qc, agent.key, modelOpen]);
  const latestTranscriptModel = useMemo(() => {
    const queries = qc.getQueriesData<{
      events?: Array<{ kind?: string; partial?: boolean; truncated?: boolean; model?: string }>;
    }>({
      queryKey: ["session.events", agent.key],
    });
    for (const [, data] of queries) {
      const evs = data?.events;
      if (!Array.isArray(evs)) continue;
      for (let i = evs.length - 1; i >= 0; i -= 1) {
        const ev = evs[i];
        if (!ev || ev.kind !== "assistant_message" || ev.partial || ev.truncated) continue;
        const safe = sanitizePlausibleModelId(ev.model);
        if (safe) return safe;
      }
    }
    return undefined;
  }, [qc, agent.key, agent.model, modelOpen]);
  // Read peer models lazily when the model sheet opens (never subscribe Composer to the entire useLive.agents map).
  const peerModels = useMemo(() => {
    if (!modelOpen) return [];
    const allAgentsByHost = useLive.getState().agents;
    const targetHarness = normalizeSwitchHarness(agent.harness);
    const allowCross = targetHarness === "omp" || targetHarness === "pi" || targetHarness === "opencode" || targetHarness === "hermes" || targetHarness === "aider" || targetHarness === "goose";
    const same: string[] = [];
    const other: string[] = [];
    const seen = new Set<string>();
    const safeSelf = sanitizePlausibleModelId(agent.model);
    const curClean = safeSelf ? stripModelEffortSuffix(safeSelf).toLowerCase() : "";
    for (const list of Object.values(allAgentsByHost)) {
      for (const a of list) {
        if (a.isShell || !a.model?.trim()) continue;
        const clean = stripModelEffortSuffix(a.model);
        if (!isPlausibleModelId(clean)) continue;
        const low = clean.toLowerCase();
        if (!low || low === curClean || seen.has(low)) continue;
        seen.add(low);
        if (normalizeSwitchHarness(a.harness) === targetHarness) same.push(clean);
        else if (allowCross) other.push(clean);
      }
    }
    return [...same, ...other];
  }, [modelOpen, agent.harness, agent.model]);
  const safeAgentModel = sanitizePlausibleModelId(agent.model);
  const inferredMeta = useMemo(
    () =>
      agent.isShell
        ? {}
        : inferAgentModelAndThinking(
            agent.harness,
            sanitizePlausibleModelId(modelOverride) ?? safeAgentModel ?? latestTranscriptModel,
            {
              hasReasoningEvents: effectiveHasReasoning,
              thinkingLevel: modelOverride ? undefined : agent.thinkingLevel,
            },
          ),
    [agent.isShell, agent.harness, modelOverride, safeAgentModel, latestTranscriptModel, agent.thinkingLevel, effectiveHasReasoning],
  );
  const fallbackModelData = useMemo(
    () =>
      synthesizeFallbackAgentModels(agent, peerModels, {
        hasReasoningEvents: effectiveHasReasoning,
        thinkingLevel: agent.thinkingLevel,
      }),
    [agent.harness, agent.model, agent.thinkingLevel, agent.isShell, agent.source, peerModels, effectiveHasReasoning],
  );
  const effectiveCurrentModel = resolveEffectiveModelId({
    overrideModel: modelOverride,
    fetchedModel: modelData?.currentModel,
    agentModel: inferredMeta.currentModel || safeAgentModel,
    transcriptTurnModel: latestTranscriptModel,
  });
  const resolvedLookupModel =
    isOmp && effectiveCurrentModel?.startsWith("@")
      ? stripModelEffortSuffix(modelData?.modelRoles?.[effectiveCurrentModel.slice(1).toLowerCase()] ?? effectiveCurrentModel)
      : effectiveCurrentModel;
  const effectiveModelOpt = useMemo(
    () =>
      findModelOptionForModel(modelData?.models, resolvedLookupModel, {
        harness: agent.harness,
        modelRoles: modelData?.modelRoles,
      }),
    [modelData?.models, modelData?.modelRoles, agent.harness, resolvedLookupModel],
  );
  const liveThinking = thinkingOverride ||
    (modelData?.currentModel === effectiveCurrentModel ? modelData?.currentThinking : undefined) ||
    ((safeAgentModel
      ? sameModelId(safeAgentModel, effectiveCurrentModel)
      : Boolean(effectiveCurrentModel && latestTranscriptModel && sameModelId(latestTranscriptModel, effectiveCurrentModel)))
      ? agent.thinkingLevel || inferredMeta.currentThinking
      : undefined);
  const effectiveThinkingLevels = useMemo(() => {
    if (agent.isShell) return [];
    if (modelData) {
      return resolveThinkingLevelsForModel(
        {
          ...modelData,
          currentThinking: liveThinking,
          harness: modelData.harness || agent.harness,
          models: Array.isArray(modelData.models) ? modelData.models : [],
          hasReasoningEvents: effectiveHasReasoning,
        },
        effectiveCurrentModel,
      );
    }
    return inferredMeta.thinkingLevels ?? [];
  }, [agent.isShell, agent.harness, modelData, effectiveCurrentModel, liveThinking, effectiveHasReasoning, inferredMeta.thinkingLevels]);
  const effectiveCurrentThinking =
    effectiveThinkingLevels.length === 0
      ? ""
      : (
          clampThinkingLevel(
            effectiveThinkingLevels,
            liveThinking,
          ) ?? ""
        ).toLowerCase();

  const loadModelsWithTerminalFallback = useCallback(async (): Promise<AgentModelsResult> => {
    const synth = synthesizeFallbackAgentModels(agent, peerModels, {
      hasReasoningEvents: effectiveHasReasoning,
      thinkingLevel: agent.thinkingLevel,
    });
    let base: AgentModelsResult;
    try {
      const res = await call(agent.deviceId, "agent.models", { agent: agent.key });
      if (res.models.length === 0) {
        base = {
          ...res,
          models: synth.models,
          ...(res.thinkingLevels?.length
            ? {}
            : synth.thinkingLevels?.length && (!isCodex || sameModelId(res.currentModel, synth.currentModel))
              ? { thinkingLevels: synth.thinkingLevels, canSwitchThinking: res.canSwitch, thinkingLabel: "思考等级" }
              : {}),
        };
      } else {
        base = res;
      }
    } catch {
      base = synth;
    }

    const harness = base.harness || agent.harness;
    const rawBaseModels = Array.isArray(base.models) ? base.models : [];
    const baseModels = rawBaseModels.filter((m) => m && typeof m.id === "string" && isPlausibleModelId(m.id));
    const curModel = sanitizePlausibleModelId(base.currentModel) || "";
    if (baseModels.length !== rawBaseModels.length || curModel !== (base.currentModel?.trim() || "")) {
      base = {
        ...base,
        models: baseModels,
        ...(curModel ? { currentModel: curModel } : { currentModel: undefined }),
      };
    }
    const matchedCur = curModel
      ? findModelOptionForModel(baseModels, curModel, { harness, modelRoles: base.modelRoles })
      : undefined;
    const curNonReasoning =
      matchedCur?.reasoning === false ||
      (matchedCur?.thinkingLevels !== undefined && matchedCur.thinkingLevels.length === 0) ||
      (curModel ? isNonReasoningModelName(curModel) : false);
    const missingModel = !curModel;
    const missingThinking = !base.currentThinking?.trim() && !curNonReasoning;
    if ((missingModel || missingThinking) && (agent.source === "hc" || agent.source === "herdr") && !agent.isShell) {
      const termRes = await call(agent.deviceId, "terminal.read", { agent: agent.key, lines: 24 }).catch(() => null);
      const screenText = termRes?.text || termRes?.ansi || "";
      if (screenText.trim()) {
        return applyTerminalModelFallback(base, harness, screenText, {
          model: agent.model,
          thinkingLevel: agent.thinkingLevel,
          hasReasoningEvents: effectiveHasReasoning,
        });
      }
    }
    return base;
  }, [agent, peerModels, effectiveHasReasoning, isCodex]);

  const loadModelsRef = useRef(loadModelsWithTerminalFallback);
  loadModelsRef.current = loadModelsWithTerminalFallback;

  const commitFetchedModelData = useCallback(
    (res: AgentModelsResult, reqAgentKey: string) => {
      if (draftKeyRef.current !== reqAgentKey) return;
      const guard = modelSwitchGuardRef.current?.key === reqAgentKey ? modelSwitchGuardRef.current : null;
      setModelData((cur) => mergeFetchedModelDataWithGuard(cur, res, guard, agent.harness, effectiveHasReasoning));
    },
    [agent.harness, effectiveHasReasoning],
  );
  const commitFetchedModelDataRef = useRef(commitFetchedModelData);
  commitFetchedModelDataRef.current = commitFetchedModelData;

  useEffect(() => {
    if (!online || agent.isShell || pendingSwitch?.applying || (agent.source !== "hc" && agent.source !== "herdr")) return;
    let alive = true;
    const reqAgentKey = agent.key;
    const seq = modelSwitchSeqRef.current;
    // Defer non-critical model list RPC until after navigation & initial chat first-paint settle.
    const cancelDeferred = scheduleAfterMobileInteractions(getDetailInteractionRunner(), () => {
      if (!alive) return;
      void loadModelsRef.current().then((res) => {
        if (alive && modelSwitchSeqRef.current === seq) commitFetchedModelDataRef.current(res, reqAgentKey);
      });
    });
    return () => {
      alive = false;
      cancelDeferred();
    };
  }, [online, agent.deviceId, agent.key, agent.harness, agent.model, agent.thinkingLevel, agent.sessionKey, agent.programPid, agent.isShell, agent.source, effectiveHasReasoning, pendingSwitch?.applying, pendingSwitch?.failure]);
  const coral = statusColors("blocked", p).fg;
  const slashQuery = mode === "chat" && !agent.isShell ? extractSlashQuery(text) : null;
  const [commandsDeferredReady, setCommandsDeferredReady] = useState(false);
  useEffect(() => {
    setCommandsDeferredReady(false);
    if (!online || agent.isShell || mode !== "chat") return;
    return scheduleAfterMobileInteractions(getDetailInteractionRunner(), () => {
      setCommandsDeferredReady(true);
    });
  }, [online, agent.key, agent.programPid, agent.sessionKey, agent.isShell, mode]);
  const cmdQ = useQuery({
    queryKey: ["agent.commands", agent.key, agent.programPid, agent.sessionKey],
    queryFn: () => call(agent.deviceId, "agent.commands", { agent: agent.key }),
    enabled: online && !agent.isShell && mode === "chat" && (commandsDeferredReady || slashQuery !== null),
    staleTime: 30_000,
    retry: false,
  });
  const installedMobilePlugins = useExtensions((s) => s.installedPlugins);
  const allSlashCommands = useMemo(() => {
    const builtins = builtinSlashCommands(agent.harness, agent.isShell);
    const extCmds: SlashCommandItem[] = getMobilePluginSlashCommands({
      ...useExtensions.getState(),
      installedPlugins: installedMobilePlugins,
    }).map((c) => ({
      name: c.name,
      description: `${c.description}（扩展：${c.pluginNameZh}）`,
      category: "custom",
      source: "user",
    }));
    return mergeSlashCommands(builtins, [...(cmdQ.data?.commands ?? []), ...extCmds]);
  }, [agent.harness, agent.isShell, cmdQ.data?.commands, installedMobilePlugins]);
  const slashMatches = useMemo(() => {
    if (slashQuery === null) return [];
    return matchSlashCommands(allSlashCommands, slashQuery);
  }, [allSlashCommands, slashQuery]);

  useEffect(() => {
    if (!online) return;
    // The computer's send queue moves the marks on the bubbles of messages sent from here.
    const onEvent = (event: any) => {
      if (event?.kind === "queue" && event.queueId) onQueueEvent(agent.key, event);
    };
    // The open terminal's stream carries them already; a second one would paint the whole screen again.
    if (mode === "terminal") return onQueue(agent.key, onEvent);
    // No screen needed. Computers before `screen: false` still send one; `history: 1` keeps it small
    // (they read a 0 as the default 120).
    const params: TerminalStreamParams = { agent: agent.key, screen: false, history: 1 };
    return subscribe(agent.deviceId, "terminal", params, onEvent);
  }, [agent.deviceId, agent.key, online, mode]);

  function refreshSoon() {
    setTimeout(() => {
      qc.invalidateQueries({ queryKey: ["terminal.tail", agent.key] });
      qc.invalidateQueries({ queryKey: ["terminal.read", agent.key] });
    }, 180);
    setTimeout(() => {
      qc.invalidateQueries({ queryKey: ["terminal.tail", agent.key] });
      qc.invalidateQueries({ queryKey: ["terminal.read", agent.key] });
      qc.invalidateQueries({ queryKey: ["session.events", agent.key] });
    }, 650);
  }

  const clearUsageTimers = useCallback(() => {
    if (usageColdRetryTimerRef.current !== null) {
      clearTimeout(usageColdRetryTimerRef.current);
      usageColdRetryTimerRef.current = null;
    }
    if (usagePostTurnTimerRef.current !== null) {
      clearTimeout(usagePostTurnTimerRef.current);
      usagePostTurnTimerRef.current = null;
    }
  }, []);

  const fetchLiteUsageInBackground = useCallback(
    (opts?: { allowColdRetry?: boolean }) => {
      if (!online || agent.isShell) return;
      const reqAgentKey = agent.key;
      if (usageRequests.pending(reqAgentKey)) return;
      const reqDeviceId = agent.deviceId;
      const request = usageRequests.start(reqAgentKey, true);
      if (!request) return;
      void call(reqDeviceId, "agent.usage", { agent: reqAgentKey, lite: true })
        .then((res) => {
          if (draftKeyRef.current !== reqAgentKey) return;
          if (!request.current()) return;
          const merged = mergeLiteUsageReport(usageReportCache.get(reqAgentKey) ?? null, res);
          publishUsageReport(reqAgentKey, merged);
          if (opts?.allowColdRetry && res.quotas.length === 0) {
            if (usageColdRetryTimerRef.current !== null) clearTimeout(usageColdRetryTimerRef.current);
            usageColdRetryTimerRef.current = setTimeout(() => {
              usageColdRetryTimerRef.current = null;
              if (draftKeyRef.current !== reqAgentKey) return;
              fetchLiteUsageRef.current({ allowColdRetry: false });
            }, INLINE_QUOTA_COLD_RETRY_MS);
          }
        })
        .catch(() => {
          // Silent background probe: keep UI clean when hostd is unreachable or warming.
        })
        .finally(() => {
          request.finish();
        });
    },
    [online, agent.isShell, agent.key, agent.deviceId, usageRequests],
  );
  const fetchLiteUsageRef = useRef(fetchLiteUsageInBackground);
  fetchLiteUsageRef.current = fetchLiteUsageInBackground;

  useEffect(() => {
    clearUsageTimers();
    if (!online || agent.isShell) return;
    // Defer background lite quota probe until after screen transition & chat first-paint settle.
    const cancelDeferred = scheduleAfterMobileInteractions(getDetailInteractionRunner(), () => {
      fetchLiteUsageRef.current({ allowColdRetry: true });
    });
    return () => {
      cancelDeferred();
      clearUsageTimers();
    };
  }, [online, agent.deviceId, agent.key, agent.sessionKey, agent.isShell, clearUsageTimers]);

  useEffect(() => {
    const prev = prevQuotaTurnRef.current;
    prevQuotaTurnRef.current = { key: agent.key, status: agent.status, turn: agent.turn };
    if (prev.key !== agent.key || !online || agent.isShell) return;
    const finishedFromWorking =
      prev.status === "working" && (agent.status === "idle" || agent.status === "done");
    const advancedTurn =
      typeof prev.turn === "number" &&
      typeof agent.turn === "number" &&
      agent.turn > prev.turn &&
      (agent.status === "idle" || agent.status === "done");
    if (!finishedFromWorking && !advancedTurn) return;
    if (usagePostTurnTimerRef.current !== null) clearTimeout(usagePostTurnTimerRef.current);
    const reqAgentKey = agent.key;
    usagePostTurnTimerRef.current = setTimeout(() => {
      usagePostTurnTimerRef.current = null;
      if (draftKeyRef.current !== reqAgentKey) return;
      fetchLiteUsageRef.current({ allowColdRetry: false });
    }, INLINE_QUOTA_POST_TURN_DEBOUNCE_MS);
  }, [agent.key, agent.status, agent.turn, agent.isShell, online]);

  const openUsageCard = useCallback(() => {
    setUsageOpen(true);
    setUsageLoading(true);
    setUsageError(null);
    const reqAgentKey = agent.key;
    const request = usageRequests.start(reqAgentKey, false)!;
    void call(agent.deviceId, "agent.usage", { agent: reqAgentKey })
      .then((res) => {
        if (!request.current() || draftKeyRef.current !== reqAgentKey) return;
        publishUsageReport(reqAgentKey, res);
      })
      .catch((e) => {
        if (!request.current() || draftKeyRef.current !== reqAgentKey) return;
        setUsageError((e as Error).message || "读取用量失败");
      })
      .finally(() => {
        if (request.finish() && draftKeyRef.current === reqAgentKey) setUsageLoading(false);
      });
  }, [agent.deviceId, agent.key, usageRequests]);

  const toggleUsageCard = useCallback(() => {
    if (usageOpen) setUsageOpen(false);
    else openUsageCard();
  }, [usageOpen, openUsageCard]);

  const toggleUsageCardRef = useRef(toggleUsageCard);
  toggleUsageCardRef.current = toggleUsageCard;

  useEffect(() => {
    publishUsageOpenState(agent.key, usageOpen);
    return () => {
      publishUsageOpenState(agent.key, false);
    };
  }, [agent.key, usageOpen]);

  useEffect(
    () => onUsageCardToggleRequest(agent.key, () => toggleUsageCardRef.current()),
    [agent.key],
  );

  const inlineQuota = useMemo(
    () =>
      agent.isShell
        ? null
        : pickInlineQuotaSummary(
            usageData?.quotas,
            agent.harness,
            usageData?.model ?? agent.model,
          ),
    [agent.isShell, usageData?.quotas, agent.harness, usageData?.model, agent.model],
  );

  const openModelPicker = useCallback(
    (panelMode: "model" | "thinking" = "model", nextOmpTab: "session" | "roles" = "session") => {
      setModelOpen(panelMode);
      setOmpTab(nextOmpTab);
      setEditingRole(null);
      setModelFilter("");
      setModelLoading(true);
      setModelError(null);
      const reqAgentKey = agent.key;
      const seq = modelSwitchSeqRef.current;
      void loadModelsWithTerminalFallback()
        .then((res) => {
          if (draftKeyRef.current !== reqAgentKey || modelSwitchSeqRef.current !== seq) return;
          setModelError(null);
          commitFetchedModelData(res, reqAgentKey);
        })
        .finally(() => {
          if (draftKeyRef.current === reqAgentKey) setModelLoading(false);
        });
    },
    [agent.key, commitFetchedModelData, loadModelsWithTerminalFallback],
  );

  const lastComposerCommandSeqRef = useRef(0);
  useEffect(() => {
    if (!composerCommand || composerCommand.seq === lastComposerCommandSeqRef.current) return;
    lastComposerCommandSeqRef.current = composerCommand.seq;
    if (composerCommand.kind === "usage") {
      openUsageCard();
    } else if (composerCommand.kind === "model") {
      openModelPicker("model");
    } else if (composerCommand.kind === "thinking") {
      openModelPicker("thinking");
    }
  }, [composerCommand, openModelPicker, openUsageCard]);

  function applyModelOrThinking(opts: { modelId?: string; thinkingLevel?: string }) {
    const cleanModel = opts.modelId?.trim();
    const cleanThinking = opts.thinkingLevel?.trim().toLowerCase();
    if (!cleanModel && !cleanThinking) return;
    if ((!pendingSwitch && isModelSelectionCurrent(opts, {
      currentModel: effectiveCurrentModel, currentThinking: effectiveCurrentThinking,
    })) || (pendingSwitch && !pendingSwitch.failure && isModelSelectionCurrent(opts, {
      currentModel: pendingSwitch.modelId, currentThinking: pendingSwitch.thinkingLevel,
    }))) {
      setModelOpen(false);
      return;
    }
    const prevGuard = modelSwitchGuardRef.current;
    const prevModelData = modelData;
    const previousModel = effectiveCurrentModel;
    const previousThinking = effectiveCurrentThinking || undefined;
    const resolvedRequestedModel = cleanModel
      ? isOmp && cleanModel.startsWith("@")
        ? stripModelEffortSuffix(modelData?.modelRoles?.[cleanModel.slice(1).toLowerCase()] ?? "") || cleanModel
        : stripModelEffortSuffix(cleanModel)
      : undefined;
    setModelOpen(false);
    const desc = [cleanModel, cleanThinking ? `思考 ${formatEffortLabel(cleanThinking)}` : undefined].filter(Boolean).join(" · ");
    const plan = buildHarnessSwitchCommands(agent.harness, { modelId: cleanModel, thinkingLevel: cleanThinking });
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => undefined);
    const liveEvents =
      getMobileSessionEvents(agent.key) ??
      qc
        .getQueriesData<{ events?: ConvEvent[] }>({ queryKey: ["session.events", agent.key, null] })
        .map(([, d]) => d?.events)
        .find((ev) => Array.isArray(ev) && ev.length > 0);
    const busy = isMobileAgentEffectivelyWorking(agent, liveEvents);
    if (busy || (isCodex && (cleanThinking || pendingSwitch))) {
      const queued = scheduleMobilePendingSwitch(agent, {
        ...(cleanModel ? { modelId: cleanModel } : {}),
        ...(cleanThinking ? { thinkingLevel: cleanThinking } : {}),
        label: desc,
      }, { models: modelData?.models, currentModel: effectiveCurrentModel, currentThinking: effectiveCurrentThinking });
      if (queued && !busy) runDrainTick();
      if (!queued && cleanThinking === "persistent") setToast("待切换的模型不支持持续模式");
      return;
    }
    cancelMobilePendingSwitch(agent.key);
    const reqAgentKey = agent.key;
    const switchSeq = ++modelSwitchSeqRef.current; modelSwitchRefresher.clear();
    const samePrevGuard = prevGuard?.key === reqAgentKey ? prevGuard : null;
    const optimisticGuard: MobileModelSwitchGuard = {
      key: reqAgentKey,
      baseModel: agent.model || previousModel,
      baseThinking: agent.thinkingLevel || previousThinking,
      requestedModel: resolvedRequestedModel ?? samePrevGuard?.requestedModel,
      requestedThinking: cleanThinking ?? (resolvedRequestedModel ? undefined : samePrevGuard?.requestedThinking),
      currentModel: resolvedRequestedModel ?? samePrevGuard?.currentModel,
      currentThinking: cleanThinking ?? (resolvedRequestedModel ? undefined : samePrevGuard?.currentThinking),
    };
    // A CLI picker can remain open, reject a choice or repaint late. Keep the
    // previous observed model visible until this exact request is confirmed.
    void call(agent.deviceId, "agent.setModel", {
      agent: agent.key, target: codexSwitchTarget(agent),
      ...(cleanModel ? { modelId: cleanModel } : {}), ...(cleanThinking ? { thinkingLevel: cleanThinking } : {}),
    }, AGENT_SET_MODEL_RPC_TIMEOUT_MS).then((res) => {
        if (draftKeyRef.current !== reqAgentKey || modelSwitchSeqRef.current !== switchSeq) return;
        if (!isModelSwitchConfirmed({ modelId: resolvedRequestedModel ?? (isCodex ? previousModel : undefined), thinkingLevel: cleanThinking }, res)) {
          const isCur = () => draftKeyRef.current === reqAgentKey && modelSwitchSeqRef.current === switchSeq;
          setToast("已提交，等待终端确认");
          modelSwitchRefresher.schedule(() => void loadModelsRef.current().then((d) => { if (isCur()) commitFetchedModelDataRef.current(d, reqAgentKey); }), isCur);
          return;
        }
        const reconciled = reconcileMobilePostSwitchModel({
          observedModel: res.currentModel, observedThinking: res.currentThinking,
          requestedModel: resolvedRequestedModel ?? optimisticGuard.currentModel, requestedThinking: cleanThinking,
          previousModel, previousThinking,
        });
        const confirmedModel = !reconciled.isStaleModel && reconciled.currentModel
          ? preserveMobileProviderQualifiedModel(reconciled.currentModel, resolvedRequestedModel ?? optimisticGuard.currentModel)
          : optimisticGuard.currentModel;
        const confirmedThinking = !reconciled.isStaleThinking && reconciled.currentThinking ? reconciled.currentThinking : optimisticGuard.currentThinking;
        setModelSwitchGuard({ ...optimisticGuard, currentModel: confirmedModel, currentThinking: confirmedThinking });
        setModelData((cur) => cur ? {
          ...cur, ...(confirmedModel ? { currentModel: confirmedModel } : {}),
          ...(confirmedThinking ? { currentThinking: confirmedThinking } : resolvedRequestedModel ? { currentThinking: undefined } : {}),
          ...(res.modelRoles ? { modelRoles: res.modelRoles } : {}),
        } : cur);
        setToast(isCodex && cleanThinking && !cleanModel ? `已切换到${formatEffortLabel(cleanThinking)}` : (!isCodex && res.note) || `已切换：${desc}`);
        refreshSoon();
      })
      .catch(async (e: unknown) => {
        const err = e as { code?: string; message?: string };
        if (isMobileModelSwitchTimeoutError(e)) {
          const isCur = () => draftKeyRef.current === reqAgentKey && modelSwitchSeqRef.current === switchSeq;
          if (!isCur()) return;
          const rec = await reconcileMobileModelSwitchAfterTimeout({
            requested: { modelId: resolvedRequestedModel ?? (isCodex ? previousModel : undefined), thinkingLevel: cleanThinking },
            fetchModels: () => loadModelsRef.current(),
          });
          if (!isCur()) return;
          if (rec.outcome === "confirmed") {
            commitFetchedModelDataRef.current(rec.observed, reqAgentKey);
            setModelSwitchGuard({ ...optimisticGuard, currentModel: rec.observed.currentModel ?? optimisticGuard.currentModel, currentThinking: rec.observed.currentThinking ?? optimisticGuard.currentThinking });
            setToast(`已切换：${desc}`);
            refreshSoon();
          } else {
            modelSwitchRefresher.schedule(() => void loadModelsRef.current().then((d) => { if (isCur()) commitFetchedModelDataRef.current(d, reqAgentKey); }), isCur);
            setToast(rec.notice);
          }
          return;
        }
        if (!isCodex && err?.code === "unsupported" && plan.commands.length > 0) {
          try {
            for (const cmd of plan.commands) await call(agent.deviceId, "terminal.send", { agent: agent.key, text: cmd, enter: true });
            if (draftKeyRef.current !== reqAgentKey || modelSwitchSeqRef.current !== switchSeq) return;
            setToast(`已下发切换指令：${desc}`); refreshSoon();
          } catch (fallbackErr) {
            if (draftKeyRef.current !== reqAgentKey || modelSwitchSeqRef.current !== switchSeq) return;
            setModelSwitchGuard(prevGuard); setModelData(prevModelData); setToast((fallbackErr as Error).message || "切换失败");
          }
        } else {
          if (draftKeyRef.current !== reqAgentKey || modelSwitchSeqRef.current !== switchSeq) return;
          setModelSwitchGuard(prevGuard); setModelData(prevModelData); setToast(err?.message || "切换失败");
        }
      });
  }

  function applyRoleModelChoice(slot: OmpModelRole, modelId: string) {
    const clean = modelId.trim();
    if (!clean || (modelData ?? fallbackModelData).modelRoles?.[slot] === clean) return;
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => undefined);
    setEditingRole(null); setModelFilter("");
    void call(agent.deviceId, "agent.setModel", { agent: agent.key, roleSlot: slot, modelId: clean }, AGENT_SET_MODEL_RPC_TIMEOUT_MS)
      .then((res) => {
        if (res.modelRoles) {
          setModelData((cur) => {
            const base = cur ?? fallbackModelData;
            return { ...base, modelRoles: res.modelRoles };
          });
        }
        setToast(res.note || `已更新 ${slot} 角色 -> ${clean}`);
      })
      .catch((e: unknown) => {
        const err = e as { message?: string };
        setToast(err?.message || `更新角色 ${slot} 失败`);
      });
  }

  function applyModelChoice(modelId: string) {
    applyModelOrThinking({ modelId });
  }

  function applyThinkingChoice(thinkingLevel: string) {
    const effortModel = effectiveModelOpt?.effortModelMap?.[thinkingLevel.toLowerCase()];
    applyModelOrThinking({
      ...(effortModel ? { modelId: effortModel } : {}),
      thinkingLevel,
    });
  }

  const dismissBtwCard = useCallback((targetKey = agent.key) => {
    btwCancelRef.current[targetKey]?.();
    delete btwCancelRef.current[targetKey];
    delete btwGenRef.current[targetKey];
    setBtwCardsByAgent((prev) => {
      if (!prev[targetKey]) return prev;
      const next = { ...prev };
      delete next[targetKey];
      return next;
    });
  }, [agent.key]);

  useEffect(() => {
    return subscribeMobileSessionReset(agent.key, () => {
      dismissBtwCard(agent.key);
    });
  }, [agent.key, dismissBtwCard]);

  const runMobileBtw = useCallback(async (question: string) => {
    const targetKey = agent.key;
    const targetDevice = agent.deviceId;
    const targetTitle = agent.title || agent.name || agent.harness;
    const targetHarness = agent.harness;
    const targetStatus = agent.status;
    const startedAt = Date.now();
    const reqId = `btw-${startedAt}-${Math.random().toString(36).slice(2, 7)}`;

    btwCancelRef.current[targetKey]?.();
    delete btwCancelRef.current[targetKey];
    btwGenRef.current[targetKey] = reqId;

    const isCurrent = () => btwGenRef.current[targetKey] === reqId;
    const patchCard = (card: MobileBtwCard) => {
      if (!isCurrent()) return;
      setBtwCardsByAgent((prev) => ({ ...prev, [targetKey]: card }));
    };

    patchCard({ id: reqId, question, status: "loading" });

    try {
      const res = await call(targetDevice, "agent.btw", { agent: targetKey, question }, 90_000);
      if (res && typeof res.answer === "string" && res.answer.trim()) {
        patchCard({
          id: reqId,
          question,
          status: "done",
          answer: res.answer.trim(),
          model: res.model,
          durationMs: typeof res.durationMs === "number" ? res.durationMs : Math.max(1, Date.now() - startedAt),
        });
        return;
      }
      throw new Error("主机未返回旁路回答");
    } catch (e: unknown) {
      const err = e as { code?: string; message?: string };
      const unsupported =
        err?.code === "unsupported" ||
        /unsupported|unknown method|method not found|未实现|不支持/i.test(err?.message ?? "");
      if (!unsupported) {
        patchCard({
          id: reqId,
          question,
          status: "error",
          error: err?.message || "旁路提问失败",
        });
        return;
      }
    }

    const eventsRes = await call(targetDevice, "session.events", { agent: targetKey, limit: 200 }).catch(() => null);
    let prefetched = eventsRes?.events?.length ? formatMobileBtwTranscript(eventsRes.events, 40_000) : "";
    if (prefetched.length < 300) {
      const termRes = await call(targetDevice, "terminal.read", { agent: targetKey, lines: 180 }).catch(() => null);
      const tail = stripMobileAnsiTail(termRes?.text || termRes?.ansi || "", 180);
      if (tail) {
        const snap = `[Recent Terminal Screen Snapshot]\n${tail}`;
        prefetched = prefetched ? `${prefetched}\n\n${snap}`.slice(-40_000) : snap.slice(-40_000);
      }
    }

    if (!useAssistant.getState().loaded) {
      await loadAssistant().catch(() => {});
    }
    const asst = useAssistant.getState();
    if (!asst.ready) {
      patchCard({
        id: reqId,
        question,
        status: "error",
        error: "当前主机版本暂不支持 agent.btw 旁路，且小羊文字助理未就绪。请升级主机 hrp 或先设置小羊文字模型。",
      });
      return;
    }

    const beforeIds = new Set(asst.items.map((x) => x.id));
    const askPrompt = [
      `请在完全不向目标 Agent 发送任何输入、不打断其运行的前提下，只读依据以下已采集的上下文直接回答我的旁路提问（无需再次调用读取工具）：`,
      `Agent：${targetTitle}（key: ${targetKey}，harness: ${targetHarness}，status: ${targetStatus}）`,
      prefetched
        ? `<transcript>\n${prefetched}\n</transcript>`
        : `（未能拉取到会话历史，请基于 Agent 当前状态或只读查询简短回答）`,
      `我的旁路问题：\n${question}`,
    ].join("\n\n");

    let settled = false;
    let unsub: (() => void) | null = null;
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
    let settleTimer: ReturnType<typeof setTimeout> | null = null;
    let lastStreamed = "";
    let sawBusy = false;
    const initialErr = asst.error;

    const cleanup = () => {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (settleTimer) clearTimeout(settleTimer);
      timeoutTimer = null;
      settleTimer = null;
      unsub?.();
      unsub = null;
      if (btwCancelRef.current[targetKey] === abortWait) {
        delete btwCancelRef.current[targetKey];
      }
    };
    const abortWait = () => {
      if (settled) return;
      settled = true;
      cleanup();
    };
    btwCancelRef.current[targetKey] = abortWait;

    const findReply = (items: ReturnType<typeof useAssistant.getState>["items"]) =>
      [...items]
        .reverse()
        .find(
          (item) =>
            item.role === "assistant" &&
            !beforeIds.has(item.id) &&
            item.ts >= startedAt - 2000 &&
            (item.text.trim().length > 0 || Boolean(item.error)),
        );

    const check = () => {
      if (settled || !isCurrent()) {
        abortWait();
        return;
      }
      const s = useAssistant.getState();
      if (s.busy) sawBusy = true;
      const reply = findReply(s.items);
      if (reply) {
        if (reply.error) {
          settled = true;
          cleanup();
          patchCard({
            id: reqId,
            question,
            status: "error",
            error: reply.text.trim() || "小羊助理回答失败",
          });
          return;
        }
        if (reply.text !== lastStreamed) {
          lastStreamed = reply.text;
          patchCard({
            id: reqId,
            question,
            status: "streaming",
            answer: reply.text,
            model: s.model ?? "小羊助理",
          });
          if (!s.busy && settleTimer) {
            clearTimeout(settleTimer);
            settleTimer = null;
          }
        }
        if (s.busy) {
          if (settleTimer) {
            clearTimeout(settleTimer);
            settleTimer = null;
          }
          return;
        }
        if (!settleTimer) {
          settleTimer = setTimeout(() => {
            settleTimer = null;
            if (settled || !isCurrent()) return;
            const latest = useAssistant.getState();
            if (latest.busy) {
              sawBusy = true;
              return;
            }
            const finalReply = findReply(latest.items);
            if (finalReply) {
              settled = true;
              cleanup();
              if (finalReply.error) {
                patchCard({
                  id: reqId,
                  question,
                  status: "error",
                  error: finalReply.text.trim() || "小羊助理回答失败",
                });
              } else {
                patchCard({
                  id: reqId,
                  question,
                  status: "done",
                  answer: finalReply.text.trim(),
                  model: latest.model ?? "小羊助理",
                  durationMs: Math.max(1, Date.now() - startedAt),
                });
              }
            }
          }, 150);
        }
        return;
      }
      if (!s.busy && s.error && (sawBusy || s.error !== initialErr)) {
        settled = true;
        cleanup();
        patchCard({
          id: reqId,
          question,
          status: "error",
          error: s.error,
        });
      }
    };

    unsub = useAssistant.subscribe(check);
    timeoutTimer = setTimeout(() => {
      if (settled) return;
      void loadAssistant().finally(() => {
        if (settled || !isCurrent()) return;
        const latest = useAssistant.getState();
        const finalReply = findReply(latest.items);
        settled = true;
        cleanup();
        if (finalReply && !finalReply.error && !latest.busy) {
          patchCard({
            id: reqId,
            question,
            status: "done",
            answer: finalReply.text.trim(),
            model: latest.model ?? "小羊助理",
            durationMs: Math.max(1, Date.now() - startedAt),
          });
        } else {
          patchCard({
            id: reqId,
            question,
            status: "error",
            error: "等待小羊旁路回复超时，请稍后再试",
          });
        }
      });
    }, 90_000);

    try {
      await sendToAssistant(askPrompt);
      check();
    } catch (err: unknown) {
      abortWait();
      patchCard({
        id: reqId,
        question,
        status: "error",
        error: (err as Error)?.message || "发送旁路请求失败",
      });
    }
  }, [agent.key, agent.deviceId, agent.title, agent.name, agent.harness, agent.status]);

  function tryHandleQuickResumeOrRewind(t: string): boolean {
    const quickResume = parseQuickResumeCommand(t);
    if (quickResume) {
      setText("");
      setResumeQuery(quickResume.query);
      setResumeScopeCwd(Boolean(agent.cwd));
      setResumeOpen(true);
      return true;
    }
    const quickRewind = parseQuickRewindCommand(t);
    if (!quickRewind) return false;
    const cachedEvs =
      getMobileSessionEvents(agent.key) ??
      qc
        .getQueriesData<{ events?: ConvEvent[] }>({ queryKey: ["session.events", agent.key, null] })
        .map(([, d]) => d?.events)
        .find((ev) => Array.isArray(ev) && ev.length > 0);
    if (isMobileAgentEffectivelyWorking(agent, cachedEvs, Date.now())) {
      setToast("Agent 正在运行当前轮，请等待完成或先停止后再回退");
      return true;
    }
    const turns = extractRewindTurns(cachedEvs ?? liveSessionEvents ?? []);
    const matched = resolveRewindTurnTarget(turns, quickRewind.args);
    setText("");
    setRewindSelectedId(matched.turn?.eventId ?? null);
    setRewindQuery(matched.filterQuery);
    setRewindIncludePrior(false);
    setRewindOpen(true);
    return true;
  }

  function send() {
    let t = text.trim();
    const pics = mode === "chat" ? pictures : [];
    if (!t && !pics.length) return;
    if (mode === "chat" && !agent.isShell) {
      t = normalizeLeadingBackslashCommand(t, allSlashCommands);
    }

    // Client-side `/resume [query]` & bare `/rewind` interception (feature parity with Desktop).
    if (mode === "chat" && !agent.isShell && pics.length === 0 && tryHandleQuickResumeOrRewind(t)) {
      return;
    }

    const slashAction =
      mode === "chat" && !agent.isShell
        ? classifySlashAction(t, agent.harness, {
            hasAttachments: pics.length > 0,
            hasThinkingLevels: effectiveThinkingLevels.length > 0,
            normalizeBackslash: true,
            knownCommands: allSlashCommands,
          })
        : null;
    if (slashAction) {
      t = slashAction.raw;
    }

    // Always intercept /btw, /usage, /model, /effort regardless of staged attachments (preserving photos).
    if (slashAction?.baseActionKind === "side_channel" || (slashAction && slashAction.command === "/btw")) {
      const question = slashAction.args.trim();
      if (!question) {
        setText("/btw ");
        setToast("请在 /btw 后输入旁路问题");
        return;
      }
      setText("");
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => undefined);
      void runMobileBtw(question);
      return;
    }
    if (
      slashAction &&
      (slashAction.actionKind === "local_ui" ||
        (slashAction.suppressedByAttachments && slashAction.baseActionKind === "local_ui"))
    ) {
      setText("");
      if (/^\/usage(?:-limits)?$/i.test(slashAction.command)) {
        openUsageCard();
        return;
      }
      if (/^\/(?:model|models)$/i.test(slashAction.command)) {
        openModelPicker("model", isOmp ? "roles" : "session");
        return;
      }
      if (isOmp && /^\/switch$/i.test(slashAction.command)) {
        openModelPicker("model", "session");
        return;
      }
      if (/^\/(?:effort|thinking|reasoning|reasoning-effort)$/i.test(slashAction.command) && effectiveThinkingLevels.length > 0) {
        openModelPicker("thinking");
        return;
      }
    }
    if (
      slashAction &&
      (slashAction.actionKind === "model_switch" ||
        (slashAction.suppressedByAttachments && slashAction.baseActionKind === "model_switch"))
    ) {
      const sw = parseModelSwitchText(t);
      if (sw && (sw.model || sw.thinking)) {
        const argTokens = t.trim().split(/\s+/).slice(1);
        const embeddedEffortOnly =
          Boolean(sw.model && sw.thinking) &&
          argTokens.length === 1 &&
          stripModelEffortSuffix(sw.model!) !== sw.model;
        setText("");
        applyModelOrThinking({
          modelId: sw.model,
          thinkingLevel: embeddedEffortOnly ? undefined : sw.thinking,
        });
        return;
      }
    }

    const now = Date.now();
    const sig = `${agent.key}\0${t}\0${pics.map((x) => x.id).join(",")}`;
    if (lastSendRef.current && lastSendRef.current.sig === sig && now - lastSendRef.current.at < 500) return;
    lastSendRef.current = { sig, at: now };

    const cachedEvents =
      getMobileSessionEvents(agent.key) ??
      qc
        .getQueriesData<{ events?: ConvEvent[] }>({ queryKey: ["session.events", agent.key, null] })
        .map(([, d]) => d?.events)
        .find((ev) => Array.isArray(ev) && ev.length > 0);
    const isWorkingNow = isMobileAgentEffectivelyWorking(agent, cachedEvents, now);

    // Clean session_reset (/clear, /new, /reset, /fresh): NEVER emit an optimistic user bubble or ReplyDots.
    if (mode === "chat" && slashAction?.actionKind === "session_reset") {
      setText("");
      dismissBtwCard(agent.key);
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => undefined);
      if (isWorkingNow) {
        enqueueMobilePrompt(agent, t, []);
        setToast(`运行中，${slashAction.command} 将在本轮结束后执行`);
        return;
      }
      triggerMobileSessionReset(agent.key, {
        command: slashAction.command,
        boundaryTs: now,
        notice: "已开启新对话",
      });
      qc.removeQueries({ queryKey: ["session.events", agent.key] });
      void call(agent.deviceId, "terminal.send", { agent: agent.key, text: t, enter: true })
        .then((res) => {
          const capOut = res.commandCapture?.output ?? "";
          if (res.commandCapture && (capOut.trim() || res.commandCapture.panelState === "interactive_open")) {
            useCapturedCommands.getState().add({
              id: `cap-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
              agentKey: agent.key,
              command: res.commandCapture.command || t,
              output: capOut,
              isError: Boolean(res.commandCapture.isError),
              panelState: res.commandCapture.panelState ?? "none",
              ts: Date.now(),
            });
          }
          if (res.commandEffect?.notice) {
            setToast(res.commandEffect.notice);
          }
          refreshSoon();
        })
        .catch((e: unknown) => {
          setToast((e as Error)?.message || `执行 ${slashAction.command} 失败`);
        });
      return;
    }

    // Mode toggles & lifecycle exits: send directly without stuck optimistic bubble / ReplyDots.
    if (
      mode === "chat" &&
      slashAction &&
      (slashAction.actionKind === "mode_toggle" || slashAction.actionKind === "lifecycle_exit")
    ) {
      setText("");
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => undefined);
      if (isWorkingNow) {
        enqueueMobilePrompt(agent, t, []);
        setToast(`运行中，${slashAction.command} 将在本轮结束后执行`);
        return;
      }
      void call(agent.deviceId, "terminal.send", { agent: agent.key, text: t, enter: true })
        .then((res) => {
          if (res.commandEffect?.kind === "session_cleared" || res.commandEffect?.kind === "session_rotated") {
            triggerMobileSessionReset(agent.key, {
              command: res.commandEffect.command || slashAction.command,
              boundaryTs: res.commandEffect.boundaryTs || Date.now(),
              notice: res.commandEffect.notice || "已开启新对话",
              nextSessionKey: res.commandEffect.nextSessionKey,
            });
            qc.removeQueries({ queryKey: ["session.events", agent.key] });
          } else if (res.commandEffect?.notice) {
            setToast(res.commandEffect.notice);
          }
          const capOut = res.commandCapture?.output ?? "";
          if (res.commandCapture && (capOut.trim() || res.commandCapture.panelState === "interactive_open")) {
            useCapturedCommands.getState().add({
              id: `cap-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
              agentKey: agent.key,
              command: res.commandCapture.command || t,
              output: capOut,
              isError: Boolean(res.commandCapture.isError),
              panelState: res.commandCapture.panelState ?? "none",
              ts: Date.now(),
            });
          }
          refreshSoon();
        })
        .catch((e: unknown) => {
          setToast((e as Error)?.message || `执行 ${slashAction.command} 失败`);
        });
      return;
    }

    // CLI-P2-04: in terminal mode, only clear text so staged chat photo drafts survive.
    if (mode === "chat") {
      clearMobileDraft(agent.key);
      setTextState("");
      if (pics.length) {
        setPictures((cur) => cur.filter((x) => !pics.includes(x)));
      }
    } else {
      setMobileDraftText(agent.key, "");
      setTextState("");
    }
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => undefined);
    if (mode === "chat" && shouldQueueChatPrompt(isWorkingNow, useMobileQueue.getState().pendingSwitchByAgent[agent.key])) {
      enqueueMobilePrompt(agent, t, pics);
      return;
    }
    // The message shows in the conversation at once, with its own state; the box is free for the next one.
    void sendOut(agent, t, pics).then((r) => {
      if (r.ok) refreshSoon();
      // Beside the terminal there is no bubble to show the failure on.
      else if (mode === "terminal") setToast(r.message);
    });
  }

  async function attach() {
    if (!canPickImages()) return setToast("这个版本的 App 还不能选图片，更新 App 后再试");
    const room = PUT_LIMITS.files - pictures.length;
    if (room <= 0) return setToast(`一次最多发 ${PUT_LIMITS.files} 张图片`);
    setPicking(true);
    try {
      const picked = await pickImages(room);
      if (!picked.length) return;
      let note: string | undefined;
      setPictures((cur) => {
        const r = addPictures(cur, picked);
        note = r.note;
        return r.list;
      });
      if (note) setToast(note);
    } catch (e) {
      setToast(`图片没读出来：${(e as Error).message}`);
    } finally {
      setPicking(false);
    }
  }

  async function pressKeys(keys: string[], haptic: "select" | "heavy" = "select") {
    if (!keys.length) return;
    if (haptic === "heavy") Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning).catch(() => undefined);
    else Haptics.selectionAsync().catch(() => undefined);
    setSending(true);
    try {
      for (let i = 0; i < keys.length; i += 1) {
        await call(agent.deviceId, "terminal.keys", { agent: agent.key, keys: [keys[i]!] });
        if (i + 1 < keys.length) {
          await new Promise((r) => setTimeout(r, 55));
        }
      }
      refreshSoon();
    } catch (e) {
      setToast((e as Error).message);
    } finally {
      setSending(false);
    }
  }

  async function press(key: string, haptic: "select" | "heavy" = "select") {
    return pressKeys([key], haptic);
  }

  async function submitWriteInChoice(choice: Choice, customAnswer: string, all: Choice[]): Promise<boolean> {
    const clean = customAnswer.trim();
    if (!clean) return false;
    Haptics.selectionAsync().catch(() => undefined);
    setSending(true);
    try {
      const navKeys = buildChoiceSelectKeys({
        entries: all,
        targetKey: choice.key,
        harness: agent.harness,
        isShell: agent.isShell,
        multiSelect: false,
        confirm: true,
      });
      for (let i = 0; i < navKeys.length; i += 1) {
        await call(agent.deviceId, "terminal.keys", { agent: agent.key, keys: [navKeys[i]!] });
        if (i + 1 < navKeys.length) {
          await new Promise((r) => setTimeout(r, 55));
        }
      }
      await new Promise((r) => setTimeout(r, 120));
      try {
        await call(agent.deviceId, "terminal.input", { agent: agent.key, data: clean });
        await new Promise((r) => setTimeout(r, 70));
        await call(agent.deviceId, "terminal.keys", { agent: agent.key, keys: ["enter"] });
      } catch (e) {
        const err = e as RelayError;
        if (err?.code === "unsupported") {
          await call(agent.deviceId, "terminal.send", { agent: agent.key, text: clean, enter: true });
        } else {
          throw e;
        }
      }
      refreshSoon();
      return true;
    } catch (e) {
      setToast((e as Error).message);
      return false;
    } finally {
      setSending(false);
    }
  }

  const subscribeSessionEvents = useCallback(
    (cb: () => void) => subscribeMobileSessionEvents(agent.key, cb),
    [agent.key],
  );
  const liveSessionEvents = useSyncExternalStore(
    subscribeSessionEvents,
    () => getMobileSessionEvents(agent.key) ?? EMPTY_MOBILE_EVENTS,
  );
  const openQuestionCall = useMemo(
    () => (online && agent.status === "working" && !agent.interaction ? findOpenMobileQuestionToolCall(liveSessionEvents) : null),
    [agent.interaction, agent.status, liveSessionEvents, online],
  );
  const showWaitingCard =
    online &&
    (Boolean(agent.errored) ||
      agent.status === "blocked" ||
      agent.interaction?.kind === "question" ||
      agent.interaction?.kind === "permission" ||
      agent.interaction?.kind === "auth" ||
      (agent.status === "working" && Boolean(openQuestionCall)));

  /** After an error (a dropped connection, a model that failed): ask it to carry on. */
  async function retry() {
    Haptics.selectionAsync().catch(() => undefined);
    setSending(true);
    const r = await sendOut(agent, "继续");
    setSending(false);
    if (r.ok) refreshSoon();
    else if (mode === "terminal") setToast(r.message);
  }

  const keyStyle = { borderRadius: radius.pill, minHeight: 40, minWidth: 48, paddingHorizontal: 14, alignItems: "center" as const, justifyContent: "center" as const };
  const padOpen = mode === "terminal" && pad && online && !boxOnly;
  const closePad = useCallback(() => setPad(false), []);
  /** Keyboard button: closes whichever keyboard is up, else opens the one used last. */
  function toggleKeyboard() {
    if (boxOnly) return setExtra((v) => !v);
    if (padOpen || direct.on) {
      setPad(false);
      direct.stop();
    } else if (termInput === "system") direct.start();
    else setPad(true);
  }
  function switchToSystem() {
    setPad(false);
    setSettings({ termInput: "system" });
    direct.start();
  }
  function switchToPad() {
    direct.stop();
    setSettings({ termInput: "pad" });
    setPad(true);
  }

  const loadResumeList = useCallback(async (q: string, scopeCwd: boolean) => {
    setResumeLoading(true);
    try {
      const res = await call(agent.deviceId, "restore.list", {
        includeUnifloRecent: true,
        includeLive: true,
        maxAgeHours: 90 * 24,
        ...(q.trim() ? { query: q.trim() } : {}),
        ...(scopeCwd && agent.cwd ? { cwd: agent.cwd } : {}),
        limit: 40,
      });
      const list = Array.isArray(res?.items) ? res.items : [];
      setResumeItems(list.filter((it) => it.liveAgentKey !== agent.key));
    } catch {
      setResumeItems([]);
    } finally {
      setResumeLoading(false);
    }
  }, [agent.cwd, agent.deviceId, agent.key]);

  useEffect(() => {
    if (!resumeOpen) return;
    const timer = setTimeout(() => {
      void loadResumeList(resumeQuery, resumeScopeCwd);
    }, resumeQuery.trim() ? 180 : 0);
    return () => clearTimeout(timer);
  }, [loadResumeList, resumeOpen, resumeQuery, resumeScopeCwd]);

  const agyVersion = cmdQ.data?.agyVersion;
  const mobileRewindCap = useMemo(() => getRewindCapabilityInfo(agent.harness, agyVersion), [agent.harness, agyVersion]);
  const mobileRewindChronTurns = useMemo(
    () => (rewindOpen ? extractRewindTurns(liveSessionEvents ?? []) : []),
    [liveSessionEvents, rewindOpen],
  );
  const {
    visible: mobileRewindTurns, selected: selectedRewindTurn, priorCount: mobileRewindPriorCount,
    stepsBack: mobileRewindStepsBack, noMatch: rewindNoMatch,
  } = useMemo(() => rewindSelection(mobileRewindChronTurns, rewindQuery, rewindSelectedId),
    [mobileRewindChronTurns, rewindQuery, rewindSelectedId]);
  const canReset = isKnownAgentHarness(agent.harness) && !rewindNoMatch;

  const handleMobileResumePick = useCallback(async (item: RestorableSession) => {
    if (item.source === "live" && item.liveAgentKey) {
      setResumeOpen(false);
      router.push({ pathname: "/agent/[key]", params: { key: encodeURIComponent(item.liveAgentKey) } });
      return;
    }
    setResumeBusyId(item.id);
    try {
      const res = await call(agent.deviceId, "restore.resume", {
        id: item.id,
        ...(item.address ? { address: item.address } : {}),
        ...(item.sessionKey ? { sessionKey: item.sessionKey } : {}),
        ...(agent.where ? { space: agent.where.split(" / ")[0]?.trim() || undefined } : {}),
        ...(agent.source === "hc" && agent.status !== "working"
          ? { targetAddress: agent.localId, replaceTarget: true }
          : {}),
      });
      if (res.resumed[0]?.agent) {
        setResumeOpen(false);
        router.push({
          pathname: "/agent/[key]",
          params: { key: encodeURIComponent(res.resumed[0].agent), fresh: String(Date.now()) },
        });
      } else if (res.existingAgent) {
        setResumeOpen(false);
        router.push({ pathname: "/agent/[key]", params: { key: encodeURIComponent(res.existingAgent) } });
      } else {
        setToast(res.errors[0] || "恢复会话失败");
      }
    } catch (err) {
      setToast((err as Error)?.message || "恢复会话失败");
    } finally {
      setResumeBusyId(null);
    }
  }, [agent.deviceId]);

  const handleMobileRewindConfirm = useCallback(async (rewindMode: RewindMode) => {
    if (rewindBusy || (rewindMode === "context_reset_replay" && !canReset) || (rewindMode === "native_undo" && rewindNoMatch)) return;
    setRewindBusy(true);
    const replayText =
      rewindMode === "context_reset_replay" && selectedRewindTurn
        ? buildRewindReplayPrompt(mobileRewindChronTurns, selectedRewindTurn.eventId, rewindIncludePrior && mobileRewindPriorCount > 0)
        : selectedRewindTurn?.text;
    try {
      const res = await call(agent.deviceId, "session.rewind", {
        agent: agent.key,
        mode: rewindMode,
        ...(rewindMode === "native_tui" && agyVersion ? { agyVersion } : {}),
        ...(selectedRewindTurn ? { messageText: replayText ?? selectedRewindTurn.text, targetEventId: selectedRewindTurn.eventId } : {}),
        ...(rewindMode === "native_undo" && mobileRewindCap.supportsUndoSteps ? { undoSteps: mobileRewindStepsBack } : {}),
      });
      setRewindOpen(false);
      if (rewindMode === "context_reset_replay") {
        triggerMobileSessionReset(agent.key, {
          command: res.command || mobileRewindCap.resetCommand,
          boundaryTs: res.boundaryTs || Date.now(),
          notice: "已回退上下文",
        });
        qc.removeQueries({ queryKey: ["session.events", agent.key] });
      } else if (rewindMode !== "native_undo" || res.panelState === "interactive_open") {
        onOpenTerminal?.();
      }
      const restored = rewindMode === "context_reset_replay" ? res.restoredText ?? replayText : undefined;
      if (restored) {
        setText((prev) => restoreComposerDraftWithRewind(prev, restored));
      }
      setToast(
        rewindMode === "context_reset_replay"
          ? restored
            ? `已重置上下文（${res.command || mobileRewindCap.resetCommand}），原消息已带回输入框`
            : `已重置上下文（${res.command || mobileRewindCap.resetCommand}）`
          : res.panelState === "interactive_open" ? "已打开终端选择器，请在终端确认" : `已发送 ${res.command || rewindMode}，请查看终端`,
      );
      refreshSoon();
    } catch (err) {
      setToast((err as Error)?.message || "回退会话失败");
    } finally {
      setRewindBusy(false);
    }
  }, [agent.deviceId, agent.key, agyVersion, canReset, rewindNoMatch, mobileRewindCap.resetCommand, mobileRewindCap.supportsUndoSteps, mobileRewindChronTurns, mobileRewindPriorCount, mobileRewindStepsBack, onOpenTerminal, qc, refreshSoon, rewindBusy, rewindIncludePrior, selectedRewindTurn, setText]);

  const stopOnly = online && agent.status === "working" && !text.trim() && !pictures.length;
  const stopBesideSend = online && agent.status === "working" && Boolean(text.trim() || pictures.length);
  const metrics = computeComposerBarMetrics(width, textScale, stopBesideSend);
  const effectiveEffortText = effectiveCurrentThinking ? formatEffortLabel(effectiveCurrentThinking, true) : "思考";
  const hasModelControl = !agent.isShell && (agent.source === "hc" || agent.source === "herdr");
  const hasThinkingControl = hasModelControl && effectiveThinkingLevels.length > 0;
  const rowFit = computeAgentComposerRowFit({
    windowWidth: width,
    textScale,
    hasModelPill: hasModelControl,
    hasThinkingPill: hasThinkingControl,
    hasUsagePill: !agent.isShell,
    stopBesideSend,
    stopOnly,
    thinkingLabelLength: effectiveEffortText.length,
  });
  const screenH =
    Platform.OS === "android"
      ? Math.max(height, Dimensions.get("screen").height || height)
      : height;
  // On Android <=14 adjustResize, `height` already excludes the IME; avoid subtracting `keyboardHeight` twice.
  const androidAlreadyResized = resolveAndroidAlreadyResized(Platform.OS, height, screenH, keyboardHeight);
  const popupMaxHeight = computePopupMaxHeight(height, androidAlreadyResized ? 0 : keyboardHeight);
  const padLeft = horizontalPad(metrics.outerMargin, insets.left);
  const padRight = horizontalPad(metrics.outerMargin, insets.right);

  const telemetry = useMemo(
    () => computeTurnTelemetry(liveSessionEvents, usageData, agent),
    [liveSessionEvents, usageData, agent],
  );
  const { usedPct, contextLimit, contextTokens, cacheHitPct, tps, ttftMs } = telemetry;
  const contextLabel = usedPct !== null ? `${Math.round(usedPct)}%` : contextTokens ? contextTokenLabel(contextTokens) : "CTX";
  const speed = tps === null ? "— tok/s" : formatOutputRate(tps);
  const usageModel = usageData?.model || effectiveCurrentModel;
  const usageCardNode = usageOpen ? (
    <Modal
      visible
      transparent
      animationType="fade"
      onRequestClose={dismissUsageSheet}
      statusBarTranslucent
      navigationBarTranslucent
    >
      <PocketKeyboardAvoidingView insideModal style={{ flex: 1, justifyContent: "flex-end" }}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="点击空白处关闭用量卡片"
          onPress={dismissUsageSheet}
          style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0, backgroundColor: p.scrim }}
        />
        <Animated.View
          collapsable={false}
          accessibilityViewIsModal
          accessibilityLabel="用量与上下文"
          style={{
            maxHeight: "86%",
            borderTopLeftRadius: radius.xl,
            borderTopRightRadius: radius.xl,
            backgroundColor: p.page,
            borderTopWidth: 1,
            borderColor: p.divider,
            overflow: "hidden",
            transform: [{ translateY: usageSheetTranslateY }],
          }}
        >
          <View collapsable={false} style={{ backgroundColor: "transparent" }} {...usageSheetPan.panHandlers}>
            <View
              collapsable={false}
              accessibilityRole="adjustable"
              accessibilityLabel="向下滑动关闭用量卡片"
              style={{ alignItems: "center", justifyContent: "center", minHeight: 28, paddingTop: space.sm + 4, paddingBottom: space.xs + 2 }}
            >
              <View style={{ width: 42, height: 5, borderRadius: 3, backgroundColor: p.sheetHandle }} />
            </View>
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 8,
                paddingLeft: padLeft,
                paddingRight: Math.max(space.xs, insets.right),
                paddingBottom: space.xs,
              }}
            >
              <View
                style={{
                  width: 30,
                  height: 30,
                  borderRadius: 15,
                  alignItems: "center",
                  justifyContent: "center",
                  backgroundColor: p.surface2,
                  borderWidth: 1,
                  borderColor: p.divider,
                }}
              >
                <MaterialCommunityIcons name="gauge" size={16} color={p.ink} />
              </View>
              <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 15, color: p.ink, flex: 1, minWidth: 0 }}>
                上下文窗口 · {usageData?.harness || agent.harness}
              </Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="刷新用量"
                disabled={usageLoading}
                accessibilityState={{ busy: usageLoading, disabled: usageLoading }}
                onPress={openUsageCard}
                style={usageActionStyle}
              >
                {usageLoading ? <PocketSpinner size={16} /> : <MaterialCommunityIcons name="refresh" size={19} color={p.muted} />}
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="关闭用量卡片"
                onPress={dismissUsageSheet}
                style={usageActionStyle}
              >
                <MaterialCommunityIcons name="close" size={19} color={p.muted} />
              </Pressable>
            </View>
          </View>
          <ScrollView
            nestedScrollEnabled
            keyboardShouldPersistTaps="always"
            scrollEventThrottle={16}
            onScroll={(e) => {
              usageSheetScrollYRef.current = Math.max(0, e.nativeEvent.contentOffset.y);
            }}
            contentContainerStyle={{
              paddingLeft: padLeft,
              paddingRight: padRight,
              paddingTop: space.xs,
              paddingBottom: Math.max(space.xl, insets.bottom + space.md),
              gap: space.md,
            }}
          >
            {usageError ? <Text style={{ fontSize: 12.5, color: p.error }}>{usageError}</Text> : null}
            {usageLoading && !usageData ? (
              <View style={{ paddingVertical: space.lg, alignItems: "center" }}>
                <PocketSpinner size={20} />
              </View>
            ) : usageData ? (() => {
              const summary = usageQuotaSummary(
                usageData.quotas, agent.harness, usageData.model ?? agent.model, DEFAULT_QUOTA_WARN_REMAINING_PCT,
              );
              const { groups: list } = summary;
              const { active: current, alerts: quotaAlerts, hint } = selectUsageProvider(summary, quotaTab);
              const primaryAlert = quotaAlerts[0] ?? null;
              return (
              <>
                {/* Section 1: Context Window Hero + Aligned 2-Column Metric Grid (Desktop Editorial Parity) */}
                <View
                  style={{
                    padding: space.md,
                    borderRadius: radius.card,
                    backgroundColor: p.surface,
                    borderWidth: 1,
                    borderColor: p.divider,
                    gap: space.md,
                  }}
                >
                  <View style={{ gap: 7 }}>
                    <View style={{ flexDirection: "row", alignItems: "baseline", justifyContent: "space-between", gap: space.sm }}>
                      <Text style={{ fontFamily: fonts.monoBold, fontSize: 15, color: p.ink }}>
                        {usedPct !== null ? `${fmtPctClean(usedPct)} 已用` : "上下文用量"}
                      </Text>
                      <Text style={{ fontFamily: fonts.mono, fontSize: 12, color: p.muted }}>
                        {contextLimit
                          ? `${contextTokenLabel(contextTokens)} / ${telemetry.contextLimitInferred ? "~" : ""}${contextTokenLabel(contextLimit)}`
                          : contextTokens
                            ? `${contextTokenLabel(contextTokens)} tok`
                            : "暂无读数"}
                      </Text>
                    </View>
                    {usedPct !== null ? (
                      <PocketProgress
                        progress={usedPct / QUOTA_PCT_MAX}
                        color={resolveContextProgressColor(usedPct, p)}
                        height={6}
                      />
                    ) : null}
                  </View>

                  {/* Aligned 2-column metric tiles: Speed (left) & Cache Hit (right) — never wraps awkwardly */}
                  <View style={{ flexDirection: "row", gap: space.sm }}>
                    <View
                      style={{
                        flex: 1,
                        minWidth: 0,
                        paddingHorizontal: space.md,
                        paddingVertical: space.sm + 2,
                        borderRadius: radius.md,
                        backgroundColor: p.surface2,
                        borderWidth: 1,
                        borderColor: p.divider,
                        gap: 4,
                      }}
                    >
                      <Text numberOfLines={1} style={{ fontSize: 11, fontFamily: fonts.bodySemi, color: p.muted }}>
                        {telemetry.speedSource === "events" ? "生成速率" : "轮均速率"}
                      </Text>
                      <Text numberOfLines={1} style={{ fontFamily: fonts.monoBold, fontSize: 13.5, color: p.ink }}>
                        {speed}
                      </Text>
                      {ttftMs !== null ? (
                        <Text numberOfLines={1} style={{ fontFamily: fonts.mono, fontSize: 10.5, color: p.muted }}>
                          首响 {fmtLatencyClean(ttftMs)}
                        </Text>
                      ) : null}
                    </View>
                    <View
                      style={{
                        flex: 1,
                        minWidth: 0,
                        paddingHorizontal: space.md,
                        paddingVertical: space.sm + 2,
                        borderRadius: radius.md,
                        backgroundColor: p.surface2,
                        borderWidth: 1,
                        borderColor: p.divider,
                        justifyContent: "space-between",
                        gap: 6,
                      }}
                    >
                      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 4 }}>
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 4, minWidth: 0 }}>
                          <MaterialCommunityIcons name="lightning-bolt" size={12} color={p.muted} />
                          <Text numberOfLines={1} style={{ fontSize: 11, fontFamily: fonts.bodySemi, color: p.muted }}>
                            缓存命中
                          </Text>
                        </View>
                        <Text numberOfLines={1} style={{ fontFamily: fonts.monoBold, fontSize: 13, color: p.ink }}>
                          {cacheHitPct !== null ? fmtPctClean(cacheHitPct) : "—"}
                        </Text>
                      </View>
                      <PocketProgress
                        progress={cacheHitPct !== null ? cacheHitPct / QUOTA_PCT_MAX : 0}
                        color={p.ink}
                        height={4}
                      />
                    </View>
                  </View>

                  {usageModel ? (
                    <View
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: space.sm,
                        paddingTop: space.xs,
                        borderTopWidth: 1,
                        borderTopColor: p.divider,
                      }}
                    >
                      <Text style={{ fontSize: 12, color: p.muted }}>当前模型</Text>
                      <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", justifyContent: "flex-end", gap: 6 }}>
                        <ModelBrandIcon model={usageModel} size={13} color={p.ink} />
                        <Text numberOfLines={1} ellipsizeMode="middle" style={{ fontFamily: fonts.monoBold, fontSize: 12, color: p.ink, flexShrink: 1 }}>
                          {usageModel.split("/").pop()}
                        </Text>
                      </View>
                    </View>
                  ) : null}
                </View>

                {/* Section 2: Multi-Provider Quotas (Monochrome Editorial Tabs & Bars) */}
                {current ? (
                  <View
                    style={{
                      padding: space.md,
                      borderRadius: radius.card,
                      backgroundColor: p.surface,
                      borderWidth: 1,
                      borderColor: p.divider,
                      gap: space.md,
                    }}
                  >
                    <View
                      style={{
                        flexDirection: "row",
                        flexWrap: "wrap",
                        gap: 4,
                        padding: 3,
                        borderRadius: radius.md,
                        backgroundColor: p.surface2,
                        borderWidth: 1,
                        borderColor: p.divider,
                      }}
                    >
                      {list.map((g) => {
                        const on = g === current;
                        return (
                          <Pressable
                            key={g.providerKey}
                            onPress={() => setQuotaTab(g.providerKey)}
                            accessibilityRole="tab"
                            accessibilityState={{ selected: on }}
                            style={{
                              flexGrow: 1,
                              minHeight: 34,
                              paddingHorizontal: 10,
                              borderRadius: radius.sm,
                              alignItems: "center",
                              justifyContent: "center",
                              backgroundColor: on ? p.surface : "transparent",
                              borderWidth: on ? 1 : 0,
                              borderColor: on ? p.divider : "transparent",
                            }}
                          >
                            <Text numberOfLines={1} style={{ fontSize: 12, fontFamily: on ? fonts.bodyBold : fonts.bodySemi, color: on ? p.ink : p.muted }}>
                              {g.title}
                            </Text>
                          </Pressable>
                        );
                      })}
                    </View>

                    {primaryAlert ? (() => {
                      const alertStyle = quotaAlertBannerStyle(primaryAlert.severity, p);
                      return (
                        <View
                          accessibilityRole="alert"
                          accessibilityLabel={`低额度预警：${primaryAlert.headline}`}
                          style={{
                            flexDirection: "row",
                            alignItems: "center",
                            gap: 6,
                            paddingHorizontal: 10,
                            paddingVertical: 8,
                            borderRadius: radius.sm,
                            backgroundColor: alertStyle.bg,
                            borderWidth: 1,
                            borderColor: alertStyle.border,
                          }}
                        >
                          <MaterialCommunityIcons
                            name="alert-outline"
                            size={15}
                            color={alertStyle.fg}
                            style={{ flexShrink: 0 }}
                          />
                          <Text
                            style={{
                              flex: 1,
                              minWidth: 0,
                              fontFamily: fonts.bodyBold,
                              fontSize: 11.5,
                              lineHeight: 16,
                              color: alertStyle.fg,
                            }}
                          >
                            {hint}
                          </Text>
                        </View>
                      );
                    })() : null}

                    <View style={{ gap: space.md }}>
                      {current.bars.map((b, bi) => {
                        const paceStyle = b.pace ? quotaPaceToneStyle(b.pace.status, p) : null;
                        const showPace = Boolean(b.pace && paceStyle && (showUsageDetails || b.pace.status === "fast" || b.pace.status === "exhausted"));
                        return (
                          <View key={bi} style={{ gap: 6 }}>
                            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm }}>
                              <Text numberOfLines={1} style={{ minWidth: 0, flexShrink: 1, fontSize: 12, fontFamily: fonts.bodySemi, color: p.muted }}>
                                {b.windowLabel}
                              </Text>
                              <Text style={{ fontFamily: fonts.monoBold, fontSize: 12.5, color: p.ink }}>
                                剩 {fmtPctClean(b.remainPct)}
                              </Text>
                            </View>
                            <PocketProgress
                              progress={b.remainPct / QUOTA_PCT_MAX}
                              color={resolveQuotaProgressColor(b.remainPct, p)}
                              height={5}
                            />
                            {(showPace || b.resetText) ? (
                              <View
                                style={{
                                  flexDirection: "row",
                                  alignItems: "center",
                                  justifyContent: "space-between",
                                  flexWrap: "wrap",
                                  gap: 6,
                                }}
                              >
                                <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6, flexShrink: 1, minWidth: 0 }}>
                                  {showPace && b.pace && paceStyle ? (
                                    <View
                                      style={{
                                        paddingHorizontal: 7,
                                        paddingVertical: 2,
                                        borderRadius: radius.pill,
                                        backgroundColor: paceStyle.bg,
                                      }}
                                    >
                                      <Text
                                        numberOfLines={1}
                                        style={{
                                          fontFamily: fonts.monoBold,
                                          fontSize: 10.5,
                                          color: paceStyle.fg,
                                        }}
                                      >
                                        {b.pace.label}
                                      </Text>
                                    </View>
                                  ) : null}
                                  {showPace && b.pace?.projectedExhaustText && b.pace.projectedExhaustText !== primaryAlert?.pace?.projectedExhaustText ? (
                                    <Text
                                      numberOfLines={1}
                                      style={{
                                        flexShrink: 1,
                                        minWidth: 0,
                                        fontFamily: fonts.mono,
                                        fontSize: 10.5,
                                        color: p.warn,
                                      }}
                                    >
                                      {b.pace.projectedExhaustText}
                                    </Text>
                                  ) : null}
                                </View>
                                {!!b.resetText ? (
                                  <Text style={{ fontFamily: fonts.mono, fontSize: 11, color: p.muted, marginLeft: "auto" }}>
                                    {quotaResetLabel(b.resetText)}
                                  </Text>
                                ) : null}
                              </View>
                            ) : null}
                          </View>
                        );
                      })}
                    </View>
                  </View>
                ) : null}

                {/* Section 3: Session Cost & Token Breakdown */}
                <View
                  style={{
                    padding: space.md,
                    borderRadius: radius.card,
                    backgroundColor: p.surface,
                    borderWidth: 1,
                    borderColor: p.divider,
                    gap: space.sm,
                  }}
                >
                  {usageData.session ? (() => {
                    const s = usageData.session;
                    const t = sessionTotals(s);
                    const cost = (value: number, unpriced: number, steps: number) =>
                      value === 0 && steps > 0 && unpriced >= steps ? "未计价" : money(value) ?? "$0.00";
                    return (
                      <>
                        <Pressable
                          accessibilityRole="button"
                          accessibilityState={{ expanded: showUsageDetails }}
                          onPress={() => setShowUsageDetails((open) => !open)}
                          style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, minHeight: 34 }}
                        >
                          <View style={{ flexDirection: "row", alignItems: "baseline", flexWrap: "wrap", gap: 8, flex: 1, minWidth: 0 }}>
                            {t.costScope === "both" ? (
                              <Text style={{ fontFamily: fonts.monoBold, fontSize: 12.5, color: p.ink }}>
                                今日 {cost(t.todayCost, s.todayUnpricedSteps ?? s.unpricedSteps, t.todaySteps)}
                              </Text>
                            ) : null}
                            <Text style={{ fontFamily: fonts.monoBold, fontSize: 12.5, color: p.ink }}>
                              {t.costScope === "same" ? "今日与会话" : "会话"} {cost(t.cost, t.unpriced, t.steps)}
                            </Text>
                            <Text style={{ fontFamily: fonts.mono, fontSize: 11.5, color: p.muted }}>
                              {compactNum(t.input + t.output)} tok
                            </Text>
                          </View>
                          <View
                            style={{
                              flexDirection: "row",
                              alignItems: "center",
                              gap: 2,
                              paddingHorizontal: 8,
                              paddingVertical: 4,
                              borderRadius: radius.pill,
                              backgroundColor: p.surface2,
                              borderWidth: 1,
                              borderColor: p.divider,
                            }}
                          >
                            <Text style={{ fontSize: 11, fontFamily: fonts.bodySemi, color: p.ink }}>
                              {showUsageDetails ? "收起" : "明细"}
                            </Text>
                            <MaterialCommunityIcons
                              name={showUsageDetails ? "chevron-up" : "chevron-down"}
                              size={13}
                              color={p.muted}
                            />
                          </View>
                        </Pressable>
                        {showUsageDetails ? (
                          <View style={{ gap: 4, paddingTop: space.xs, borderTopWidth: 1, borderTopColor: p.divider }}>
                            <Text style={{ fontFamily: fonts.mono, fontSize: 11.5, color: p.muted }}>
                              {`${s.turns} 轮 · ${t.steps} 步${t.costScope === "both" ? ` · 今日 ${t.todaySteps} 步` : ""}${s.subagentCount ? ` · 含 ${s.subagentCount} 个子 Agent` : ""}`}
                            </Text>
                            <Text style={{ fontFamily: fonts.mono, fontSize: 11.5, color: p.muted }}>
                              {`入 ${compactNum(t.input)} · 出 ${compactNum(t.output)}${t.cache ? ` · 缓存 ${compactNum(t.cache)}` : ""}`}
                            </Text>
                          </View>
                        ) : null}
                      </>
                    );
                  })() : (
                    <Text style={{ fontSize: 12, color: p.faint }}>暂无会话统计</Text>
                  )}
                  {(showUsageDetails || !usageData.session) && usageData.models.slice(0, 4).map((m) => (
                    <View key={m.model} style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingTop: 2 }}>
                      <ModelBrandIcon model={m.model} size={13} color={p.muted} />
                      <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, fontFamily: fonts.mono, fontSize: 11.5, color: p.ink }}>
                        {m.model}
                      </Text>
                      <Text style={{ fontFamily: fonts.mono, fontSize: 11, color: p.muted }}>{m.steps} 步</Text>
                      <Text style={{ fontFamily: fonts.monoBold, fontSize: 11.5, color: p.ink }}>
                        {m.steps > 0 && m.unpricedSteps >= m.steps && m.costUsd === 0 ? "未计价" : money(m.costUsd) ?? "$0.00"}
                      </Text>
                    </View>
                  ))}
                </View>
              </>
              );
            })() : null}
          </ScrollView>
        </Animated.View>
      </PocketKeyboardAvoidingView>
    </Modal>
  ) : null;

  return (
    <View style={{ flexShrink: 0, paddingBottom: (keyboardOpen ? 0 : bottomInset) + space.xs, paddingTop: space.xs }}>
      {mode === "terminal" && !boxOnly ? direct.input : null}
      {mode === "terminal" && direct.on ? (
        <View accessibilityLiveRegion="polite" style={{ marginLeft: padLeft, marginRight: padRight, marginBottom: space.xs, paddingLeft: space.md, paddingRight: 4, minHeight: 32, borderRadius: radius.pill, backgroundColor: p.accentContainer, flexDirection: "row", alignItems: "center", gap: 6 }}>
          <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: p.primary }} />
          <Text style={{ color: p.accentText, fontSize: 12.5, flex: 1, minWidth: 0 }} numberOfLines={1}>
            直接输入中，打的字会马上出现在终端里
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="换回小键盘，占的地方更少"
            onPress={switchToPad}
            style={({ pressed }) => ({ flexShrink: 0, height: 26, paddingHorizontal: 10, borderRadius: radius.pill, justifyContent: "center", backgroundColor: pressed ? p.surface3 : p.surface })}
          >
            <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12, color: p.accentText }}>小键盘</Text>
          </Pressable>
        </View>
      ) : null}
      {mode === "chat" && Boolean(agent.subscreen) ? (
        <View
          accessibilityLiveRegion="polite"
          style={{
            marginLeft: padLeft,
            marginRight: padRight,
            marginBottom: space.xs,
            paddingHorizontal: space.md,
            paddingVertical: space.xs,
            borderRadius: radius.card,
            backgroundColor: p.accentContainer,
            borderWidth: 1,
            borderColor: p.primary,
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
          }}
        >
          <MaterialCommunityIcons name="console" size={14} color={p.accentText} />
          <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, fontSize: 12, color: p.accentText }}>
            终端正停留在子面板，发送时将自动按 Esc 返回
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="退出终端面板"
            disabled={!online}
            onPress={() => press("esc")}
            style={({ pressed }) => ({
              flexShrink: 0,
              paddingHorizontal: 10,
              paddingVertical: 4,
              borderRadius: radius.pill,
              backgroundColor: pressed ? p.surface3 : p.surface,
            })}
          >
            <Text style={{ fontFamily: fonts.bodySemi, fontSize: 11.5, color: p.accentText }}>退出面板</Text>
          </Pressable>
        </View>
      ) : null}
      {showWaitingCard ? (
        <WaitingCard
          agent={agent}
          events={liveSessionEvents}
          busy={sending}
          onKey={(k) => press(k)}
          onPickChoice={(choice, all, multiSelect) => {
            const keys = buildChoiceSelectKeys({
              entries: all,
              targetKey: choice.key,
              harness: agent.harness,
              isShell: agent.isShell,
              multiSelect: Boolean(multiSelect || all.some((c) => c.checked !== undefined)),
              confirm: true,
            });
            void pressKeys(keys);
          }}
          onSubmitWriteIn={submitWriteInChoice}
          onRetry={retry}
          compact={mode === "terminal"}
          onOpenTerminal={onOpenTerminal}
          onOpenQuotas={openUsageCard}
          marginLeft={padLeft}
          marginRight={padRight}
        />
      ) : null}
      {showKeys ? (
      <View style={{ flexDirection: "row", alignItems: "center" }}>
      <ScrollView horizontal style={{ flex: 1 }} showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: space.sm, paddingLeft: padLeft, paddingRight: space.xs, paddingVertical: space.xs }} keyboardShouldPersistTaps="always">
        {mode === "terminal" ? (
          <IconTile icon={(boxOnly ? extra : direct.on || padOpen) ? "keyboardDown" : "keyboard"} size={40} disabled={!online} active={boxOnly ? extra : direct.on || padOpen} onPress={toggleKeyboard} a11y={boxOnly ? (extra ? "收起输入框" : "打字输入到终端") : direct.on || padOpen ? "收起键盘" : "直接在终端里打字"} />
        ) : null}
        <IconTile icon="tune" size={40} tone="plain" onPress={() => setTuning(true)} a11y="调整按键" />
        {shouldShowTerminalModelButton(mode, agent.isShell) ? <MobileTerminalModelButton active={modelOpen === "model"} online={online} model={effectiveCurrentModel} provider={agent.harness} keyStyle={keyStyle} onPress={() => (modelOpen === "model" ? setModelOpen(false) : openModelPicker("model"))} /> : null}
        {keys.map((k) => (
          <Pressable
            key={k.key}
            disabled={!online}
            onPress={() => press(k.key)}
            accessibilityRole="button"
            accessibilityLabel={k.a11y}
            style={({ pressed }) => [keyStyle, { backgroundColor: pressed ? p.accentContainer : p.surface, borderWidth: 1, borderColor: p.divider, opacity: online ? 1 : 0.5, transform: [{ scale: pressed ? 0.94 : 1 }] }]}
          >
            <Text style={{ fontFamily: k.mono ? fonts.mono : fonts.bodySemi, fontSize: 13.5, color: p.ink }}>{k.label}</Text>
          </Pressable>
        ))}

      </ScrollView>
        <View style={{ paddingRight: padRight, paddingLeft: space.xs }}>
        <Pressable
            disabled={!online}
            delayLongPress={500}
            onLongPress={() => press("ctrl+c", "heavy")}
            onPress={() => setToast("长按 0.5 秒发送 Ctrl+C，会打断它正在做的事")}
            accessibilityRole="button"
            accessibilityLabel="Ctrl+C，长按发送中断"
            style={({ pressed }) => [keyStyle, { borderWidth: 1.5, borderColor: coral, backgroundColor: pressed ? statusColors("blocked", p).bg : p.surface, opacity: online ? 1 : 0.5 }]}
          >
            <Text style={{ fontFamily: fonts.monoBold, fontSize: 13, color: coral }}>Ctrl+C</Text>
          </Pressable>
        </View>
      </View>
      ) : null}
      {mode === "chat" && pendingSwitch ? (
        <View
          accessibilityLiveRegion="polite"
          accessibilityLabel={`待切换模型：${pendingSwitch.label}`}
          style={{
            marginLeft: padLeft,
            marginRight: padRight,
            marginTop: space.xs,
            paddingHorizontal: space.md,
            paddingVertical: space.xs,
            borderRadius: radius.card,
            backgroundColor: p.surface,
            borderWidth: 1,
            borderColor: p.divider,
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
          }}
        >
          <ModelBrandIcon model={pendingSwitch.modelId || pendingSwitch.label} size={16} color={p.accentText} />
          <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, fontSize: 12.5, color: p.ink }}>
            <Text style={{ fontFamily: fonts.bodyBold, color: p.accentText }}>
              {pendingSwitch.failure ? "未切换 · " : pendingSwitch.applying ? "切换中… " : "下轮生效 · "}
            </Text>
            {pendingSwitch.failure || pendingSwitch.label}
          </Text>
          {pendingSwitch.failure && pendingSwitch.target && matchesSwitchTarget(pendingSwitch.target, agent) ? (
            <Pressable accessibilityRole="button" accessibilityLabel={`重试切换为${pendingSwitch.label}`}
              hitSlop={8} onPress={() => applyModelOrThinking(pendingSwitch)}>
              <MaterialCommunityIcons name="refresh" size={18} color={p.accentText} />
            </Pressable>
          ) : null}
          {!pendingSwitch.applying && <Pressable
            accessibilityRole="button"
            accessibilityLabel="取消待切换模型"
            onPress={() => {
              Haptics.selectionAsync().catch(() => undefined);
              cancelMobilePendingSwitch(agent.key);
            }}
            hitSlop={8}
            style={({ pressed }) => ({
              width: 28,
              height: 28,
              borderRadius: 14,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: pressed ? p.surface3 : p.surface2,
            })}
          >
            <MaterialCommunityIcons name="close" size={15} color={p.muted} />
          </Pressable>}
        </View>
      ) : null}
      {mode === "chat" && totalQueued > 0 ? (
        <View
          accessibilityLiveRegion="polite"
          accessibilityLabel={`排队中，共 ${totalQueued} 条`}
          style={{
            marginLeft: padLeft,
            marginRight: padRight,
            marginTop: space.xs,
            paddingHorizontal: space.md,
            paddingVertical: space.sm,
            borderRadius: radius.card,
            backgroundColor: p.surface,
            borderWidth: 1,
            borderColor: p.divider,
            gap: 6,
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <Text style={{ flexShrink: 0, fontFamily: fonts.bodyBold, fontSize: 12, color: p.accentText }}>
              {`排队中 · ${totalQueued} 条`}
            </Text>
            <Text numberOfLines={1} style={{ flexShrink: 1, minWidth: 0, fontSize: 11.5, color: p.faint }}>
              {!online ? "电脑离线，上线后自动发" : agent.status === "blocked" ? "等待确认后继续" : "本轮结束后依次自动发"}
            </Text>
          </View>
          <ScrollView nestedScrollEnabled showsVerticalScrollIndicator={false} style={{ maxHeight: Math.min(156, popupMaxHeight) }} contentContainerStyle={{ gap: 5 }} keyboardShouldPersistTaps="always">
            {queued.map((q, idx) => (
              <View
                key={q.id}
                style={{
                  paddingHorizontal: 9,
                  paddingVertical: 7,
                  borderRadius: radius.sm,
                  backgroundColor: p.surface2,
                  gap: 6,
                }}
              >
                <View style={{ flexDirection: "row", alignItems: "center", gap: 6, minWidth: 0 }}>
                  <View style={{ flexShrink: 0, minWidth: 20, height: 20, paddingHorizontal: 5, borderRadius: 10, backgroundColor: p.accentContainer, alignItems: "center", justifyContent: "center" }}>
                    <Text style={{ color: p.accentText, fontFamily: fonts.bodyBold, fontSize: 11 }}>{idx + 1}</Text>
                  </View>
                  {q.pictures[0] ? (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={`预览排队消息的 ${q.pictures.length} 张图片`}
                      onPress={() => openPicturesLightbox(q.pictures, 0)}
                      hitSlop={4}
                      style={({ pressed }) => ({ flexShrink: 0, opacity: pressed ? 0.78 : 1 })}
                    >
                      <Image
                        source={{ uri: `data:${q.pictures[0].mime};base64,${q.pictures[0].data}` }}
                        style={{ width: 24, height: 24, borderRadius: 5, backgroundColor: p.surface3 }}
                      />
                    </Pressable>
                  ) : null}
                  <Text numberOfLines={2} style={{ flex: 1, flexShrink: 1, minWidth: 0, fontSize: 13, lineHeight: 17.5, color: p.ink }}>
                    {q.text || "（仅图片）"}
                  </Text>
                  {q.pictures.length > 1 ? (
                    <View style={{ flexShrink: 0, paddingHorizontal: 6, paddingVertical: 2, borderRadius: radius.pill, backgroundColor: p.surface, borderWidth: 1, borderColor: p.divider }}>
                      <Text style={{ fontSize: 11, color: p.muted }}>{`+${q.pictures.length}图`}</Text>
                    </View>
                  ) : null}
                </View>
                <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 6 }}>
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 1, minWidth: 0 }}>
                    <Pressable
                      disabled={!online || isSteering}
                      accessibilityRole="button"
                      accessibilityLabel="不打断当前轮插队发送"
                      onPress={() => {
                        Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => undefined);
                        void steerMobileQueuedPromptNow(agent, q.id).then((r) => {
                          if (r.ok) refreshSoon();
                          else setToast(r.message);
                        });
                      }}
                      style={({ pressed }) => ({
                        height: 26,
                        paddingHorizontal: 9,
                        borderRadius: radius.pill,
                        backgroundColor: pressed ? p.surface3 : p.accentContainer,
                        borderWidth: 1,
                        borderColor: p.primary,
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 3,
                        flexShrink: 0,
                        opacity: !online || isSteering ? 0.45 : 1,
                      })}
                    >
                      <MaterialCommunityIcons name="flash-outline" size={13} color={p.accentText} />
                      <Text style={{ color: p.accentText, fontFamily: fonts.bodyBold, fontSize: 11.5 }}>插队</Text>
                    </Pressable>
                    {isMobileAgentEffectivelyWorking(agent) ? (
                      <Pressable
                        disabled={!online || isSteering}
                        accessibilityRole="button"
                        accessibilityLabel="打断当前轮并立即发送"
                        onPress={() => {
                          Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Heavy).catch(() => undefined);
                          void interruptAndSendMobileQueuedPrompt(agent, q.id).then((r) => {
                            if (r.ok) refreshSoon();
                            else setToast(r.message);
                          });
                        }}
                        style={({ pressed }) => ({
                          height: 26,
                          paddingHorizontal: 8,
                          borderRadius: radius.pill,
                          backgroundColor: pressed ? p.surface3 : p.surface,
                          borderWidth: 1,
                          borderColor: p.divider,
                          justifyContent: "center",
                          flexShrink: 0,
                          opacity: !online || isSteering ? 0.45 : 1,
                        })}
                      >
                        <Text style={{ color: p.muted, fontFamily: fonts.bodySemi, fontSize: 11.5 }}>打断</Text>
                      </Pressable>
                    ) : null}
                  </View>
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 4, flexShrink: 0, marginLeft: "auto" }}>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="编辑这条排队消息"
                      hitSlop={4}
                      onPress={() => {
                        // CLI-P1-10: pop target item first before queueing draft so missing/drained items never duplicate drafts.
                        const popped = popMobileQueuedPromptForEdit(agent.key, q.id);
                        if (!popped) return;
                        if (text.trim() || pictures.length) {
                          enqueueMobilePrompt(agent, text, pictures);
                        }
                        setText(popped.text);
                        setPictures(popped.pictures);
                      }}
                      style={({ pressed }) => ({ width: 26, height: 26, borderRadius: 8, alignItems: "center", justifyContent: "center", backgroundColor: pressed ? p.surface3 : "transparent" })}
                    >
                      <MaterialCommunityIcons name="pencil-outline" size={14} color={p.muted} />
                    </Pressable>
                    {idx > 0 ? (
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel="移到队列最前"
                        hitSlop={4}
                        onPress={() => moveMobileQueuedPromptToTop(agent.key, q.id)}
                        style={({ pressed }) => ({ width: 26, height: 26, borderRadius: 8, alignItems: "center", justifyContent: "center", backgroundColor: pressed ? p.surface3 : "transparent" })}
                      >
                        <MaterialCommunityIcons name="arrow-up" size={14} color={p.muted} />
                      </Pressable>
                    ) : null}
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="移除这条排队消息"
                      hitSlop={4}
                      onPress={() => removeMobileQueuedPrompt(agent.key, q.id)}
                      style={({ pressed }) => ({ width: 26, height: 26, borderRadius: 8, alignItems: "center", justifyContent: "center", backgroundColor: pressed ? p.surface3 : "transparent" })}
                    >
                      <MaterialCommunityIcons name="close" size={14} color={p.muted} />
                    </Pressable>
                  </View>
                </View>
              </View>
            ))}
            {terminalQueuedItems.length > 0 ? (
              terminalQueuedItems.map((qText, idx) => (
                <View
                  key={`m-term-q-${idx}-${qText.slice(0, 20)}`}
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 6,
                    paddingHorizontal: 8,
                    paddingVertical: 5,
                    borderRadius: radius.sm,
                    backgroundColor: p.surface2,
                    minWidth: 0,
                  }}
                >
                  <View style={{ flexShrink: 0, paddingHorizontal: 6, height: 20, borderRadius: 10, backgroundColor: p.accentContainer, alignItems: "center", justifyContent: "center" }}>
                    <Text style={{ color: p.accentText, fontFamily: fonts.bodyBold, fontSize: 10.5 }}>终端</Text>
                  </View>
                  <Text numberOfLines={2} style={{ flex: 1, flexShrink: 1, minWidth: 0, fontSize: 12.5, color: p.ink }}>
                    {qText}
                  </Text>
                  {agent.source === "hc" && online && idx === 0 ? (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="立即注入到当前轮"
                      onPress={() => void press("alt+m")}
                      style={({ pressed }) => ({
                        flexShrink: 0,
                        height: 26,
                        paddingHorizontal: 9,
                        borderRadius: radius.pill,
                        backgroundColor: pressed ? p.surface3 : p.accentContainer,
                        borderWidth: 1,
                        borderColor: p.primary,
                        alignItems: "center",
                        justifyContent: "center",
                      })}
                    >
                      <Text style={{ color: p.accentText, fontFamily: fonts.bodyBold, fontSize: 11.5 }}>立即注入</Text>
                    </Pressable>
                  ) : null}
                </View>
              ))
            ) : hostHeldCount > 0 ? (
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 6,
                  paddingHorizontal: 8,
                  paddingVertical: 5,
                  borderRadius: radius.sm,
                  backgroundColor: p.surface2,
                }}
              >
                <View style={{ paddingHorizontal: 6, height: 20, borderRadius: 10, backgroundColor: p.accentContainer, alignItems: "center", justifyContent: "center" }}>
                  <Text style={{ color: p.accentText, fontFamily: fonts.bodyBold, fontSize: 10.5 }}>终端</Text>
                </View>
                <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, fontSize: 12.5, color: p.ink }}>
                  {`终端输入区排队 · ${hostHeldCount} 条${agent.queuedText ? `：${agent.queuedText}` : ""}`}
                </Text>
                {agent.source === "hc" && online ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="立即注入到当前轮"
                    onPress={() => void press("alt+m")}
                    style={({ pressed }) => ({
                      height: 26,
                      paddingHorizontal: 9,
                      borderRadius: radius.pill,
                      backgroundColor: pressed ? p.surface3 : p.accentContainer,
                      borderWidth: 1,
                      borderColor: p.primary,
                      alignItems: "center",
                      justifyContent: "center",
                    })}
                  >
                    <Text style={{ color: p.accentText, fontFamily: fonts.bodyBold, fontSize: 11.5 }}>立即注入</Text>
                  </Pressable>
                ) : null}
              </View>
            ) : null}
          </ScrollView>
        </View>
      ) : mode === "terminal" && agent.queued ? (
        <View
          accessibilityLiveRegion="polite"
          accessibilityLabel={`排队中，${agent.queued} 条消息在它的输入框里，这一轮完了才会处理`}
          style={{ marginLeft: padLeft, marginRight: padRight, marginTop: space.xs, paddingHorizontal: space.md, minHeight: 30, borderRadius: radius.pill, backgroundColor: p.accentContainer, flexDirection: "row", alignItems: "center", gap: 6 }}
        >
          <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: p.primary }} />
          <Text style={{ color: p.accentText, fontSize: 12.5, flex: 1, minWidth: 0 }} numberOfLines={1}>
            {`排队中 · ${agent.queued} 条在它输入框里，这一轮完了才会处理${agent.queuedText ? `：${agent.queuedText}` : ""}`}
          </Text>
        </View>
      ) : null}
      {padOpen ? <TermKeyboard onSend={direct.push} onNamedKey={(k) => void press(k)} onSystem={switchToSystem} onClose={closePad} /> : null}
      {mode === "chat" && pictures.length ? (
        <View style={{ flexDirection: "row", alignItems: "center", marginTop: space.xs }}>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: space.md, paddingLeft: padLeft, paddingRight: space.sm, paddingTop: 8, paddingBottom: 2 }} keyboardShouldPersistTaps="always">
            {pictures.map((x, i) => (
              <View key={x.id} style={{ width: 60, height: 60 }}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`预览要发送的第 ${i + 1} 张图片`}
                  onPress={() => openPicturesLightbox(pictures, i)}
                  style={({ pressed }) => ({ opacity: pressed ? 0.82 : 1 })}
                >
                  <Image
                    source={{ uri: `data:${x.mime};base64,${x.data}` }}
                    accessibilityLabel={`要发送的第 ${i + 1} 张图片`}
                    style={{ width: 60, height: 60, borderRadius: radius.sm, backgroundColor: p.surface2, borderWidth: 1, borderColor: p.divider }}
                  />
                </Pressable>
                <Pressable
                  onPress={() => setPictures((cur) => cur.filter((y) => y.id !== x.id))}
                  hitSlop={10}
                  accessibilityRole="button"
                  accessibilityLabel={`移除第 ${i + 1} 张图片`}
                  style={({ pressed }) => ({ position: "absolute", top: -7, right: -7, width: 22, height: 22, borderRadius: 11, alignItems: "center", justifyContent: "center", backgroundColor: pressed ? p.primaryPressed : p.primary, borderWidth: 2, borderColor: p.surface })}
                >
                  <MaterialCommunityIcons name="close" size={12} color={p.onPrimary} />
                </Pressable>
              </View>
            ))}
          </ScrollView>
          <Text accessibilityLiveRegion="polite" style={{ color: p.muted, fontSize: 12, paddingRight: padRight }}>
            {`${pictures.length}/${PUT_LIMITS.files}`}
          </Text>
        </View>
      ) : null}
      {mode === "chat" && activeBtwCard ? (() => {
        const dur = formatBtwDuration(activeBtwCard.durationMs);
        const hasAnswer = Boolean(activeBtwCard.answer && activeBtwCard.answer.trim().length > 0);
        const isStreaming =
          activeBtwCard.status === "streaming" ||
          (activeBtwCard.status === "loading" && hasAnswer);
        return (
          <View
            accessibilityLabel="旁路提问结果"
            style={{
              marginLeft: padLeft,
              marginRight: padRight,
              marginBottom: space.xs,
              padding: space.md,
              borderRadius: radius.card,
              backgroundColor: p.surface,
              borderWidth: 1,
              borderColor: p.divider,
              gap: space.sm,
            }}
          >
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 6 }}>
                <View
                  style={{
                    width: 22,
                    height: 22,
                    flexShrink: 0,
                    borderRadius: 7,
                    backgroundColor: p.accentContainer,
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <MaterialCommunityIcons name="robot-outline" size={13} color={p.accentText} />
                </View>
                <Text numberOfLines={1} style={{ flexShrink: 0, fontFamily: fonts.bodyBold, fontSize: 13, color: p.ink }}>
                  旁路提问 /btw
                </Text>
                {activeBtwCard.model ? (
                  <View
                    style={{
                      flexShrink: 1,
                      minWidth: 0,
                      maxWidth: 130,
                      paddingHorizontal: 7,
                      paddingVertical: 2,
                      borderRadius: radius.pill,
                      backgroundColor: p.lavenderContainer,
                    }}
                  >
                    <Text
                      numberOfLines={1}
                      ellipsizeMode="middle"
                      style={{ flexShrink: 1, minWidth: 0, fontFamily: fonts.mono, fontSize: 10.5, color: p.onLavender }}
                    >
                      {activeBtwCard.model}
                    </Text>
                  </View>
                ) : null}
                {dur ? (
                  <View
                    style={{
                      flexShrink: 0,
                      paddingHorizontal: 6,
                      paddingVertical: 2,
                      borderRadius: radius.pill,
                      backgroundColor: p.surface2,
                      borderWidth: 1,
                      borderColor: p.divider,
                    }}
                  >
                    <Text style={{ fontFamily: fonts.mono, fontSize: 10.5, color: p.muted }}>{dur}</Text>
                  </View>
                ) : null}
              </View>
              <View style={{ flexShrink: 0, flexDirection: "row", alignItems: "center", gap: 2 }}>
                {activeBtwCard.status === "done" && hasAnswer ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="复制旁路回答"
                    hitSlop={8}
                    style={{ padding: 4 }}
                    onPress={async () => {
                      const content = activeBtwCard.answer?.trim();
                      if (!content) return;
                      await Clipboard.setStringAsync(content);
                      setBtwCopiedId(activeBtwCard.id);
                      setTimeout(() => {
                        setBtwCopiedId((cur) => (cur === activeBtwCard.id ? null : cur));
                      }, 1500);
                    }}
                  >
                    <MaterialCommunityIcons
                      name={btwCopiedId === activeBtwCard.id ? "check" : "content-copy"}
                      size={15}
                      color={btwCopiedId === activeBtwCard.id ? p.accentText : p.muted}
                    />
                  </Pressable>
                ) : null}
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="关闭旁路卡片"
                  hitSlop={8}
                  style={{ padding: 4 }}
                  onPress={() => dismissBtwCard(agent.key)}
                >
                  <MaterialCommunityIcons name="close" size={16} color={p.muted} />
                </Pressable>
              </View>
            </View>

            <View
              style={{
                flexDirection: "row",
                alignItems: "flex-start",
                gap: 4,
                paddingHorizontal: space.sm,
                paddingVertical: 6,
                borderRadius: radius.sm,
                backgroundColor: p.surface2,
              }}
            >
              <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: p.accentText }}>
                问：
              </Text>
              <Text
                selectable
                style={{ flex: 1, minWidth: 0, fontFamily: fonts.bodySemi, fontSize: 12.5, lineHeight: 18, color: p.ink }}
              >
                {activeBtwCard.question}
              </Text>
            </View>

            <ScrollView nestedScrollEnabled style={{ maxHeight: Math.min(200, popupMaxHeight) }} keyboardShouldPersistTaps="handled">
              {activeBtwCard.status === "error" ? (
                <View style={{ padding: space.sm, borderRadius: radius.sm, backgroundColor: p.errorContainer }}>
                  <Text selectable style={{ fontSize: 12.5, lineHeight: 18, color: p.error }}>
                    {activeBtwCard.error || "旁路提问失败"}
                  </Text>
                </View>
              ) : isStreaming ? (
                <View style={{ gap: 6 }}>
                  <Text
                    selectable
                    style={{ fontFamily: fonts.body, fontSize: 13.5 * textScale, lineHeight: 20, color: p.ink }}
                  >
                    {activeBtwCard.answer || ""}
                  </Text>
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                    <PocketSpinner size={13} />
                    <Text style={{ fontSize: 11.5, color: p.muted }}>正在旁路流式输出…</Text>
                  </View>
                </View>
              ) : activeBtwCard.status === "loading" ? (
                <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: 4 }}>
                  <PocketSpinner size={16} />
                  <Text style={{ fontSize: 12.5, color: p.muted }}>
                    正在只读旁路思考，主线对话不会被打断…
                  </Text>
                </View>
              ) : (
                <Text
                  selectable
                  style={{ fontFamily: fonts.body, fontSize: 13.5 * textScale, lineHeight: 20, color: p.ink }}
                >
                  {activeBtwCard.answer || ""}
                </Text>
              )}
            </ScrollView>
          </View>
        );
      })() : null}
      {mode === "chat" && slashQuery !== null && slashMatches.length > 0 && slashDismissedFor !== text ? (
        <View
          accessibilityLabel="斜杠命令推荐"
          style={{
            marginLeft: padLeft,
            marginRight: padRight,
            marginBottom: space.xs,
            borderRadius: radius.card,
            backgroundColor: p.surface,
            borderWidth: 1,
            borderColor: p.divider,
            maxHeight: Math.min(248, popupMaxHeight),
            overflow: "hidden",
          }}
        >
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              paddingHorizontal: space.sm,
              height: 32,
              borderBottomWidth: 1,
              borderBottomColor: p.divider,
              backgroundColor: p.surface2,
              gap: 6,
            }}
          >
            <MaterialCommunityIcons name="slash-forward" size={14} color={p.accentText} />
            <Text style={{ flex: 1, fontFamily: fonts.bodyBold, fontSize: 12, color: p.ink }}>
              {`斜杠命令（${slashMatches.length}）`}
            </Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="关闭斜杠命令列表"
              onPress={() => setSlashDismissedFor(text)}
              hitSlop={8}
              style={{ padding: 4 }}
            >
              <MaterialCommunityIcons name="close" size={15} color={p.muted} />
            </Pressable>
          </View>
          <ScrollView nestedScrollEnabled keyboardShouldPersistTaps="always" contentContainerStyle={{ padding: space.xs, gap: 3 }}>
            {slashMatches.map((cmd) => {
              const glyph = mobileSlashGlyph(slashCommandIconKind(cmd));
              return (
                <Pressable
                  key={`${cmd.name}-${cmd.source ?? "b"}`}
                  accessibilityRole="button"
                  accessibilityLabel={`${cmd.name}，${cmd.description}`}
                  onPress={() => {
                    if (/^\/resume$/i.test(cmd.name) && pictures.length === 0) {
                      setText("");
                      setResumeQuery("");
                      setResumeScopeCwd(Boolean(agent.cwd));
                      setResumeOpen(true);
                      return;
                    }
                    if (/^\/rewind$/i.test(cmd.name) && pictures.length === 0) {
                      if (isMobileAgentEffectivelyWorking(agent, liveSessionEvents, Date.now())) {
                        setToast("Agent 正在运行当前轮，请等待完成或先停止后再回退");
                        return;
                      }
                      setText("");
                      setRewindSelectedId(null);
                      setRewindOpen(true);
                      return;
                    }
                    if (/^\/usage(?:-limits)?$/i.test(cmd.name)) {
                      setText("");
                      openUsageCard();
                      return;
                    }
                    if (/^\/(?:model|models)$/i.test(cmd.name)) {
                      setText("");
                      openModelPicker("model", isOmp ? "roles" : "session");
                      return;
                    }
                    if (isOmp && /^\/switch$/i.test(cmd.name)) {
                      setText("");
                      openModelPicker("model", "session");
                      return;
                    }
                    if (/^\/(?:effort|thinking|reasoning|reasoning-effort)$/i.test(cmd.name) && effectiveThinkingLevels.length > 0) {
                      setText("");
                      openModelPicker("thinking");
                      return;
                    }
                    const extCmd = getMobilePluginSlashCommands().find((c) => c.name.toLowerCase() === cmd.name.toLowerCase());
                    if (extCmd) {
                      setText(extCmd.template);
                      setSlashDismissedFor(extCmd.template);
                      return;
                    }
                    // CLI-P1-09: always append trailing space & dismiss for inserted value so popup closes cleanly without auto-firing.
                    const nextText = `${cmd.name} `;
                    setText(nextText);
                    setSlashDismissedFor(nextText);
                  }}
                  style={({ pressed }) => ({
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 8,
                    paddingHorizontal: space.sm,
                    paddingVertical: 7,
                    borderRadius: radius.sm,
                    backgroundColor: pressed ? p.surface3 : "transparent",
                  })}
                >
                  <View
                    style={{
                      width: 22,
                      height: 22,
                      borderRadius: 6,
                      alignItems: "center",
                      justifyContent: "center",
                      backgroundColor: p.accentContainer,
                    }}
                  >
                    <MaterialCommunityIcons name={glyph} size={13} color={p.accentText} />
                  </View>
                  <Text style={{ fontFamily: fonts.monoBold, fontSize: 13, color: p.accentText }}>{cmd.name}</Text>
                  {cmd.argHint ? <Text style={{ fontFamily: fonts.mono, fontSize: 11.5, color: p.faint }}>{cmd.argHint}</Text> : null}
                  <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, fontSize: 12, color: p.muted }}>{cmd.description}</Text>
                  {cmd.source && cmd.source !== "builtin" ? (
                    <View style={{ flexShrink: 0, paddingHorizontal: 6, paddingVertical: 1, borderRadius: radius.pill, backgroundColor: p.accentContainer }}>
                      <Text style={{ fontSize: 10.5, color: p.accentText }}>{cmd.source === "project" ? "项目" : "全局"}</Text>
                    </View>
                  ) : null}
                </Pressable>
              );
            })}
          </ScrollView>
        </View>
      ) : null}
      {shouldShowModelPicker(agent.isShell, modelOpen) ? (() => {
        const activeModelData = modelData ?? fallbackModelData;
        const currentThinking = effectiveCurrentThinking;
        const thinkingLevels = effectiveThinkingLevels;

        if (modelOpen === "thinking") {
          return (
            <View
              accessibilityLabel="切换思考等级下拉列表"
              style={{
                marginLeft: padLeft,
                marginRight: padRight,
                marginBottom: space.xs,
                borderRadius: radius.card,
                backgroundColor: p.surface,
                borderWidth: 1,
                borderColor: p.divider,
                maxHeight: popupMaxHeight,
                overflow: "hidden",
              }}
            >
              <View style={{ flexDirection: "row", alignItems: "center", paddingHorizontal: space.sm, height: 36, borderBottomWidth: 1, borderBottomColor: p.divider, backgroundColor: p.surface2, gap: 6 }}>
                <MaterialCommunityIcons name="brain" size={15} color={p.accentText} />
                <Text style={{ flex: 1, fontFamily: fonts.bodyBold, fontSize: 12.5, color: p.ink }}>切换思考等级</Text>
                <Pressable accessibilityRole="button" accessibilityLabel="关闭思考等级列表" onPress={() => setModelOpen(false)} hitSlop={8} style={{ padding: 4 }}>
                  <MaterialCommunityIcons name="close" size={15} color={p.muted} />
                </Pressable>
              </View>
              <ScrollView nestedScrollEnabled keyboardShouldPersistTaps="always" contentContainerStyle={{ padding: space.xs, gap: 2 }}>
                {modelLoading && !modelData && thinkingLevels.length === 0 ? (
                  <View style={{ paddingVertical: 14, alignItems: "center" }}><PocketSpinner size={18} /></View>
                ) : thinkingLevels.length === 0 ? (
                  <Text style={{ textAlign: "center", paddingVertical: 14, fontSize: 12.5, color: p.faint }}>当前模型不支持思考等级切换</Text>
                ) : (
                  thinkingLevels.map((lvl) => {
                    const active = currentThinking === lvl.toLowerCase();
                    return (
                      <Pressable
                        key={lvl}
                        accessibilityRole="button"
                        accessibilityLabel={formatEffortLabel(lvl)}
                        accessibilityState={{ selected: active }}
                        disabled={activeModelData.canSwitch === false}
                        onPress={() => applyThinkingChoice(lvl)}
                        style={({ pressed }) => ({
                          flexDirection: "row",
                          alignItems: "center",
                          gap: 8,
                          paddingHorizontal: space.sm,
                          paddingVertical: 8,
                          borderRadius: radius.sm,
                          backgroundColor: pressed ? p.surface3 : active ? p.accentContainer : "transparent",
                        })}
                      >
                        <MaterialCommunityIcons name="brain" size={14} color={active ? p.accentText : p.muted} />
                        <Text style={{ flex: 1, fontFamily: active ? fonts.bodyBold : fonts.bodySemi, fontSize: 13, color: active ? p.accentText : p.ink }}>
                          {formatEffortLabel(lvl)}
                        </Text>
                        <Text style={{ fontFamily: fonts.mono, fontSize: 11, color: p.muted }}>{lvl}</Text>
                        {active ? <MaterialCommunityIcons name="check" size={14} color={p.accentText} /> : null}
                      </Pressable>
                    );
                  })
                )}
              </ScrollView>
            </View>
          );
        }

        const OMP_ROLE_LABELS: Record<OmpModelRole, string> = {
          default: "主模型",
          smol: "轻量快速",
          slow: "深度慢想",
          plan: "架构规划",
          commit: "提交摘要",
        };
        const q = modelFilter.trim().toLowerCase();
        const filteredModels = activeModelData.models.filter(
          (m) => !q || m.id.toLowerCase().includes(q) || m.label.toLowerCase().includes(q) || (m.provider?.toLowerCase().includes(q) ?? false),
        );
        const trimmedFilter = modelFilter.trim();
        const exactMatch = trimmedFilter ? filteredModels.some((m) => m.id.toLowerCase() === trimmedFilter.toLowerCase()) : false;
        const canCustom = Boolean(trimmedFilter && !exactMatch && activeModelData.canSwitch !== false);
        const showRoleOverview = isOmp && ompTab === "roles" && editingRole === null;
        const roleTargetModel = editingRole ? activeModelData.modelRoles?.[editingRole] : undefined;
        // When the soft keyboard is open during model filtering/selection, collapse the pinned top chrome
        // to a single compact 34px filter bar and scroll OMP tabs + thinking/role chips with the list so
        // model options always retain usable height even on compact screens.
        const compactKeyboardPicker = keyboardOpen && !showRoleOverview;
        const showThinkingStrip = ompTab === "session" && thinkingLevels.length > 0 && activeModelData.canSwitch !== false;
        const showOmpRoleChipsStrip = isOmp && ompTab === "session" && activeModelData.canSwitch !== false;
        const renderOmpTabsRow = (compactMode: boolean) => (
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              paddingHorizontal: space.xs,
              paddingVertical: compactMode ? 4 : 6,
              borderBottomWidth: 1,
              borderBottomColor: p.divider,
              backgroundColor: p.surface2,
              gap: 6,
              flexShrink: 0,
            }}
          >
            <View
              style={{
                flex: 1,
                minWidth: 0,
                flexDirection: "row",
                backgroundColor: p.surface3,
                borderRadius: radius.pill,
                padding: 2,
                borderWidth: 1,
                borderColor: p.divider,
              }}
            >
              <Pressable
                accessibilityRole="tab"
                accessibilityState={{ selected: ompTab === "session" }}
                onPress={() => {
                  setOmpTab("session");
                  setEditingRole(null);
                  setModelFilter("");
                }}
                style={{
                  flex: 1,
                  minWidth: 0,
                  paddingVertical: compactMode ? 3 : 5,
                  paddingHorizontal: 8,
                  borderRadius: radius.pill,
                  alignItems: "center",
                  backgroundColor: ompTab === "session" ? p.surface : "transparent",
                }}
              >
                <Text
                  numberOfLines={1}
                  style={{
                    flexShrink: 1,
                    fontFamily: fonts.bodyBold,
                    fontSize: compactMode ? 11 : 11.5,
                    color: ompTab === "session" ? p.accentText : p.muted,
                  }}
                >
                  会话模型 (/switch)
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="tab"
                accessibilityState={{ selected: ompTab === "roles" }}
                onPress={() => {
                  setOmpTab("roles");
                  setEditingRole(null);
                  setModelFilter("");
                }}
                style={{
                  flex: 1,
                  minWidth: 0,
                  paddingVertical: compactMode ? 3 : 5,
                  paddingHorizontal: 8,
                  borderRadius: radius.pill,
                  alignItems: "center",
                  backgroundColor: ompTab === "roles" ? p.surface : "transparent",
                }}
              >
                <Text
                  numberOfLines={1}
                  style={{
                    flexShrink: 1,
                    fontFamily: fonts.bodyBold,
                    fontSize: compactMode ? 11 : 11.5,
                    color: ompTab === "roles" ? p.accentText : p.muted,
                  }}
                >
                  角色模型 (/model)
                </Text>
              </Pressable>
            </View>
            {!compactMode ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="关闭模型列表"
                onPress={() => setModelOpen(false)}
                hitSlop={8}
                style={{ padding: 4 }}
              >
                <MaterialCommunityIcons name="close" size={15} color={p.muted} />
              </Pressable>
            ) : null}
          </View>
        );
        const renderScrollablePickerControls = () => (
          <>
            {compactKeyboardPicker && isOmp && editingRole === null ? renderOmpTabsRow(true) : null}
            {compactKeyboardPicker && (showThinkingStrip || showOmpRoleChipsStrip) ? (
              <ScrollView
                horizontal
                nestedScrollEnabled
                showsHorizontalScrollIndicator={false}
                keyboardShouldPersistTaps="always"
                contentContainerStyle={{ paddingHorizontal: space.sm, paddingVertical: 4, gap: 6, alignItems: "center" }}
                style={{ borderBottomWidth: 1, borderBottomColor: p.divider, backgroundColor: p.surface }}
              >
                {showThinkingStrip ? (
                  <>
                    <Text style={{ fontSize: 10.5, fontFamily: fonts.bodyBold, color: p.faint }}>思考</Text>
                    {thinkingLevels.map((lvl) => {
                      const active = currentThinking === lvl.toLowerCase();
                      return (
                        <Pressable
                          key={`kb-th-${lvl}`}
                          onPress={() => applyThinkingChoice(lvl)}
                          style={{
                            height: 22,
                            paddingHorizontal: 8,
                            borderRadius: 11,
                            justifyContent: "center",
                            borderWidth: 1,
                            borderColor: active ? p.primary : p.divider,
                            backgroundColor: active ? p.accentContainer : p.surface2,
                          }}
                        >
                          <Text style={{ fontSize: 10.5, fontFamily: active ? fonts.bodyBold : fonts.bodySemi, color: active ? p.accentText : p.muted }}>
                            {formatEffortLabel(lvl)}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </>
                ) : null}
                {showThinkingStrip && showOmpRoleChipsStrip ? (
                  <View style={{ width: 1, height: 14, backgroundColor: p.divider }} />
                ) : null}
                {showOmpRoleChipsStrip ? (
                  <>
                    <Text style={{ fontSize: 10.5, fontFamily: fonts.bodyBold, color: p.faint }}>角色</Text>
                    {OMP_QUICK_ROLE_CHIPS.map((slot) => {
                      const assigned = activeModelData.modelRoles?.[slot];
                      const assignedClean = assigned ? stripModelEffortSuffix(assigned) : "";
                      const active = Boolean(
                        assignedClean && resolvedLookupModel && isEquivalentMobileModel(assignedClean, resolvedLookupModel),
                      );
                      return (
                        <Pressable
                          key={`kb-role-${slot}`}
                          onPress={() => applyModelChoice(`@${slot}`)}
                          style={{
                            height: 22,
                            paddingHorizontal: 8,
                            borderRadius: 11,
                            justifyContent: "center",
                            borderWidth: 1,
                            borderColor: active ? p.primary : p.divider,
                            backgroundColor: active ? p.accentContainer : p.surface2,
                          }}
                        >
                          <Text style={{ fontSize: 10.5, fontFamily: fonts.monoBold, color: active ? p.accentText : p.muted }}>
                            {`@${slot}`}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </>
                ) : null}
              </ScrollView>
            ) : null}
            {!compactKeyboardPicker && showThinkingStrip ? (
              <ScrollView
                horizontal
                nestedScrollEnabled
                showsHorizontalScrollIndicator={false}
                keyboardShouldPersistTaps="always"
                contentContainerStyle={{ paddingHorizontal: space.sm, paddingVertical: 6, gap: 6, alignItems: "center" }}
                style={{ borderBottomWidth: 1, borderBottomColor: p.divider, backgroundColor: p.surface }}
              >
                <Text style={{ fontSize: 11, fontFamily: fonts.bodyBold, color: p.faint }}>思考</Text>
                {thinkingLevels.map((lvl) => {
                  const active = currentThinking === lvl.toLowerCase();
                  return (
                    <Pressable
                      key={lvl}
                      onPress={() => applyThinkingChoice(lvl)}
                      style={{
                        height: 24,
                        paddingHorizontal: 9,
                        borderRadius: 12,
                        justifyContent: "center",
                        borderWidth: 1,
                        borderColor: active ? p.primary : p.divider,
                        backgroundColor: active ? p.accentContainer : p.surface2,
                      }}
                    >
                      <Text style={{ fontSize: 11, fontFamily: active ? fonts.bodyBold : fonts.bodySemi, color: active ? p.accentText : p.muted }}>
                        {formatEffortLabel(lvl)}
                      </Text>
                    </Pressable>
                  );
                })}
              </ScrollView>
            ) : null}
            {!compactKeyboardPicker && showOmpRoleChipsStrip ? (
              <ScrollView
                horizontal
                nestedScrollEnabled
                showsHorizontalScrollIndicator={false}
                keyboardShouldPersistTaps="always"
                contentContainerStyle={{ paddingHorizontal: space.sm, paddingVertical: 6, gap: 6, alignItems: "center" }}
                style={{ borderBottomWidth: 1, borderBottomColor: p.divider, backgroundColor: p.surface }}
              >
                <Text style={{ fontSize: 11, fontFamily: fonts.bodyBold, color: p.faint }}>角色</Text>
                {OMP_QUICK_ROLE_CHIPS.map((slot) => {
                  const assigned = activeModelData.modelRoles?.[slot];
                  const assignedClean = assigned ? stripModelEffortSuffix(assigned) : "";
                  const active = Boolean(
                    assignedClean && resolvedLookupModel && isEquivalentMobileModel(assignedClean, resolvedLookupModel),
                  );
                  return (
                    <Pressable
                      key={slot}
                      onPress={() => applyModelChoice(`@${slot}`)}
                      style={{
                        height: 24,
                        paddingHorizontal: 9,
                        borderRadius: 12,
                        justifyContent: "center",
                        borderWidth: 1,
                        borderColor: active ? p.primary : p.divider,
                        backgroundColor: active ? p.accentContainer : p.surface2,
                      }}
                    >
                      <Text style={{ fontSize: 11, fontFamily: fonts.monoBold, color: active ? p.accentText : p.muted }}>
                        {`@${slot}`}
                      </Text>
                    </Pressable>
                  );
                })}
              </ScrollView>
            ) : null}
            {!activeModelData.canSwitch ? (
              <View style={{ paddingHorizontal: space.sm, paddingVertical: 6, borderBottomWidth: 1, borderBottomColor: p.divider, backgroundColor: p.surface2 }}>
                <Text style={{ fontSize: 11.5, color: p.error }}>{activeModelData.reason || "当前会话不支持切换模型"}</Text>
              </View>
            ) : null}
            {modelError ? (
              <View style={{ paddingHorizontal: space.sm, paddingVertical: 6, borderBottomWidth: 1, borderBottomColor: p.divider, backgroundColor: p.surface2 }}>
                <Text style={{ fontSize: 11.5, color: p.error }}>{modelError}</Text>
              </View>
            ) : null}
          </>
        );
        return (
          <View
            accessibilityLabel={isOmp && ompTab === "roles" ? "OMP 角色模型下拉列表" : "切换模型下拉列表"}
            style={{
              marginLeft: padLeft,
              marginRight: padRight,
              marginBottom: space.xs,
              borderRadius: radius.card,
              backgroundColor: p.surface,
              borderWidth: 1,
              borderColor: p.divider,
              maxHeight: popupMaxHeight,
              overflow: "hidden",
            }}
          >
            {isOmp && !compactKeyboardPicker ? renderOmpTabsRow(false) : null}
            {isOmp && ompTab === "roles" && editingRole !== null && !compactKeyboardPicker ? (
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  paddingHorizontal: space.sm,
                  paddingVertical: 6,
                  borderBottomWidth: 1,
                  borderBottomColor: p.divider,
                  backgroundColor: p.surface,
                  gap: 8,
                  flexShrink: 0,
                }}
              >
                <Pressable
                  onPress={() => {
                    setEditingRole(null);
                    setModelFilter("");
                  }}
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 3,
                    paddingHorizontal: 8,
                    paddingVertical: 3,
                    borderRadius: radius.pill,
                    backgroundColor: p.surface2,
                    borderWidth: 1,
                    borderColor: p.divider,
                  }}
                >
                  <MaterialCommunityIcons name="chevron-left" size={14} color={p.ink} />
                  <Text style={{ fontSize: 11.5, fontFamily: fonts.bodySemi, color: p.ink }}>返回</Text>
                </Pressable>
                <Text numberOfLines={1} style={{ flex: 1, fontFamily: fonts.bodyBold, fontSize: 12, color: p.accentText }}>
                  {`设置 ${editingRole} (${OMP_ROLE_LABELS[editingRole]})`}
                </Text>
              </View>
            ) : null}
            {!showRoleOverview ? (
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  paddingHorizontal: space.sm,
                  height: compactKeyboardPicker ? 34 : 36,
                  borderBottomWidth: 1,
                  borderBottomColor: p.divider,
                  backgroundColor: p.surface2,
                  gap: 6,
                  flexShrink: 0,
                }}
              >
                {compactKeyboardPicker && isOmp && ompTab === "roles" && editingRole !== null ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="返回角色列表"
                    onPress={() => {
                      setEditingRole(null);
                      setModelFilter("");
                    }}
                    hitSlop={6}
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 2,
                      paddingHorizontal: 6,
                      paddingVertical: 2,
                      borderRadius: radius.pill,
                      backgroundColor: p.surface,
                      borderWidth: 1,
                      borderColor: p.divider,
                    }}
                  >
                    <MaterialCommunityIcons name="chevron-left" size={14} color={p.ink} />
                    <Text style={{ fontSize: 11, fontFamily: fonts.bodySemi, color: p.ink }}>{editingRole}</Text>
                  </Pressable>
                ) : (
                  <MaterialCommunityIcons name="magnify" size={15} color={p.faint} />
                )}
                <RNTextInput
                  value={modelFilter}
                  onChangeText={setModelFilter}
                  placeholder={editingRole ? `筛选或输入 ${editingRole} 角色模型 ID…` : "筛选或输入模型 ID…"}
                  placeholderTextColor={p.faint}
                  editable={activeModelData.canSwitch !== false}
                  autoCapitalize="none"
                  autoCorrect={false}
                  returnKeyType="go"
                  onSubmitEditing={() => {
                    if (activeModelData.canSwitch === false) return;
                    const targetId = filteredModels.length > 0 ? filteredModels[0]!.id : trimmedFilter;
                    if (!targetId) return;
                    if (editingRole) applyRoleModelChoice(editingRole, targetId);
                    else applyModelChoice(targetId);
                  }}
                  style={{
                    flex: 1,
                    minWidth: 0,
                    fontFamily: fonts.mono,
                    fontSize: 12.5,
                    color: p.ink,
                    paddingVertical: 4,
                  }}
                  accessibilityLabel={editingRole ? `筛选或输入 ${editingRole} 角色模型 ID` : "筛选或输入模型 ID"}
                />
                {!isOmp || compactKeyboardPicker ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="关闭模型列表"
                    onPress={() => setModelOpen(false)}
                    hitSlop={8}
                    style={{ padding: 4 }}
                  >
                    <MaterialCommunityIcons name="close" size={15} color={p.muted} />
                  </Pressable>
                ) : null}
              </View>
            ) : null}
            <ScrollView
              nestedScrollEnabled
              keyboardShouldPersistTaps="always"
              style={{ flexShrink: 1 }}
              contentContainerStyle={{ paddingBottom: space.xs }}
            >
              {!(compactKeyboardPicker && trimmedFilter.length > 0) ? renderScrollablePickerControls() : null}
              <View style={{ padding: space.xs, gap: 2 }}>
                {showRoleOverview ? (
                  OMP_MODEL_ROLES.map((slot) => {
                    const assigned = activeModelData.modelRoles?.[slot];
                    return (
                      <Pressable
                        key={slot}
                        disabled={activeModelData.canSwitch === false}
                        onPress={() => {
                          setEditingRole(slot);
                          setModelFilter("");
                        }}
                        style={({ pressed }) => ({
                          flexDirection: "row",
                          alignItems: "center",
                          gap: 8,
                          paddingHorizontal: space.sm,
                          paddingVertical: 8,
                          borderRadius: radius.sm,
                          backgroundColor: pressed ? p.surface3 : "transparent",
                          opacity: activeModelData.canSwitch === false ? 0.5 : 1,
                        })}
                      >
                        <MaterialCommunityIcons name="tune-variant" size={14} color={p.accentText} />
                        <View style={{ flex: 1, minWidth: 0 }}>
                          <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: p.ink }}>
                            {`${slot} (${OMP_ROLE_LABELS[slot]})`}
                          </Text>
                          <Text numberOfLines={1} style={{ fontFamily: fonts.mono, fontSize: 11, color: assigned ? p.accentText : p.faint }}>
                            {assigned || "还没选，点此选择"}
                          </Text>
                        </View>
                        <Text style={{ fontSize: 10.5, color: p.muted }}>分配</Text>
                        <MaterialCommunityIcons name="chevron-right" size={14} color={p.muted} />
                      </Pressable>
                    );
                  })
                ) : modelLoading && !modelData && filteredModels.length === 0 ? (
                  <View style={{ paddingVertical: 14, alignItems: "center" }}>
                    <PocketSpinner size={18} />
                  </View>
                ) : filteredModels.length === 0 && !canCustom ? (
                  <Text style={{ textAlign: "center", paddingVertical: 14, fontSize: 12.5, color: p.faint }}>没有找到匹配的模型</Text>
                ) : (
                  <>
                    {filteredModels.map((m) => {
                      const active = editingRole
                        ? Boolean(roleTargetModel && isEquivalentMobileModel(m.id, roleTargetModel))
                        : Boolean(
                            (effectiveModelOpt && m.id.toLowerCase() === effectiveModelOpt.id.toLowerCase()) ||
                              (resolvedLookupModel && isEquivalentMobileModel(m.id, resolvedLookupModel, isCodex)),
                          );
                      const ctxHint = m.contextWindow && Number.isFinite(m.contextWindow)
                        ? m.contextWindow >= 1_000_000
                          ? `${(m.contextWindow / 1_000_000).toFixed(m.contextWindow % 1_000_000 === 0 ? 0 : 1)}M`
                          : `${Math.round(m.contextWindow / 1_000)}k`
                        : null;
                      return (
                        <Pressable
                          key={m.id}
                          accessibilityRole="button"
                          accessibilityLabel={m.id}
                          accessibilityState={{ selected: active }}
                          disabled={activeModelData.canSwitch === false}
                          onPress={() => {
                            if (editingRole) applyRoleModelChoice(editingRole, m.id);
                            else applyModelChoice(m.id);
                          }}
                          style={({ pressed }) => ({
                            flexDirection: "row",
                            alignItems: "center",
                            gap: 8,
                            paddingHorizontal: space.sm,
                            paddingVertical: 7,
                            borderRadius: radius.sm,
                            backgroundColor: pressed ? p.surface3 : active ? p.accentContainer : "transparent",
                            opacity: activeModelData.canSwitch === false ? 0.5 : 1,
                          })}
                        >
                          <ModelBrandIcon
                            model={m.id}
                            provider={m.provider}
                            label={m.label}
                            size={14}
                            color={active ? p.accentText : p.muted}
                          />
                          <Text
                            numberOfLines={1}
                            style={{
                              flex: 1,
                              minWidth: 0,
                              fontFamily: active ? fonts.monoBold : fonts.mono,
                              fontSize: 12.5,
                              color: active ? p.accentText : p.ink,
                            }}
                          >
                            {m.id}
                          </Text>
                          {ctxHint ? (
                            <Text style={{ fontFamily: fonts.mono, fontSize: 10.5, color: p.muted }}>{ctxHint}</Text>
                          ) : null}
                          <Text style={{ fontSize: 10.5, color: p.muted }}>
                            {m.source === "current" ? "当前" : m.source === "recent" ? "常用" : "目录"}
                          </Text>
                          {active ? <MaterialCommunityIcons name="check" size={14} color={p.accentText} /> : null}
                        </Pressable>
                      );
                    })}
                    {canCustom ? (
                      <Pressable
                        disabled={activeModelData.canSwitch === false}
                        onPress={() => {
                          if (editingRole) applyRoleModelChoice(editingRole, trimmedFilter);
                          else applyModelChoice(trimmedFilter);
                        }}
                        style={({ pressed }) => ({
                          flexDirection: "row",
                          alignItems: "center",
                          gap: 8,
                          paddingHorizontal: space.sm,
                          paddingVertical: 7,
                          borderRadius: radius.sm,
                          backgroundColor: pressed ? p.surface3 : "transparent",
                        })}
                      >
                        <ModelBrandIcon model={trimmedFilter} size={14} color={p.accentText} />
                        <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, fontFamily: fonts.monoBold, fontSize: 12.5, color: p.accentText }}>
                          {editingRole ? `设为 ${editingRole}: ${trimmedFilter}` : `切换到 ${trimmedFilter}`}
                        </Text>
                        <Text style={{ fontSize: 10.5, color: p.muted }}>自定义</Text>
                      </Pressable>
                    ) : null}
                  </>
                )}
              </View>
            </ScrollView>
          </View>
        );
      })() : null}
      {mode === "chat" && inlineQuota ? (
        <View
          style={{
            marginLeft: padLeft,
            marginRight: padRight,
            marginBottom: space.xs,
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "flex-end",
          }}
        >
          <InlineQuotaPill
            summary={inlineQuota}
            label={width >= CHAT_QUOTA_COMPACT_MIN_WIDTH ? inlineQuota.compactText : inlineQuota.shortText}
            active={usageOpen}
            compact={width < CHAT_QUOTA_COMPACT_MIN_WIDTH}
            onPress={toggleUsageCard}
          />
        </View>
      ) : null}
      {showInput ? (
      mobileUiV3 && mode === "chat" ? (() => {
        const ctxSub = [usedPct !== null ? `已用 ${contextLabel}` : contextTokens ? contextLabel : "查看上下文占用", tps !== null && speed].filter(Boolean).join(" · ");
        const canSendV3 =
          online &&
          (isBtwDraft
            ? /^\/btw\s+\S/i.test(text.trim())
            : Boolean(text.trim() || pictures.length));
        const showV3Stop = online && agent.status === "working" && !text.trim() && !pictures.length;
        const v3PlusActions: SheetAction[] = [
          {
            key: "image",
            label: "添加图片",
            sub: pictures.length ? `已选 ${pictures.length}/${PUT_LIMITS.files} 张` : "从相册选取并随消息发送",
            icon: "image-outline",
            disabled: !online || picking,
            onPress: () => {
              void attach();
            },
          },
          {
            key: "keys",
            label: extra ? "收起快捷按键" : "快捷按键",
            sub: "回车、Esc、方向键与控制键",
            icon: "keyboard-outline",
            onPress: () => setExtra((v) => !v),
          },
          ...(!agent.isShell && (agent.source === "hc" || agent.source === "herdr")
            ? [
                {
                  key: "model",
                  label: "切换模型",
                  sub: effectiveCurrentModel ? effectiveCurrentModel.split("/").pop() : "选择会话模型",
                  icon: "tune-variant" as const,
                  disabled: !online,
                  onPress: () => openModelPicker("model"),
                },
                ...(effectiveThinkingLevels.length > 0
                  ? [
                      {
                        key: "thinking",
                        label: "思考等级",
                        sub: effectiveCurrentThinking ? formatEffortLabel(effectiveCurrentThinking) : "调整推理深度",
                        icon: "brain" as const,
                        disabled: !online,
                        onPress: () => openModelPicker("thinking"),
                      },
                    ]
                  : []),
              ]
            : []),
          ...(!agent.isShell
            ? [
                {
                  key: "usage",
                  label: "用量与上下文",
                  sub: inlineQuota ? `${ctxSub} · ${inlineQuota.shortText}` : ctxSub,
                  icon: "gauge" as const,
                  onPress: () => openUsageCard(),
                },
              ]
            : []),
          {
            key: "slash",
            label: "斜杠命令",
            sub: "输入 / 快速调用会话命令",
            icon: "slash-forward-box",
            disabled: !online,
            onPress: () => {
              setText((prev) => (prev.trimStart().startsWith("/") ? prev : `/${prev}`));
            },
          },
        ];
        return (
          <>
            <View
              style={{
                flexDirection: "row",
                alignItems: "flex-end",
                gap: 8,
                marginLeft: padLeft,
                marginRight: padRight,
                marginTop: space.xs,
                paddingHorizontal: 8,
                paddingVertical: 6,
                borderRadius: 28,
                backgroundColor: p.surface,
                borderWidth: 1,
                borderColor: p.divider,
                shadowColor: p.shadow,
                shadowOpacity: p.dark ? 0 : 0.1,
                shadowRadius: 12,
                shadowOffset: { width: 0, height: 3 },
                elevation: p.dark ? 0 : 2,
              }}
            >
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="更多输入工具（图片、模型、思考等级、用量、快捷按键）"
                onPress={() => setV3PlusOpen(true)}
                style={({ pressed }) => ({
                  width: 38,
                  height: 38,
                  borderRadius: 19,
                  flexShrink: 0,
                  alignItems: "center",
                  justifyContent: "center",
                  backgroundColor: pressed ? p.surface3 : p.surface2,
                })}
              >
                <MaterialCommunityIcons name="plus" size={21} color={p.ink} />
              </Pressable>
              <RNTextInput
                ref={v3InputRef}
                value={text}
                onChangeText={setText}
                onFocus={() => {
                  v3InputFocusedRef.current = true;
                  bumpKeyboardShowSeq();
                }}
                onBlur={() => {
                  v3InputFocusedRef.current = false;
                }}
                blurOnSubmit={false}
                placeholder={!online ? "这台电脑离线了" : agent.status === "working" ? "正在忙，随心输入排队…" : "随心输入"}
                placeholderTextColor={p.faint}
                editable={online}
                multiline
                autoCapitalize={agent.isShell || text.startsWith("/") ? "none" : undefined}
                autoCorrect={!agent.isShell && !text.startsWith("/")}
                style={{
                  flex: 1,
                  minWidth: 0,
                  fontFamily: fonts.body,
                  fontSize: 15.5 * textScale,
                  color: p.ink,
                  minHeight: 38,
                  maxHeight: Math.round(15.5 * textScale * 1.4 * 5) + 16,
                  paddingHorizontal: 4,
                  paddingTop: 8,
                  paddingBottom: 8,
                }}
                accessibilityLabel="发送给 agent 的内容"
              />
              {/* Stable right-hand action slot wrapper so clearing text or flipping stop/send never mutates RNTextInput's sibling tree or collapses keyboard focus. */}
              <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexShrink: 0 }}>
                {!text.trim() && !pictures.length ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="打开小羊语音助理"
                    onPress={() => router.push("/(tabs)")}
                    style={({ pressed }) => ({
                      width: 38,
                      height: 38,
                      borderRadius: 19,
                      flexShrink: 0,
                      alignItems: "center",
                      justifyContent: "center",
                      backgroundColor: pressed ? p.surface3 : p.surface2,
                    })}
                  >
                    <MaterialCommunityIcons name="microphone-outline" size={20} color={p.ink} />
                  </Pressable>
                ) : null}
                {showV3Stop ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="中断当前运行"
                    disabled={stopping}
                    onPress={stopAgent}
                    style={({ pressed }) => ({
                      width: 38,
                      height: 38,
                      borderRadius: 19,
                      flexShrink: 0,
                      alignItems: "center",
                      justifyContent: "center",
                      backgroundColor: pressed ? p.surface3 : p.surface2,
                      opacity: stopping ? 0.55 : 1,
                    })}
                  >
                    <View style={{ width: 11, height: 11, borderRadius: 2.5, backgroundColor: p.ink }} />
                  </Pressable>
                ) : (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={
                      isBtwDraft
                        ? "发送旁路提问（不打断主线）"
                        : agent.status === "working"
                          ? "发送（运行中将自动排队）"
                          : "发送"
                    }
                    disabled={!canSendV3}
                    onPress={() => {
                      const keepFocus = v3InputRef.current?.isFocused?.() || v3InputFocusedRef.current;
                      send();
                      if (keepFocus) {
                        requestAnimationFrame(() => {
                          if (online) v3InputRef.current?.focus?.();
                        });
                      }
                    }}
                    style={({ pressed }) => ({
                      width: 38,
                      height: 38,
                      borderRadius: 19,
                      flexShrink: 0,
                      alignItems: "center",
                      justifyContent: "center",
                      backgroundColor: !canSendV3 ? p.surface2 : pressed ? p.primaryPressed : p.primary,
                      opacity: !canSendV3 ? 0.6 : 1,
                    })}
                  >
                    <MaterialCommunityIcons name="arrow-up" size={20} color={canSendV3 ? p.onPrimary : p.faint} />
                  </Pressable>
                )}
              </View>
            </View>
            {v3PlusOpen ? (
              <PocketActionSheet
                visible
                onDismiss={() => setV3PlusOpen(false)}
                title="输入工具"
                sub="图片、快捷按键、模型与用量"
                actions={v3PlusActions}
              />
            ) : null}
          </>
        );
      })() : (
      <View
        style={{
          // Chat: the words get the full width and a toolbar sits under them. Terminal box: one row.
          flexDirection: mode === "chat" ? "column" : "row",
          gap: mode === "chat" ? 2 : space.sm,
          marginLeft: padLeft,
          marginRight: padRight,
          marginTop: space.xs,
          backgroundColor: p.surface,
          borderRadius: radius.xl,
          // The send button stays at the bottom while a long line grows upward.
          alignItems: mode === "chat" ? "stretch" : "flex-end",
          paddingLeft: mode === "chat" ? metrics.cardPadX : space.lg,
          paddingRight: metrics.cardPadX,
          paddingTop: mode === "chat" ? 2 : 6,
          paddingBottom: 6,
          borderWidth: 1,
          borderColor: p.divider,
          shadowColor: p.shadow,
          shadowOpacity: p.dark ? 0 : 0.12,
          shadowRadius: 12,
          shadowOffset: { width: 0, height: 4 },
          elevation: p.dark ? 0 : 2,
        }}
      >
        <RNTextInput
          ref={classicInputRef}
          value={text}
          onChangeText={setText}
          onFocus={bumpKeyboardShowSeq}
          blurOnSubmit={false}
          submitBehavior={mode === "terminal" ? "submit" : undefined}
          placeholder={!online ? "这台电脑离线了" : mode === "chat" ? (agent.status === "working" ? "正在忙，发送会加入排队…" : agent.isShell ? "输入终端命令（如 ls、git status）…" : "回它一句（输入 / 调用命令）…") : "输入到终端，发送时带回车"}
          placeholderTextColor={p.faint}
          editable={online}
          multiline={mode === "chat"}
          autoFocus={mode === "terminal"}
          autoCapitalize={mode === "terminal" || agent.isShell || text.startsWith("/") ? "none" : undefined}
          autoCorrect={mode === "chat" && !agent.isShell && !text.startsWith("/")}
          onSubmitEditing={mode === "terminal" ? send : undefined}
          style={
            mode === "chat"
              ? // Grows to about six lines, then scrolls.
                { fontFamily: fonts.body, fontSize: 15.5 * textScale, color: p.ink, minHeight: 44, maxHeight: Math.round(15.5 * textScale * 1.4 * 6) + 18, paddingHorizontal: 10, paddingTop: 10, paddingBottom: 8 }
              : { flex: 1, minWidth: 0, fontFamily: fonts.mono, fontSize: 14, color: p.ink, maxHeight: 120, paddingVertical: 9 }
          }
          accessibilityLabel="发送给 agent 的内容"
        />
        {mode === "chat" ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: rowFit.gap }}>
            {/* Fixed left action icons: keyboard + image attachment */}
            <View style={{ flexShrink: 0, flexDirection: "row", alignItems: "center", gap: rowFit.gap }}>
              <IconTile
                icon={extra ? "keyboardDown" : "keyboard"}
                size={rowFit.iconSize}
                active={extra}
                onPress={() => setExtra((v) => !v)}
                a11y={extra ? "收起快捷按键" : "显示回车、Esc、方向键等快捷按键"}
              />
              <IconTile icon="image" size={rowFit.iconSize} disabled={!online || picking} onPress={attach} a11y="添加图片，和消息一起发给它" />
            </View>
            {/* Strictly budgeted middle metadata strip: ZERO horizontal clipping behind Send across 320-430dp+ */}
            <View
              style={{
                flex: 1,
                minWidth: 0,
                flexDirection: "row",
                alignItems: "center",
                gap: rowFit.gap,
              }}
            >
              {hasModelControl ? (
                <>
                  <Pressable
                    disabled={!online}
                    onPress={() => (modelOpen === "model" ? setModelOpen(false) : openModelPicker("model"))}
                    accessibilityRole="button"
                    accessibilityLabel={effectiveCurrentModel ? `当前模型 ${effectiveCurrentModel}，点击切换` : "切换模型"}
                    style={({ pressed }) => ({
                      flexShrink: 1,
                      flexGrow: 1,
                      minWidth: rowFit.modelMinWidth,
                      maxWidth: rowFit.modelMaxWidth,
                      height: rowFit.pillHeight,
                      overflow: "hidden",
                      paddingHorizontal: rowFit.pillPadX,
                      borderRadius: Math.round(rowFit.pillHeight / 2),
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 4,
                      backgroundColor: pressed ? p.surface3 : modelOpen === "model" ? p.surface3 : p.surface2,
                      borderWidth: 1,
                      borderColor: modelOpen === "model" ? p.ink : p.divider,
                      opacity: online ? 1 : 0.45,
                    })}
                  >
                    {rowFit.showModelIcon ? (
                      <ModelBrandIcon model={effectiveCurrentModel} provider={agent.harness} size={14} color={p.ink} />
                    ) : null}
                    <Text
                      numberOfLines={1}
                      ellipsizeMode="middle"
                      style={{
                        flex: 1,
                        minWidth: 0,
                        fontFamily: fonts.mono,
                        fontSize: rowFit.showModelIcon ? 12 : 11.5,
                        color: p.ink,
                      }}
                    >
                      {effectiveCurrentModel ? effectiveCurrentModel.split("/").pop() : "模型"}
                    </Text>
                    <MaterialCommunityIcons
                      name={modelOpen === "model" ? "chevron-up" : "chevron-down"}
                      size={13}
                      color={modelOpen === "model" ? p.ink : p.muted}
                      style={{ flexShrink: 0 }}
                    />
                  </Pressable>
                  {hasThinkingControl ? (
                    <Pressable
                      disabled={!online}
                      onPress={() => (modelOpen === "thinking" ? setModelOpen(false) : openModelPicker("thinking"))}
                      accessibilityRole="button"
                      accessibilityLabel="切换思考等级"
                      style={({ pressed }) => ({
                        flexShrink: 0,
                        height: rowFit.pillHeight,
                        paddingHorizontal: rowFit.pillPadX,
                        borderRadius: Math.round(rowFit.pillHeight / 2),
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 4,
                        backgroundColor: pressed ? p.surface3 : modelOpen === "thinking" ? p.surface3 : p.surface2,
                        borderWidth: 1,
                        borderColor: modelOpen === "thinking" ? p.ink : p.divider,
                        opacity: online ? 1 : 0.45,
                      })}
                    >
                      <MaterialCommunityIcons name="brain" size={13} color={modelOpen === "thinking" ? p.ink : p.muted} style={{ flexShrink: 0 }} />
                      <Text
                        numberOfLines={1}
                        style={{
                          fontFamily: fonts.bodySemi,
                          fontSize: 11.5,
                          color: p.ink,
                        }}
                      >
                        {effectiveEffortText}
                      </Text>
                    </Pressable>
                  ) : null}
                </>
              ) : null}
              {!agent.isShell ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="查看上下文窗口与用量"
                  onPress={() => {
                    if (usageOpen) setUsageOpen(false);
                    else openUsageCard();
                  }}
                  style={({ pressed }) => ({
                    flexShrink: 0,
                    height: rowFit.pillHeight,
                    ...(rowFit.usageMode === "icon"
                      ? { width: rowFit.pillHeight, paddingHorizontal: 0 }
                      : { paddingHorizontal: rowFit.pillPadX }),
                    borderRadius: Math.round(rowFit.pillHeight / 2),
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "center",
                    gap: 4,
                    backgroundColor: pressed ? p.surface3 : usageOpen ? p.surface3 : p.surface2,
                    borderWidth: 1,
                    borderColor: usageOpen ? p.ink : p.divider,
                  })}
                >
                  {rowFit.usageMode === "icon" ? (
                    <MaterialCommunityIcons name="gauge" size={15} color={usageOpen ? p.ink : p.muted} />
                  ) : (
                    <>
                      <Text numberOfLines={1} style={{ fontFamily: fonts.monoBold, fontSize: 11, color: usageOpen ? p.ink : p.muted }}>
                        {contextLabel}
                      </Text>
                      {rowFit.usageMode === "full" && tps !== null ? (
                        <Text numberOfLines={1} style={{ fontFamily: fonts.mono, fontSize: 10.5, color: p.muted }}>
                          {speed}
                        </Text>
                      ) : null}
                    </>
                  )}
                </Pressable>
              ) : null}
            </View>
            {/* Fixed right primary action: Stop / Send */}
            <View style={{ flexShrink: 0, flexDirection: "row", alignItems: "center", gap: 5 }}>
              {stopOnly ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="中断当前运行"
                  disabled={stopping}
                  onPress={stopAgent}
                  style={({ pressed }) => ({
                    width: rowFit.actionHeight,
                    height: rowFit.actionHeight,
                    borderRadius: Math.round(rowFit.actionHeight / 2),
                    alignItems: "center",
                    justifyContent: "center",
                    backgroundColor: pressed ? p.primaryPressed : p.primary,
                    opacity: stopping ? 0.55 : 1,
                  })}
                >
                  <View style={{ width: 11, height: 11, borderRadius: 2.5, backgroundColor: p.onPrimary }} />
                </Pressable>
              ) : (
                <>
                  {stopBesideSend ? (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="中断当前运行"
                      disabled={stopping}
                      onPress={stopAgent}
                      style={({ pressed }) => ({
                        width: rowFit.stopWidth,
                        height: rowFit.stopWidth,
                        borderRadius: Math.round(rowFit.stopWidth / 2),
                        alignItems: "center",
                        justifyContent: "center",
                        backgroundColor: pressed ? p.surface3 : p.surface2,
                        borderWidth: 1,
                        borderColor: p.divider,
                        opacity: stopping ? 0.55 : 1,
                      })}
                    >
                      <View style={{ width: 9, height: 9, borderRadius: 2, backgroundColor: p.ink }} />
                    </Pressable>
                  ) : null}
                  <SendPill
                    width={rowFit.sendWidth}
                    height={rowFit.actionHeight}
                    disabled={
                      !online ||
                      (isBtwDraft
                        ? !/^\/btw\s+\S/i.test(text.trim())
                        : !text.trim() && !pictures.length)
                    }
                    onPress={send}
                    a11y={
                      isBtwDraft
                        ? "发送旁路提问（不打断主线）"
                        : agent.status === "working"
                          ? "发送（运行中将自动排队）"
                          : "发送"
                    }
                  />
                </>
              )}
            </View>
          </View>
        ) : (
          <SendPill width={rowFit.sendWidth} height={rowFit.actionHeight} disabled={!text.trim() || !online} onPress={send} />
        )}
      </View>
      )
      ) : null}
      {usageCardNode}
      {tuning ? <KeyLayoutDialog visible onDismiss={() => setTuning(false)} /> : null}
      {resumeOpen ? (
      <PocketSheet
        visible
        onDismiss={() => {
          if (!resumeBusyId) setResumeOpen(false);
        }}
        title="快速续接会话"
        sub="运行中的会话直达页面，已停止会话一键恢复"
        footer={
          <PocketButton
            variant="ghost"
            size="sm"
            onPress={() => {
              setResumeOpen(false);
              onOpenTerminal?.();
              void call(agent.deviceId, "terminal.send", { agent: agent.key, text: "/resume", enter: true }).catch(() => undefined);
            }}
          >
            在终端执行原生 /resume
          </PocketButton>
        }
      >
        <View style={{ gap: space.md }}>
          <PocketSearch
            value={resumeQuery}
            onChangeText={setResumeQuery}
            placeholder="搜索标题、目录或关键词…"
          />
          {agent.cwd ? (
            <View style={{ flexDirection: "row", gap: space.xs }}>
              <PocketChip label="本目录" on={resumeScopeCwd} onPress={() => setResumeScopeCwd(true)} />
              <PocketChip label="全部目录" on={!resumeScopeCwd} onPress={() => setResumeScopeCwd(false)} />
            </View>
          ) : null}
          {resumeLoading && resumeItems.length === 0 ? (
            <View style={{ alignItems: "center", paddingVertical: space.lg }}>
              <PocketSpinner />
            </View>
          ) : resumeItems.length === 0 ? (
            <Text style={{ color: p.muted, textAlign: "center", paddingVertical: space.md }}>
              没有匹配的可恢复会话
            </Text>
          ) : (
            <View style={{ gap: space.sm }}>
              {resumeItems.map((item) => {
                const isLive = item.source === "live";
                const busy = resumeBusyId === item.id;
                const label = item.title || item.preview || item.where || shortPath(item.cwd) || item.harness;
                return (
                  <Pressable
                    key={item.id}
                    disabled={Boolean(resumeBusyId) || !item.canResume}
                    onPress={() => void handleMobileResumePick(item)}
                    style={({ pressed }) => ({
                      padding: space.md,
                      borderRadius: radius.card,
                      backgroundColor: pressed ? p.surface3 : p.surface,
                      borderWidth: 1,
                      borderColor: isLive ? p.primary : p.divider,
                      gap: 4,
                    })}
                  >
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                      <Text style={{ fontFamily: fonts.monoBold, fontSize: 11, color: p.accentText }}>
                        {item.harness}
                      </Text>
                      <Text style={{ fontSize: 11, color: isLive ? p.primary : p.muted }}>
                        {isLive ? "运行中 · 直达" : item.source === "tracked_lost" ? "异常中断" : "历史会话"}
                      </Text>
                      <Text style={{ marginLeft: "auto", fontSize: 11, color: p.faint }}>
                        {busy ? "处理中…" : relTime(item.lastSeenAt)}
                      </Text>
                    </View>
                    <Text numberOfLines={2} style={{ color: p.ink, fontFamily: fonts.bodySemi, fontSize: 14 }}>
                      {label}
                    </Text>
                    {item.cwd ? (
                      <Text numberOfLines={1} style={{ color: p.muted, fontFamily: fonts.mono, fontSize: 11.5 }}>
                        {shortPath(item.cwd)}
                      </Text>
                    ) : null}
                  </Pressable>
                );
              })}
            </View>
          )}
        </View>
      </PocketSheet>
      ) : null}
      {rewindOpen ? (
      <PocketSheet
        visible
        onDismiss={() => {
          if (!rewindBusy) setRewindOpen(false);
        }}
        title="历史消息"
        sub={canReset ? "带回文字会保留草稿。重置会开启新对话，文件保持原样。" : "带回文字会保留草稿。"}
        footer={
          <View style={{ gap: space.xs }}>
            <PocketButton variant="primary" disabled={rewindBusy || !selectedRewindTurn} onPress={() => {
              if (!selectedRewindTurn) return;
              setText(prev => restoreComposerDraftWithRewind(prev, selectedRewindTurn.text));
              setRewindOpen(false);
            }}>仅带回文字</PocketButton>
            {canReset && (
              <PocketButton variant="soft" disabled={rewindBusy} onPress={() => void handleMobileRewindConfirm("context_reset_replay")}>
                {rewindBusy ? "正在重置…" : `重置对话 ${mobileRewindCap.resetCommand}`}
              </PocketButton>
            )}
            {mobileRewindCap.supportsNativeTui ? (
              <PocketButton
                variant="soft"
                disabled={rewindBusy}
                onPress={() => void handleMobileRewindConfirm("native_tui")}
              >
                在终端打开原生 /rewind
              </PocketButton>
            ) : null}
            {mobileRewindCap.treeCommand ? (
              <PocketButton
                variant="soft"
                disabled={rewindBusy}
                onPress={() => void handleMobileRewindConfirm("native_tree")}
              >
                在终端打开分支树 {mobileRewindCap.treeCommand}
              </PocketButton>
            ) : null}
            {!rewindNoMatch && mobileRewindCap.undoCommand ? (
              <PocketButton
                variant="soft"
                disabled={rewindBusy}
                onPress={() => void handleMobileRewindConfirm("native_undo")}
              >
                {mobileRewindCap.supportsUndoSteps && mobileRewindStepsBack > 1
                  ? `执行原生 /undo ${mobileRewindStepsBack}`
                  : `执行原生 ${mobileRewindCap.undoCommand}`}
              </PocketButton>
            ) : null}
            {mobileRewindCap.restoreCommand ? (
              <PocketButton
                variant="soft"
                disabled={rewindBusy}
                onPress={() => void handleMobileRewindConfirm("native_restore")}
              >
                文件检查点 {mobileRewindCap.restoreCommand}
              </PocketButton>
            ) : null}
          </View>
        }
      >
        <View style={{ gap: space.sm }}>
          {mobileRewindChronTurns.length > 5 || !!rewindQuery ? (
            <PocketSearch
              value={rewindQuery}
              onChangeText={setRewindQuery}
              placeholder={`搜索全部 ${mobileRewindChronTurns.length} 轮历史消息（或输入 #轮次）`}
            />
          ) : null}
          {canReset && mobileRewindPriorCount > 0 ? (
            <Pressable
              accessibilityRole="checkbox"
              accessibilityState={{ checked: rewindIncludePrior }}
              onPress={() => setRewindIncludePrior((v) => !v)}
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 8,
                paddingHorizontal: space.md,
                paddingVertical: space.sm,
                borderRadius: radius.md,
                backgroundColor: rewindIncludePrior ? p.accentContainer : p.surface2,
                borderWidth: 1,
                borderColor: rewindIncludePrior ? p.primary : p.divider,
              }}
            >
              <MaterialCommunityIcons
                name={rewindIncludePrior ? "checkbox-marked" : "checkbox-blank-outline"}
                size={18}
                color={rewindIncludePrior ? p.primary : p.muted}
              />
              <Text style={{ flex: 1, color: p.ink, fontSize: 12.5 }}>
                重置上下文时附带前 {Math.min(6, mobileRewindPriorCount)} 轮简要背景摘要
              </Text>
            </Pressable>
          ) : null}
          {mobileRewindTurns.length === 0 ? (
            <Text style={{ color: p.muted, textAlign: "center", paddingVertical: space.md }}>
              {rewindNoMatch ? "没有匹配的历史消息" : "暂无历史消息"}
            </Text>
          ) : (
            mobileRewindTurns.map((turn) => {
              const selected = selectedRewindTurn?.eventId === turn.eventId;
              return (
                <Pressable
                  key={turn.eventId}
                  onPress={() => setRewindSelectedId(turn.eventId)}
                  style={({ pressed }) => ({
                    padding: space.md,
                    borderRadius: radius.card,
                    backgroundColor: selected ? p.accentContainer : pressed ? p.surface3 : p.surface,
                    borderWidth: 1,
                    borderColor: selected ? p.primary : p.divider,
                    gap: 4,
                  })}
                >
                  <Text style={{ fontFamily: fonts.monoBold, fontSize: 11, color: p.accentText }}>
                    第 {turn.turnIndex} 轮用户消息
                  </Text>
                  <Text numberOfLines={3} style={{ color: p.ink, fontSize: 13.5, lineHeight: 19 }}>
                    {turn.text}
                  </Text>
                </Pressable>
              );
            })
          )}
        </View>
      </PocketSheet>
      ) : null}
      {previewGallery !== null ? (
        <MobileLightboxModal
          visible
          items={previewGallery.items}
          index={previewGallery.index}
          onIndexChange={(next) => setPreviewGallery((prev) => (prev ? { ...prev, index: next } : prev))}
          onClose={() => setPreviewGallery(null)}
        />
      ) : null}
      <PocketToast visible={!!toast} message={toast} tone="info" bottom={140} onDismiss={() => setToast(null)} />
    </View>
  );
}

// ---------------------------------------------------------------------------
// Info
// ---------------------------------------------------------------------------

export function InfoView({ agent, bottomInset }: { agent: Agent; bottomInset: number }) {
  const p = usePalette();
  const insets = useSafeAreaInsets();
  const device = useLive((s) => s.devices[agent.deviceId]);
  const look = harnessLook(agent.harness, agent.isShell);
  const effectiveLimit =
    agent.contextLimit && agent.contextLimit > 0
      ? agent.contextLimit
      : agent.contextTokens
        ? inferMobileFallbackContextLimit(agent.model, agent.harness, agent.contextTokens)
        : 0;
  const ratio = agent.contextTokens && effectiveLimit > 0 ? agent.contextTokens / effectiveLimit : null;
  const row = (title: string, value: string | undefined | null, icon: string, mono = false) =>
    value ? (
      <View key={title} accessibilityLabel={`${title}：${value}`} style={{ flexDirection: "row", alignItems: "flex-start", gap: space.md, paddingHorizontal: space.lg, paddingVertical: space.sm + 2, minHeight: 56 }}>
        <MaterialCommunityIcons name={icon as PocketIcon} size={22} color={p.muted} style={{ marginTop: 6 }} />
        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          <Text style={{ fontSize: 13, color: p.muted }}>{title}</Text>
          <Text selectable numberOfLines={3} style={{ fontSize: 15, color: p.ink, fontFamily: mono ? fonts.mono : fonts.body }}>
            {value}
          </Text>
        </View>
      </View>
    ) : null;
  return (
    <ScrollView
      contentContainerStyle={{
        paddingTop: space.lg,
        paddingLeft: horizontalPad(space.lg, insets.left),
        paddingRight: horizontalPad(space.lg, insets.right),
        paddingBottom: bottomInset + space.xxl,
        gap: space.md,
      }}
    >
      {ratio != null ? (
        <View style={{ backgroundColor: p.surface, borderRadius: radius.card, padding: space.lg, gap: space.sm }}>
          <View style={{ flexDirection: "row", justifyContent: "space-between" }}>
            <Text style={{ fontFamily: fonts.bodyBold, color: p.ink }}>上下文用量</Text>
            <Text style={{ color: p.muted }}>
              {contextTokenLabel(agent.contextTokens)} / {contextTokenLabel(effectiveLimit)}
            </Text>
          </View>
          <PocketProgress progress={Math.min(1, ratio)} color={resolveContextProgressColor(ratio * 100, p)} height={8} />
        </View>
      ) : null}
      <View style={{ backgroundColor: p.surface, borderRadius: radius.card, overflow: "hidden", paddingVertical: space.xs }}>
        {row("状态", `${agentStatusLabel(agent)} · ${relTime(agent.statusSince ?? agent.updatedAt)}`, "pulse")}
        {row("程序", look.label, "robot-outline")}
        {row("所在电脑", device?.name ?? agent.deviceId, "laptop")}
        {row("位置", agent.where, "tab")}
        {row("目录", shortPath(agent.cwd), "folder-outline", true)}
        {row("模型", [agent.model, agent.thinkingLevel].filter(Boolean).join(" · ") || null, "brain")}
        {row("花费", money(agent.costUsd), "cash")}
        {row("轮次", agent.turn ? `第 ${agent.turn} 轮` : null, "counter")}
        {row("会话", agent.sessionKey, "message-text-outline", true)}
        {row("终端地址", `${agent.source}:${agent.localId}`, "console", true)}
      </View>
    </ScrollView>
  );
}
